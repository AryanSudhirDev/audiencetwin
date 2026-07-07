//! Audience filters — the ad-platform-style targeting grammar shared by the
//! `/agents` + `/audience` endpoints and filtered polls.
//!
//! Grammar: `key=value` pairs joined by `,` or `&` (AND); within one key, `|`
//! separates alternatives (OR). Example:
//!   `age_band=25-34|35-44,tenure=rent,interest=gaming|live_music_arts`
//!
//! Unknown keys are an ERROR (not a silent pass): a targeting tool must never
//! pretend to filter.

use crate::agent::Agent;

pub const VALID_KEYS: [&str; 13] = [
    "race", "race_eth", "educ", "age_band", "puma", "tenure", "sex", "religion",
    "marital", "employed", "income_q", "occupation", "interest",
];

#[derive(Debug, Clone, Default)]
pub struct Filter {
    /// (key, OR-alternatives) — all keys must match (AND).
    pub pairs: Vec<(String, Vec<String>)>,
}

impl Filter {
    pub fn is_empty(&self) -> bool {
        self.pairs.is_empty()
    }
}

/// Parse a filter string; `Err` names the offending key and lists the valid ones.
pub fn parse(s: &str) -> Result<Filter, String> {
    let mut f = Filter::default();
    for part in s.split([',', '&']) {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let (k, v) = part
            .split_once(['=', ':'])
            .ok_or_else(|| format!("bad filter clause '{part}' (expected key=value)"))?;
        let k = k.trim().to_lowercase();
        if !VALID_KEYS.contains(&k.as_str()) {
            return Err(format!(
                "unknown filter key '{k}'; valid keys: {}",
                VALID_KEYS.join(", ")
            ));
        }
        let alts: Vec<String> =
            v.split('|').map(|x| x.trim().to_lowercase()).filter(|x| !x.is_empty()).collect();
        if alts.is_empty() {
            return Err(format!("filter key '{k}' has no value"));
        }
        f.pairs.push((k, alts));
    }
    Ok(f)
}

/// Does this agent match the filter? `cutoffs` are the population's weighted
/// income-quintile cutoffs (for `income_q`).
pub fn matches(a: &Agent, cutoffs: &[f64; 4], f: &Filter) -> bool {
    f.pairs.iter().all(|(k, alts)| alts.iter().any(|v| matches_one(a, cutoffs, k, v)))
}

fn matches_one(a: &Agent, cutoffs: &[f64; 4], k: &str, v: &str) -> bool {
    match k {
        "race" | "race_eth" => a.rec.race_eth() == v,
        "educ" => a.rec.educ() == v,
        "age_band" => a.rec.age_band() == v,
        "puma" => a.rec.puma.to_string() == v,
        "tenure" => (if a.homeowner { "own" } else { "rent" }) == v,
        "sex" => match v {
            "male" | "m" | "1" => a.rec.sex == 1,
            "female" | "f" | "2" => a.rec.sex == 2,
            _ => false,
        },
        "religion" => a.religion.label().to_lowercase().contains(v),
        "marital" => a.rec.marital() == v,
        "employed" => match v {
            "yes" | "true" => a.rec.employed(),
            "no" | "false" => !a.rec.employed(),
            _ => false,
        },
        // q0..q4 (also accepts bare 0..4)
        "income_q" => {
            let want = v.strip_prefix('q').unwrap_or(v);
            want.parse::<usize>().map(|q| a.income_quintile(cutoffs) == q).unwrap_or(false)
        }
        // substring match on the occupation label, e.g. "tech", "healthcare", "sales"
        "occupation" => a.occupation.to_lowercase().contains(v),
        // stable hobby key, e.g. "gaming" (see lifestyle::HOBBY_KEYS)
        "interest" => a.life.hobby_keys.iter().any(|h| h == v),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persona::build_population;
    use crate::pums::PumsRecord;

    fn pop() -> crate::persona::Population {
        let recs: Vec<PumsRecord> = (0..300)
            .map(|i| PumsRecord {
                serialno: format!("s{i}"),
                sporder: 1,
                pwgtp: 10.0 + (i % 7) as f64,
                age: 18 + (i % 65) as u8,
                sex: 1 + (i % 2) as u8,
                rac1p: 1 + (i % 6) as u8,
                hisp: 1 + (i % 3) as u16,
                schl: 14 + (i % 10) as u8,
                pincp: 10_000.0 + (i as f64) * 900.0,
                povpip: (i % 501) as f64,
                occp: [1020, 3255, 4720, 2310, 110][i % 5],
                cow: 1,
                esr: [1, 1, 1, 3, 6][i % 5],
                cit: 1 + (i % 5) as u8,
                mar: 1 + (i % 5) as u8,
                nativity: 1 + (i % 2) as u8,
                puma: 7507 + (i % 8) as u32,
                adjinc: 1.0,
            })
            .collect();
        build_population(&recs, 300, 11, None)
    }

    #[test]
    fn unknown_key_is_an_error() {
        assert!(parse("age_band=25-34").is_ok());
        let e = parse("vibes=good").unwrap_err();
        assert!(e.contains("unknown filter key"), "{e}");
        assert!(parse("age_band").is_err(), "clause without '=' rejected");
    }

    #[test]
    fn or_within_key_and_across_keys() {
        let p = pop();
        let c = p.income_cutoffs;
        let f = parse("age_band=25-34|35-44,tenure=rent").unwrap();
        let hits: Vec<&Agent> = p.agents.iter().filter(|a| matches(a, &c, &f)).collect();
        assert!(!hits.is_empty());
        for a in hits {
            assert!(matches!(a.rec.age_band(), "25-34" | "35-44"));
            assert!(!a.homeowner);
        }
        // OR widens: single band is a subset of the two-band filter
        let f1 = parse("age_band=25-34").unwrap();
        let n1 = p.agents.iter().filter(|a| matches(a, &c, &f1)).count();
        let n2 = p
            .agents
            .iter()
            .filter(|a| matches(a, &c, &parse("age_band=25-34|35-44").unwrap()))
            .count();
        assert!(n2 >= n1);
    }

    #[test]
    fn every_valid_key_filters() {
        let p = pop();
        let c = p.income_cutoffs;
        let total = p.agents.len();
        for probe in [
            "sex=female", "marital=married", "employed=no", "income_q=q2",
            "occupation=tech", "educ=hs", "puma=7509", "religion=catholic",
        ] {
            let f = parse(probe).unwrap();
            let n = p.agents.iter().filter(|a| matches(a, &c, &f)).count();
            assert!(n < total, "filter '{probe}' matched everyone");
        }
        // interest: at least one of the 12 keys must select a strict subset
        let any_interest = crate::lifestyle::HOBBY_KEYS.iter().any(|k| {
            let f = parse(&format!("interest={k}")).unwrap();
            let n = p.agents.iter().filter(|a| matches(a, &c, &f)).count();
            n > 0 && n < total
        });
        assert!(any_interest, "no interest key produced a strict subset");
    }
}
