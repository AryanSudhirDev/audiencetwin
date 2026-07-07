//! Question parser. Turns a user's free-text question into a structured, pollable spec
//! (a framing + neutral restatement + option list), or returns a "not supported"
//! explanation with example phrasings that WOULD work. One LLM call.

use crate::model::{extract_json, Model, ModelClient};
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct ParsedQuestion {
    pub supported: bool,
    /// "vote" | "belief" | "options" | "consumer"
    pub framing: String,
    pub question: String,
    pub description: String,
    pub options: Vec<String>,
    /// Set when `supported == false`.
    pub reason: String,
    pub examples: Vec<String>,
}

impl ParsedQuestion {
    fn unsupported(reason: &str, examples: Vec<String>) -> Self {
        ParsedQuestion {
            supported: false,
            framing: String::new(),
            question: String::new(),
            description: String::new(),
            options: Vec::new(),
            reason: reason.to_string(),
            examples,
        }
    }
}

fn default_examples(city: &str) -> Vec<String> {
    vec![
        format!("Test this ad on {city}: \"Dinner in 15 minutes, no dishes. First box free.\""),
        format!("Which of these does a typical {city} resident prefer: cooking at home, eating out, or ordering delivery?"),
        format!("Will {city} voters pass a measure to fund more public transit?"),
    ]
}

pub async fn parse_question(
    client: &ModelClient,
    city: &str,
    raw: &str,
    model: Model,
) -> anyhow::Result<ParsedQuestion> {
    let sys = format!(
        "You are a question router for a synthetic-population opinion + market-research simulator for {city}. \
The simulator polls a demographically-accurate panel of {city} residents and supports four framings:\n\
  - vote: a yes/no ballot measure or a two-side choice (YES = in favor / the first-named side).\n\
  - belief: a yes/no probability about an external event or outcome the residents would forecast.\n\
  - options: a choice among 2 or more named options. Use this for multi-candidate races AND for any \
non-political lifestyle/preference question (favorite cuisine, commute mode, weekend activity, where to live, etc.).\n\
  - consumer: the input is a MARKETING ASSET to test — ad copy, a tagline, a slogan, a product pitch, \
a launch announcement, a pricing change. Use this whenever the user pastes promotional text or asks how \
residents/customers would respond to a message, ad, or product. For consumer, `question` is the marketing \
message itself (verbatim or lightly cleaned) and `description` is one neutral sentence of product context.\n\n\
Given the user's raw input, decide if a population panel can answer it. If yes, return a NEUTRAL, \
unbiased restatement, a short neutral one-sentence description, and — for the options framing — the list \
of options (invent a sensible 2-5 option set if the user implied a choice but didn't enumerate it). \
If it cannot be answered by a panel (asks for a single objective fact, targets one named private individual, \
is incoherent, or needs information residents wouldn't have), mark it unsupported and give 2-3 example \
phrasings that WOULD work for {city}.\n\n\
Return STRICT JSON only, no prose:\n\
{{\"supported\":true,\"framing\":\"vote|belief|options|consumer\",\"question\":\"...\",\"description\":\"...\",\"options\":[\"...\"]}}\n\
or {{\"supported\":false,\"reason\":\"...\",\"examples\":[\"...\",\"...\"]}}"
    );
    let user = format!("City: {city}\nUser question: {raw}");
    match client.complete(model, &sys, &user, 700).await {
        Ok(text) => Ok(from_json(&text, city)),
        // Model unreachable is NOT "unsupported" — surface it as an error so the
        // caller (the API handler → frontend) can fall back to heuristic framing
        // instead of dead-ending the user at a "try rephrasing" card.
        Err(e) => Err(anyhow::anyhow!("question router unavailable: {e}")),
    }
}

fn from_json(text: &str, city: &str) -> ParsedQuestion {
    let v = match extract_json(text) {
        Ok(v) => v,
        Err(_) => {
            return ParsedQuestion::unsupported(
                "Could not parse the question into a supported form.",
                default_examples(city),
            )
        }
    };
    let supported = v.get("supported").and_then(|x| x.as_bool()).unwrap_or(false);
    if !supported {
        let reason = v
            .get("reason")
            .and_then(|x| x.as_str())
            .unwrap_or("This question isn't phrased in a way the resident panel can answer.")
            .to_string();
        let examples: Vec<String> = v
            .get("examples")
            .and_then(|x| x.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
            .filter(|e: &Vec<String>| !e.is_empty())
            .unwrap_or_else(|| default_examples(city));
        return ParsedQuestion::unsupported(&reason, examples);
    }
    let framing = v
        .get("framing")
        .and_then(|x| x.as_str())
        .map(|s| s.to_lowercase())
        .filter(|s| s == "vote" || s == "belief" || s == "options" || s == "consumer")
        .unwrap_or_else(|| "vote".to_string());
    let options: Vec<String> = v
        .get("options")
        .and_then(|x| x.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    // A declared "options" framing with <2 options falls back to vote.
    let framing = if framing == "options" && options.len() < 2 { "vote".to_string() } else { framing };
    ParsedQuestion {
        supported: true,
        framing,
        question: v.get("question").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        description: v.get("description").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        options,
        reason: String::new(),
        examples: Vec::new(),
    }
}
