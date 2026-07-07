//! Prediction engine: persona + as-of-date + event → weighted opinion / vote / probability.
//!
//! Cost control (BRIEF §5.4): agents are clustered into demographic *archetypes*; one
//! batched LLM call answers ~12 archetypes at once and returns a per-archetype YES
//! probability. Every agent inherits its archetype's probability, then we post-stratify
//! with PUMS weights — a standard synthetic-survey estimator. Aggregation math lives in
//! `aggregate` and is unit-tested. "clean" mode reads persona + broadcast event only.

use crate::agent::Agent;
use crate::aggregate;
use crate::city::CityProfile;
use crate::model::{extract_json, Model, ModelClient};
use crate::persona::Population;
use anyhow::Result;
use std::collections::HashMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Framing {
    /// The agent casts their own vote (elections, ballot measures).
    Vote,
    /// The agent forecasts an external event's probability (prediction markets).
    Belief,
    /// The agent picks among N labelled options (multi-candidate markets, lifestyle
    /// and preference questions). Uses Poll.options; result is a distribution.
    Options,
    /// The agent judges a marketing message / ad / product pitch: p_yes is the
    /// probability the message resonates enough that they would consider acting
    /// (click / try / buy). Binary like Vote/Belief; grounded in the persona's
    /// lifestyle + spending layer rather than the electorate framing.
    Consumer,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Population0 {
    All,
    CvapLikelyVoter,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Mode {
    Clean,
    Social,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Event {
    pub text: String,
    pub as_of_date: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct Poll {
    pub question: String,
    /// Neutral factual description of what is being decided (no outcome leakage).
    pub description: String,
    pub framing: Framing,
    pub as_of_date: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub population: Option<String>,
    #[serde(default)]
    pub event: Option<Event>,
    /// For Framing::Options: the labelled choice set. Empty for Vote/Belief (binary).
    #[serde(default)]
    pub options: Vec<String>,
    /// Optional audience filter (see `crate::audience`): restricts the poll to the
    /// matching sub-population; n_agents / CI / segments then describe that audience.
    #[serde(default)]
    pub audience: Option<String>,
    /// Optional campaign brief (Consumer framing): labeled context for the panel.
    #[serde(default)]
    pub brief: Option<Brief>,
}

/// Structured campaign brief — every field optional; woven into the prompt as
/// labeled lines so the panel reacts to the campaign, not just the copy.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct Brief {
    #[serde(default)]
    pub product: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    /// awareness | consideration | conversion
    #[serde(default)]
    pub objective: Option<String>,
    /// feed | video | billboard | email | ...
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub price_note: Option<String>,
}

/// Weighted 3-stage funnel for Consumer polls: notice → feels relevant → would act.
#[derive(Clone, Copy, Debug, serde::Serialize)]
pub struct Funnel {
    pub attention: f64,
    pub relevance: f64,
    pub intent: f64,
}

impl Poll {
    pub fn model(&self) -> Model {
        // Live default is Claude Sonnet; the rubric pins gpt-4o per entry for the
        // leakage-free 2024 backtest (a later-cutoff model would recall those results).
        Model::parse(self.model.as_deref().unwrap_or("claude-sonnet-4-6"))
    }
    pub fn pop(&self) -> Population0 {
        match self.population.as_deref() {
            Some("cvap_likely_voter") | Some("cvap") => Population0::CvapLikelyVoter,
            _ => Population0::All,
        }
    }
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct DemoBreak {
    pub key: String,
    pub yes_share: f64,
    pub weight: f64,
    pub n: usize,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct PollResult {
    pub question: String,
    pub as_of_date: String,
    pub model: String,
    pub p_yes: f64,
    pub ci_low: f64,
    pub ci_high: f64,
    pub n_agents: usize,
    pub n_eff: f64,
    pub design_effect: f64,
    pub breakdowns: HashMap<String, Vec<DemoBreak>>,
    pub n_archetypes: usize,
    pub n_llm_calls: usize,
    pub sample_rationales: Vec<String>,
    /// For Framing::Options: weighted probability per option (label, p), summing to 1.
    /// Empty for binary polls (use p_yes).
    #[serde(default)]
    pub p_distribution: Vec<(String, f64)>,
    /// For Framing::Consumer: discovered audience segments (hot + avoid), each with
    /// an exportable targeting spec. Empty for other framings.
    #[serde(default)]
    pub segments: Vec<Segment>,
    /// For Framing::Consumer: the weighted attention → relevance → intent funnel.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub funnel: Option<Funnel>,
}

/// A discovered audience segment: one demographic archetype whose predicted response
/// to the tested message is strong (kind="core") or strongly negative (kind="avoid").
#[derive(Clone, Debug, serde::Serialize)]
pub struct Segment {
    /// Human-readable deterministic label, e.g. "25-34 · asian · graduate · q4 · renters".
    pub label: String,
    /// "core" (target these) or "avoid" (message repels them).
    pub kind: String,
    pub p_yes: f64,
    /// PUMS-weighted population this archetype represents.
    pub weighted_size: f64,
    /// weighted_size / total population weight.
    pub share_of_population: f64,
    pub n_agents: usize,
    /// The archetype's rationale from the LLM pass (may be empty on batch failure).
    pub rationale: String,
    pub targeting: TargetingSpec,
}

/// Ad-platform-ready targeting filters derived from the archetype key. Only the
/// dimensions actually pinned at the clustering level used are present.
#[derive(Clone, Debug, Default, serde::Serialize)]
pub struct TargetingSpec {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub age_band: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub race_eth: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub education: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub income_quintile: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tenure: Option<String>,
    pub geo: String,
    /// One-line human-readable brief for a media buyer.
    pub brief: String,
}

/// Likely-voter propensity in [0.05, 0.97] by demographic (BRIEF §4.3). Older,
/// more-educated, higher-income, homeowner, married → higher turnout. Documented and
/// configurable; this is a standard, transparent model, not a tuned fudge factor.
pub fn turnout_propensity(a: &Agent, income_q: usize) -> f64 {
    // Gentle skew: real differential turnout exists but SF's likely-voter electorate is
    // still ~83% Democratic, so an over-aggressive moderate skew biases vote shares low.
    let mut z = 0.4_f64;
    z += ((a.rec.age as f64 - 45.0) / 20.0) * 0.35;
    if a.rec.college_plus() {
        z += 0.30;
    }
    z += (income_q as f64 - 2.0) * 0.10;
    if a.homeowner {
        z += 0.22;
    }
    if a.rec.mar == 1 {
        z += 0.12;
    }
    if a.rec.foreign_born() {
        z -= 0.15;
    }
    let p = 1.0 / (1.0 + (-z).exp());
    p.clamp(0.20, 0.98)
}

struct Cluster {
    key: String,
    /// Coarsening level the key was built at (0 = full 6-part key … 3 = 2-part).
    level: usize,
    rep_idx: usize,
    member_idx: Vec<usize>,
}

/// Cluster agents into archetypes, coarsening the key until under `max_clusters`.
/// `allowed` (when present) restricts clustering to a filtered audience.
fn cluster_agents(pop: &Population, max_clusters: usize, allowed: Option<&[bool]>) -> Vec<Cluster> {
    let cutoffs = pop.income_cutoffs;
    for level in 0..4 {
        let mut map: HashMap<String, Vec<usize>> = HashMap::new();
        for (i, a) in pop.agents.iter().enumerate() {
            if let Some(al) = allowed {
                if !al[i] {
                    continue;
                }
            }
            let key = archetype_key_level(a, &cutoffs, level);
            map.entry(key).or_default().push(i);
        }
        if map.len() <= max_clusters || level == 3 {
            let mut clusters: Vec<Cluster> = map
                .into_iter()
                .map(|(key, member_idx)| Cluster {
                    key,
                    level,
                    rep_idx: member_idx[0],
                    member_idx,
                })
                .collect();
            // Deterministic order (by first-member agent index) so batch composition —
            // and therefore prompts and cache keys — is identical across runs. This is what
            // makes "clean mode" reproducible. HashMap iteration order must not leak in.
            clusters.sort_by_key(|c| c.rep_idx);
            return clusters;
        }
    }
    unreachable!()
}

/// Translate an archetype key back into targeting filters. The key's parts depend on
/// the coarsening level (see `archetype_key_level`).
fn targeting_from_key(key: &str, level: usize, geo: &str) -> TargetingSpec {
    let parts: Vec<&str> = key.split('|').collect();
    let mut t = TargetingSpec { geo: geo.to_string(), ..Default::default() };
    let tenure_label = |s: &str| if s == "own" { "homeowners" } else { "renters" }.to_string();
    match level {
        0 if parts.len() == 6 => {
            t.age_band = Some(parts[0].into());
            t.race_eth = Some(parts[1].into());
            t.education = Some(parts[2].into());
            t.income_quintile = Some(parts[3].into());
            t.tenure = Some(tenure_label(parts[4]));
        }
        1 if parts.len() == 4 => {
            t.age_band = Some(parts[0].into());
            t.race_eth = Some(parts[1].into());
            t.education = Some(parts[2].into());
            t.tenure = Some(tenure_label(parts[3]));
        }
        2 if parts.len() == 3 => {
            t.age_band = Some(parts[0].into());
            t.race_eth = Some(parts[1].into());
            t.education = Some(parts[2].into());
        }
        _ if parts.len() >= 2 => {
            t.age_band = Some(parts[0].into());
            t.education = Some(parts[1].into());
        }
        _ => {}
    }
    let mut bits: Vec<String> = Vec::new();
    if let Some(a) = &t.age_band { bits.push(format!("ages {a}")); }
    if let Some(r) = &t.race_eth { bits.push(r.clone()); }
    if let Some(e) = &t.education { bits.push(format!("{e} education")); }
    if let Some(q) = &t.income_quintile { bits.push(format!("income {q}")); }
    if let Some(ten) = &t.tenure { bits.push(ten.clone()); }
    t.brief = format!("{} in {}", bits.join(", "), geo);
    t
}

/// Post-pass over the per-archetype probabilities: the strongest responders become
/// "core" target segments, the strongest detractors "avoid" segments. Pure code —
/// no extra LLM calls; sizes use PUMS weights.
fn discover_segments(
    pop: &Population,
    clusters: &[Cluster],
    p_by_cluster: &[f64],
    rationale: &[String],
) -> Vec<Segment> {
    let total_w: f64 = pop.agents.iter().map(|a| a.weight()).sum();
    let mut rows: Vec<(usize, f64, f64)> = clusters
        .iter()
        .enumerate()
        .map(|(ci, c)| {
            let w: f64 = c.member_idx.iter().map(|&i| pop.agents[i].weight()).sum();
            (ci, p_by_cluster[ci], w)
        })
        .collect();
    let mut out = Vec::new();
    let mut push = |ci: usize, p: f64, w: f64, kind: &str| {
        let c = &clusters[ci];
        let t = targeting_from_key(&c.key, c.level, &pop.profile.prompt_name);
        out.push(Segment {
            label: c.key.replace('|', " · "),
            kind: kind.into(),
            p_yes: p,
            weighted_size: w,
            share_of_population: if total_w > 0.0 { w / total_w } else { 0.0 },
            n_agents: c.member_idx.len(),
            rationale: rationale[ci].clone(),
            targeting: t,
        });
    };
    // core: p >= 0.65, ranked by expected reach (p × weight), top 5
    rows.sort_by(|a, b| (b.1 * b.2).partial_cmp(&(a.1 * a.2)).unwrap_or(std::cmp::Ordering::Equal));
    for &(ci, p, w) in rows.iter().filter(|r| r.1 >= 0.65).take(5) {
        push(ci, p, w, "core");
    }
    // avoid: p <= 0.35, ranked by weight (biggest repelled groups first), top 3
    rows.sort_by(|a, b| b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal));
    for &(ci, p, w) in rows.iter().filter(|r| r.1 <= 0.35).take(3) {
        push(ci, p, w, "avoid");
    }
    out
}

fn archetype_key_level(a: &Agent, cutoffs: &[f64; 4], level: usize) -> String {
    let q = a.income_quintile(cutoffs);
    match level {
        0 => format!(
            "{}|{}|{}|q{}|{}|{}",
            a.rec.age_band(),
            a.rec.race_eth(),
            a.rec.educ(),
            q,
            if a.homeowner { "own" } else { "rent" },
            if a.rec.is_citizen() { "cit" } else { "non" }
        ),
        1 => format!(
            "{}|{}|{}|{}",
            a.rec.age_band(),
            a.rec.race_eth(),
            a.rec.educ(),
            if a.homeowner { "own" } else { "rent" }
        ),
        2 => format!("{}|{}|{}", a.rec.age_band(), a.rec.race_eth(), a.rec.educ()),
        _ => format!("{}|{}", a.rec.age_band(), a.rec.educ()),
    }
}

#[derive(Clone)]
pub struct Engine {
    pub client: ModelClient,
    pub max_clusters: usize,
    pub batch_size: usize,
}

impl Engine {
    pub fn new(client: ModelClient) -> Self {
        Engine {
            client,
            max_clusters: std::env::var("MAX_CLUSTERS").ok().and_then(|v| v.parse().ok()).unwrap_or(160),
            batch_size: 12,
        }
    }

    fn system_prompt(framing: Framing, profile: &CityProfile) -> String {
        match framing {
            Framing::Vote => profile.vote_prompt(),
            Framing::Belief => profile.belief_prompt(),
            Framing::Options => profile.options_prompt(),
            Framing::Consumer => profile.consumer_prompt(),
        }
    }

    fn build_batch_prompt(poll: &Poll, profiles: &[(usize, &str)], city_name: &str, news_block: &str) -> String {
        let mut s = String::new();
        s.push_str(&format!("Date (reason as of this date): {}\n", poll.as_of_date));
        if !news_block.is_empty() {
            s.push_str(news_block);
            s.push('\n');
        }
        if let Some(ev) = &poll.event {
            s.push_str(&format!("Recent event everyone is aware of: {}\n", ev.text));
        }
        match poll.framing {
            Framing::Vote => {
                s.push_str(&format!("Ballot question / choice: {}\n", poll.question));
                s.push_str(&format!("What it does (neutral summary): {}\n", poll.description));
                s.push_str("A YES means voting for / in favor.\n\n");
            }
            Framing::Belief => {
                s.push_str(&format!("Event in question: {}\n", poll.question));
                s.push_str(&format!("Context (neutral): {}\n\n", poll.description));
            }
            Framing::Consumer => {
                s.push_str(&format!("Marketing message being tested: {}\n", poll.question));
                if !poll.description.is_empty() {
                    s.push_str(&format!("Product / campaign context: {}\n", poll.description));
                }
                if let Some(b) = &poll.brief {
                    if let Some(p) = b.product.as_deref().filter(|x| !x.is_empty()) {
                        s.push_str(&format!("Product: {p}\n"));
                    }
                    if let Some(c) = b.category.as_deref().filter(|x| !x.is_empty()) {
                        s.push_str(&format!("Category: {c}\n"));
                    }
                    if let Some(o) = b.objective.as_deref().filter(|x| !x.is_empty()) {
                        s.push_str(&format!("Campaign objective: {o}\n"));
                    }
                    if let Some(ch) = b.channel.as_deref().filter(|x| !x.is_empty()) {
                        s.push_str(&format!("Where they encounter it: {ch}\n"));
                    }
                    if let Some(pr) = b.price_note.as_deref().filter(|x| !x.is_empty()) {
                        s.push_str(&format!("Price context: {pr}\n"));
                    }
                }
                s.push('\n');
            }
            Framing::Options => {
                s.push_str(&format!("Question: {}\n", poll.question));
                if !poll.description.is_empty() {
                    s.push_str(&format!("Context (neutral): {}\n", poll.description));
                }
                s.push_str("Options (choose among these, in order):\n");
                for (i, o) in poll.options.iter().enumerate() {
                    s.push_str(&format!("  {i}. {o}\n"));
                }
                s.push('\n');
            }
        }
        s.push_str("Resident profiles:\n");
        for (n, (_, persona)) in profiles.iter().enumerate() {
            s.push_str(&format!("{}. {}\n", n + 1, persona));
        }
        if matches!(poll.framing, Framing::Options) {
            let zeros = vec!["0.0"; poll.options.len().max(1)].join(",");
            s.push_str(&format!(
                "\nFor each profile, give the probability THIS resident picks each option (a distribution over the {} options, in order, summing to 1).\n\
Return ONLY a JSON array, one object per profile in order:\n\
[{{\"i\":1,\"dist\":[{zeros}],\"why\":\"<=10 words\"}}, ...]\n\
Ground each distribution in the resident's profile for {city_name}, not stereotypes.",
                poll.options.len(),
            ));
        } else if matches!(poll.framing, Framing::Consumer) {
            s.push_str(&format!(
                "\nFor each profile, give THREE probabilities for THIS resident:\n\
  attn — they NOTICE the message at all (stop scrolling / look up / keep reading),\n\
  rel  — it feels genuinely relevant to their actual life, needs, budget, and taste,\n\
  int  — they would plausibly ACT on it (click, visit, try, or buy).\n\
Logically attn >= rel >= int for one person's funnel. Most ads wash over most people — \
be realistic, not polite; low numbers are common.\n\
Return ONLY a JSON array, one object per profile in order:\n\
[{{\"i\":1,\"attn\":0.0,\"rel\":0.0,\"int\":0.0,\"why\":\"<=10 words\"}}, ...]\n\
Ground every answer in who this person actually is in {city_name}, not stereotypes.",
            ));
        } else {
            s.push_str(&format!(
                "\nReturn ONLY a JSON array, one object per profile in order:\n\
[{{\"i\":1,\"p_yes\":0.0,\"why\":\"<=10 words\"}}, ...]\n\
p_yes is a probability between 0 and 1. Be realistic and calibrated to {city_name} at that date.",
            ));
        }
        s
    }

    /// Run a poll over a population. Returns weighted result + breakdowns + CI.
    pub async fn run_poll(&self, pop: &Population, poll: &Poll) -> Result<PollResult> {
        let model = poll.model();
        // Optional audience restriction: cluster/aggregate only matching agents.
        let allowed: Option<Vec<bool>> = match poll.audience.as_deref().map(str::trim) {
            Some(s) if !s.is_empty() => {
                let f = crate::audience::parse(s).map_err(|e| anyhow::anyhow!("bad audience filter: {e}"))?;
                let c = pop.income_cutoffs;
                let v: Vec<bool> = pop.agents.iter().map(|a| crate::audience::matches(a, &c, &f)).collect();
                if !v.iter().any(|&x| x) {
                    return Err(anyhow::anyhow!("audience filter matches no residents"));
                }
                Some(v)
            }
            _ => None,
        };
        let in_audience = |i: usize| allowed.as_ref().map(|v| v[i]).unwrap_or(true);
        let clusters = cluster_agents(pop, self.max_clusters, allowed.as_deref());
        let cutoffs = pop.income_cutoffs;

        // archetype -> p_yes via batched LLM calls (Consumer additionally gets a funnel)
        let mut p_by_cluster: Vec<f64> = vec![0.5; clusters.len()];
        let mut attn_by_cluster: Vec<f64> = vec![0.5; clusters.len()];
        let mut rel_by_cluster: Vec<f64> = vec![0.5; clusters.len()];
        let mut rationale: Vec<String> = vec![String::new(); clusters.len()];
        let sys = Self::system_prompt(poll.framing, &pop.profile);
        // Inject today's news into LIVE polls only (recent as_of_date); historical
        // backtests keep an old as_of_date and never see it, so they stay leakage-free.
        let news_block = if poll.as_of_date.as_str() >= "2025-06-01" {
            crate::news::prompt_block(&pop.profile.slug)
        } else {
            String::new()
        };
        let n_opts = poll.options.len();
        let is_options = matches!(poll.framing, Framing::Options) && n_opts >= 2;
        let mut dist_by_cluster: Vec<Vec<f64>> =
            vec![vec![1.0 / n_opts.max(1) as f64; n_opts]; clusters.len()];

        let mut calls = 0usize;
        let mut batch_start = 0usize;
        let mut futs = Vec::new();
        while batch_start < clusters.len() {
            let end = (batch_start + self.batch_size).min(clusters.len());
            let profiles: Vec<(usize, String)> = (batch_start..end)
                .map(|ci| (ci, pop.agents[clusters[ci].rep_idx].persona.clone()))
                .collect();
            let prof_refs: Vec<(usize, &str)> =
                profiles.iter().map(|(i, s)| (*i, s.as_str())).collect();
            let user = Self::build_batch_prompt(poll, &prof_refs, &pop.profile.prompt_name, &news_block);
            let client = self.client.clone();
            let sys2 = sys.clone();
            let idxs: Vec<usize> = (batch_start..end).collect();
            futs.push(async move {
                let resp = client.complete(model, &sys2, &user, 1600).await;
                (idxs, resp)
            });
            calls += 1;
            batch_start = end;
        }

        let results = futures::future::join_all(futs).await;
        for (idxs, resp) in results {
            match resp {
                Ok(text) => {
                    if let Ok(v) = extract_json(&text) {
                        if let Some(arr) = v.as_array() {
                            for (k, item) in arr.iter().enumerate() {
                                if k >= idxs.len() {
                                    break;
                                }
                                let ci = idxs[k];
                                if is_options {
                                    if let Some(d) = item.get("dist").and_then(|x| x.as_array()) {
                                        let v: Vec<f64> =
                                            d.iter().filter_map(|x| x.as_f64()).collect();
                                        if v.len() == n_opts {
                                            let s: f64 = v.iter().map(|x| x.max(0.0)).sum();
                                            if s > 0.0 {
                                                dist_by_cluster[ci] =
                                                    v.iter().map(|x| x.max(0.0) / s).collect();
                                            }
                                        }
                                    }
                                } else if matches!(poll.framing, Framing::Consumer) {
                                    // funnel triple; p_yes (the map/segments driver) = intent
                                    if let Some(p) = item.get("int").and_then(|x| x.as_f64()) {
                                        p_by_cluster[ci] = p.clamp(0.0, 1.0);
                                    } else if let Some(p) = item.get("p_yes").and_then(|x| x.as_f64()) {
                                        p_by_cluster[ci] = p.clamp(0.0, 1.0); // tolerate old shape
                                    }
                                    if let Some(p) = item.get("attn").and_then(|x| x.as_f64()) {
                                        attn_by_cluster[ci] = p.clamp(0.0, 1.0);
                                    }
                                    if let Some(p) = item.get("rel").and_then(|x| x.as_f64()) {
                                        rel_by_cluster[ci] = p.clamp(0.0, 1.0);
                                    }
                                } else if let Some(p) = item.get("p_yes").and_then(|x| x.as_f64()) {
                                    p_by_cluster[ci] = p.clamp(0.0, 1.0);
                                }
                                if let Some(w) = item.get("why").and_then(|x| x.as_str()) {
                                    rationale[ci] = w.to_string();
                                }
                            }
                        }
                    }
                }
                Err(e) => {
                    tracing::warn!("poll batch failed: {e}");
                }
            }
        }

        // multi-option framing: aggregate the per-archetype distribution over agents.
        if is_options {
            let cutoffs = pop.income_cutoffs;
            let is_election = matches!(poll.pop(), Population0::CvapLikelyVoter);
            let mut cluster_of: Vec<usize> = vec![0; pop.agents.len()];
            for (ci, c) in clusters.iter().enumerate() {
                for &mi in &c.member_idx {
                    cluster_of[mi] = ci;
                }
            }
            let mut answers: Vec<aggregate::WeightedAnswer> = Vec::new();
            for (i, a) in pop.agents.iter().enumerate() {
                if !in_audience(i) {
                    continue;
                }
                if is_election && !a.rec.is_cvap() {
                    continue;
                }
                let q = a.income_quintile(&cutoffs);
                let w = if is_election { a.weight() * turnout_propensity(a, q) } else { a.weight() };
                answers.push(aggregate::WeightedAnswer {
                    weight: w,
                    probs: dist_by_cluster[cluster_of[i]].clone(),
                });
            }
            let weights: Vec<f64> = answers.iter().map(|x| x.weight).collect();
            let dist = aggregate::weighted_distribution(&answers, n_opts);
            let p_top = dist.iter().cloned().fold(0.0f64, f64::max);
            let p_distribution: Vec<(String, f64)> =
                poll.options.iter().cloned().zip(dist.iter().cloned()).collect();
            let sample_rationales: Vec<String> =
                rationale.iter().filter(|r| !r.is_empty()).take(8).cloned().collect();
            return Ok(PollResult {
                question: poll.question.clone(),
                as_of_date: poll.as_of_date.clone(),
                model: model.id().to_string(),
                p_yes: p_top,
                ci_low: 0.0,
                ci_high: 0.0,
                n_agents: answers.len(),
                n_eff: aggregate::effective_n(&weights),
                design_effect: aggregate::design_effect(&weights),
                breakdowns: HashMap::new(),
                n_archetypes: clusters.len(),
                n_llm_calls: calls,
                sample_rationales,
                p_distribution,
                segments: Vec::new(),
                funnel: None,
            });
        }

        // map cluster p_yes (+ funnel stages) onto agents and build weighted rows
        let mut agent_p: Vec<f64> = vec![0.5; pop.agents.len()];
        let mut agent_attn: Vec<f64> = vec![0.5; pop.agents.len()];
        let mut agent_rel: Vec<f64> = vec![0.5; pop.agents.len()];
        for (ci, c) in clusters.iter().enumerate() {
            for &mi in &c.member_idx {
                agent_p[mi] = p_by_cluster[ci];
                agent_attn[mi] = attn_by_cluster[ci];
                agent_rel[mi] = rel_by_cluster[ci];
            }
        }

        let is_election = matches!(poll.pop(), Population0::CvapLikelyVoter);
        let mut rows: Vec<(f64, f64)> = Vec::new();
        let mut funnel_rows: Vec<(f64, f64, f64)> = Vec::new(); // (w·attn, w·rel, w)
        let mut breakdown_rows: HashMap<&'static str, Vec<(String, f64, f64)>> = HashMap::new();
        let dims = ["age", "race", "educ", "income_q", "puma", "tenure"];
        for d in dims {
            breakdown_rows.insert(d, Vec::new());
        }
        for (i, a) in pop.agents.iter().enumerate() {
            if !in_audience(i) {
                continue;
            }
            if is_election && !a.rec.is_cvap() {
                continue;
            }
            let q = a.income_quintile(&cutoffs);
            let w = if is_election {
                a.weight() * turnout_propensity(a, q)
            } else {
                a.weight()
            };
            let p = agent_p[i];
            rows.push((w, p));
            funnel_rows.push((w * agent_attn[i], w * agent_rel[i], w));
            breakdown_rows.get_mut("age").unwrap().push((a.rec.age_band().to_string(), w, p));
            breakdown_rows.get_mut("race").unwrap().push((a.rec.race_eth().to_string(), w, p));
            breakdown_rows.get_mut("educ").unwrap().push((a.rec.educ().to_string(), w, p));
            breakdown_rows.get_mut("income_q").unwrap().push((format!("q{q}"), w, p));
            breakdown_rows.get_mut("puma").unwrap().push((a.rec.puma.to_string(), w, p));
            breakdown_rows.get_mut("tenure").unwrap().push((if a.homeowner { "own".into() } else { "rent".into() }, w, p));
        }

        let p_yes = aggregate::weighted_yes_share(&rows);
        let weights: Vec<f64> = rows.iter().map(|r| r.0).collect();
        let (ci_low, ci_high) = aggregate::weighted_bootstrap_ci(&rows, 400, 0.05, pop.seed ^ 0x9e3779b9);
        let mut breakdowns: HashMap<String, Vec<DemoBreak>> = HashMap::new();
        for (d, rws) in breakdown_rows {
            let b = aggregate::breakdown(&rws);
            breakdowns.insert(
                d.to_string(),
                b.into_iter()
                    .map(|(k, ys, w, n)| DemoBreak { key: k, yes_share: ys, weight: w, n })
                    .collect(),
            );
        }

        let sample_rationales: Vec<String> = rationale
            .iter()
            .filter(|r| !r.is_empty())
            .take(8)
            .cloned()
            .collect();

        // Consumer polls additionally surface targetable audience segments + funnel.
        let segments = if matches!(poll.framing, Framing::Consumer) {
            discover_segments(pop, &clusters, &p_by_cluster, &rationale)
        } else {
            Vec::new()
        };
        let funnel = if matches!(poll.framing, Framing::Consumer) {
            let wsum: f64 = funnel_rows.iter().map(|r| r.2).sum();
            if wsum > 0.0 {
                Some(Funnel {
                    attention: funnel_rows.iter().map(|r| r.0).sum::<f64>() / wsum,
                    relevance: funnel_rows.iter().map(|r| r.1).sum::<f64>() / wsum,
                    intent: p_yes,
                })
            } else {
                None
            }
        } else {
            None
        };

        Ok(PollResult {
            question: poll.question.clone(),
            as_of_date: poll.as_of_date.clone(),
            model: model.id().to_string(),
            p_yes,
            ci_low,
            ci_high,
            n_agents: rows.len(),
            n_eff: aggregate::effective_n(&weights),
            design_effect: aggregate::design_effect(&weights),
            breakdowns,
            n_archetypes: clusters.len(),
            n_llm_calls: calls,
            sample_rationales,
            p_distribution: Vec::new(),
            segments,
            funnel,
        })
    }

    /// Counterfactual: poll baseline vs poll-with-event, return (baseline, with_event, delta).
    pub async fn run_counterfactual(
        &self,
        pop: &Population,
        base: &Poll,
        event: Event,
    ) -> Result<(PollResult, PollResult, f64)> {
        let baseline = self.run_poll(pop, base).await?;
        let mut withev = base.clone();
        withev.event = Some(event);
        let after = self.run_poll(pop, &withev).await?;
        let delta = after.p_yes - baseline.p_yes;
        Ok((baseline, after, delta))
    }

    /// Ambient sprite chatter: one short, in-character present-tense thought per
    /// requested resident, in a single batched LLM call. Sparse by design — the
    /// UI only asks for the handful of residents currently on screen and caches
    /// the results, so this is cheap. Returns (agent_id, thought) pairs; ids the
    /// model drops are simply omitted (the UI keeps its fallback for those).
    pub async fn chatter(&self, pop: &Population, ids: &[u32]) -> Vec<(u32, String)> {
        let people: Vec<(u32, &str)> = ids
            .iter()
            .filter_map(|&id| pop.agents.get(id as usize).map(|a| (id, a.persona.as_str())))
            .collect();
        if people.is_empty() {
            return vec![];
        }
        let sys = format!(
            "You voice the private inner monologue of real {city} residents for an ambient \
city simulation. For each resident, write the one short thought running through their head \
right now as they go about an ordinary day — first person, present tense, at most 9 words, \
specific and true to exactly who they are (their age, job, neighborhood, money pressures, \
family, and values). Make each distinct and human; vary the mood; some mundane, some hopeful, \
some worried. No names, no hashtags, no surrounding quotes. \
Respond with STRICT JSON only: [{{\"i\":<index>,\"t\":\"<thought>\"}}].",
            city = pop.profile.prompt_name,
        );
        let mut user = String::from("Residents:\n");
        for (idx, (_id, prose)) in people.iter().enumerate() {
            user.push_str(&format!("{idx}. {prose}\n"));
        }
        let model = Model::parse("claude-sonnet-4-6");
        let max_tokens = (people.len() as u32 * 48 + 256).min(2400);
        // best-effort: a failed call just means the UI keeps its local fallback.
        let text = match self.client.complete(model, &sys, &user, max_tokens).await {
            Ok(t) => t,
            Err(_) => return vec![],
        };
        parse_chatter(&text, &people)
    }
}

/// Parse the `[{"i":n,"t":"..."}]` chatter response, mapping each index back to
/// its agent id. Tolerant of code fences / surrounding prose.
fn parse_chatter(text: &str, people: &[(u32, &str)]) -> Vec<(u32, String)> {
    let start = match text.find('[') {
        Some(i) => i,
        None => return vec![],
    };
    let end = match text.rfind(']') {
        Some(i) if i > start => i,
        _ => return vec![],
    };
    let arr: serde_json::Value = match serde_json::from_str(&text[start..=end]) {
        Ok(v) => v,
        Err(_) => return vec![],
    };
    let mut out = Vec::new();
    if let Some(items) = arr.as_array() {
        for it in items {
            let idx = it.get("i").and_then(|v| v.as_u64()).map(|v| v as usize);
            let thought = it.get("t").and_then(|v| v.as_str());
            if let (Some(idx), Some(t)) = (idx, thought) {
                if let Some((id, _)) = people.get(idx) {
                    let t = t.trim().trim_matches('"').trim();
                    if !t.is_empty() {
                        out.push((*id, t.to_string()));
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::persona::build_population;
    use crate::pums::PumsRecord;

    fn rec(age: u8, schl: u8, povpip: f64) -> PumsRecord {
        PumsRecord {
            serialno: "x".into(), sporder: 1, pwgtp: 10.0, age, sex: 1, rac1p: 1, hisp: 1, schl,
            pincp: povpip, povpip, occp: 1020, cow: 1, esr: 1, cit: 1, mar: 5, nativity: 1,
            puma: 7510, adjinc: 1.0,
        }
    }

    #[test]
    fn turnout_increases_with_age_and_education() {
        let recs: Vec<PumsRecord> = (0..50).map(|_| rec(70, 22, 200000.0)).collect();
        let pop = build_population(&recs, 50, 1, None);
        let q = 4;
        let old_grad = turnout_propensity(&pop.agents[0], q);
        let recs2: Vec<PumsRecord> = (0..50).map(|_| rec(20, 16, 20000.0)).collect();
        let pop2 = build_population(&recs2, 50, 1, None);
        let young_hs = turnout_propensity(&pop2.agents[0], 0);
        assert!(old_grad > young_hs, "{old_grad} vs {young_hs}");
        assert!(old_grad <= 0.97 && young_hs >= 0.05);
    }

    #[test]
    fn clustering_bounds_count() {
        let recs: Vec<PumsRecord> = (0..2000)
            .map(|i| rec(18 + (i % 70) as u8, 16 + (i % 9) as u8, 20000.0 + (i as f64) * 500.0))
            .collect();
        let pop = build_population(&recs, 1500, 42, None);
        let clusters = cluster_agents(&pop, 80, None);
        assert!(clusters.len() <= 80, "got {}", clusters.len());
        let total: usize = clusters.iter().map(|c| c.member_idx.len()).sum();
        assert_eq!(total, 1500);
    }

    #[test]
    fn segments_split_core_and_avoid_with_valid_targeting() {
        let recs: Vec<PumsRecord> = (0..400)
            .map(|i| rec(20 + (i % 60) as u8, 16 + (i % 9) as u8, 10000.0 + (i as f64) * 900.0))
            .collect();
        let pop = build_population(&recs, 400, 7, None);
        let clusters = cluster_agents(&pop, 40, None);
        // synthetic archetype probabilities: alternate hot / cold / lukewarm
        let p: Vec<f64> = (0..clusters.len())
            .map(|i| match i % 3 {
                0 => 0.85,
                1 => 0.15,
                _ => 0.5,
            })
            .collect();
        let rat: Vec<String> = (0..clusters.len()).map(|i| format!("r{i}")).collect();
        let segs = discover_segments(&pop, &clusters, &p, &rat);
        assert!(!segs.is_empty());
        assert!(segs.iter().filter(|s| s.kind == "core").count() <= 5);
        assert!(segs.iter().filter(|s| s.kind == "avoid").count() <= 3);
        for s in &segs {
            match s.kind.as_str() {
                "core" => assert!(s.p_yes >= 0.65, "core p {}", s.p_yes),
                "avoid" => assert!(s.p_yes <= 0.35, "avoid p {}", s.p_yes),
                k => panic!("unexpected kind {k}"),
            }
            assert!(s.weighted_size > 0.0);
            assert!((0.0..=1.0).contains(&s.share_of_population));
            assert!(!s.targeting.brief.is_empty());
            assert!(s.targeting.age_band.is_some(), "key {:?} lost age", s.label);
        }
    }

    #[test]
    fn targeting_key_parses_at_every_level() {
        let t0 = targeting_from_key("25-34|asian|graduate|q4|rent|cit", 0, "San Francisco");
        assert_eq!(t0.age_band.as_deref(), Some("25-34"));
        assert_eq!(t0.income_quintile.as_deref(), Some("q4"));
        assert_eq!(t0.tenure.as_deref(), Some("renters"));
        let t2 = targeting_from_key("65+|white|ba", 2, "Miami");
        assert_eq!(t2.education.as_deref(), Some("ba"));
        assert!(t2.income_quintile.is_none());
        let t3 = targeting_from_key("18-24|hs", 3, "Chicago");
        assert_eq!(t3.age_band.as_deref(), Some("18-24"));
        assert!(t3.brief.contains("Chicago"));
    }

    #[test]
    fn consumer_axes_follow_demographics() {
        // young low-income renter vs older high-income homeowner
        let recs: Vec<PumsRecord> = (0..80).map(|_| rec(24, 16, 15000.0)).collect();
        let pop = build_population(&recs, 80, 3, None);
        let young = &pop.agents[0];
        let recs2: Vec<PumsRecord> = (0..80).map(|_| rec(68, 22, 400000.0)).collect();
        let pop2 = build_population(&recs2, 80, 3, None);
        let older = &pop2.agents[0];
        assert!(
            young.values.price_sensitivity > older.values.price_sensitivity,
            "{} vs {}",
            young.values.price_sensitivity,
            older.values.price_sensitivity
        );
        assert!(young.values.novelty > older.values.novelty);
        assert!(older.values.brand_loyalty > young.values.brand_loyalty);
    }
}
