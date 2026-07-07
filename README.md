# audience twin

**test your campaign on the whole city — before spending a dollar**

AudienceTwin is a synthetic market for testing marketing before it ships. Paste ad copy, a
tagline, or a launch announcement, and a population sampled from **real US Census PUMS
microdata** — weighted like a proper survey — reacts to it:

- **Funnel** — attention → relevance → intent, weighted, with a 95% CI on intent.
- **Audience builder** — compose targets the way ad platforms do (age, income, education,
  housing, occupation, survey-derived interests) with a live census-weighted reach count;
  every test then runs on exactly that group.
- **Segments** — who it excites and who it repels, with the *why* in each archetype's own words.
- **A/B/n arena** — paste 2–5 variants (one per line) for an instant ranked comparison,
  including where the ranking flips by demographic.
- **Targeting export** — one click turns the responding segments into an ad-platform-ready
  targeting spec (age/income/education/tenure/geo filters + a media brief).
- **Counterfactual shocks** — branch the simulation, broadcast an event ("competitor cuts
  prices", "brand hit by bad press"), and re-test to see the resonance delta.

**Privacy story: nobody is tracked.** There is no user data anywhere in the system — the
market is rebuilt from public, anonymized census microdata and public survey statistics
(ATUS routines, CEX spending, Pew religion), then brought to life with seeded, deterministic
personas. Segment-level targeting without surveillance.

> Estimates are synthetic-panel analysis (an LLM reasoning over census-weighted archetypes),
> not real-user data. Treat them as a rehearsal and validate with a holdout before spend.

## How it works (inherited engine)

AudienceTwin is a fork of [sim francisco](https://github.com/tejasprabhune/simfrancisco)
by [Tejas Prabhune](https://tejasprabhune.github.io) and
[Tanmayi Dasari](https://tanmayi2.github.io/) (2nd place, Claude Build Day, June 2026),
which backtested real 2024 elections leakage-free (predicted 81.3% vs actual 83.8% on the
SF two-party presidential share, using GPT-4o whose Oct-2023 cutoff predates the outcome).

The engine (Rust · axum · sqlite): agents sampled from ACS PUMS joint microdata for five
cities (SF, NYC, LA, Chicago, Miami) carry their survey weight `PWGTP`; they cluster into
≤160 demographic archetypes; one batched LLM call scores each archetype's response to your
message; results post-stratify back through the census weights
(`p̂ = Σ wᵢ·pᵢ / Σ wᵢ`). A poll costs ~a dozen LLM calls regardless of population size,
and a sqlite prompt cache makes repeat runs free and byte-identical.

New in this fork: the `Consumer` framing + lifestyle-grounded prompt, consumer value axes
(price sensitivity, novelty, brand loyalty), archetype-level segment discovery with
targeting export, `POST /branches/{id}/test-message`, `POST /branches/{id}/ab-test`,
`GET /polls/{id}/segments|export`, and a marketing backtest rubric.

## The receipts

`rubric_marketing.yaml` scores the engine against **resolved marketing outcomes the
model's knowledge cutoff predates** (Bud Light's #1-recovery question, Vision Pro
first-year adoption, Threads' 200M-MAU growth, McDonald's $5 Meal Deal traction — sources
inline), plus direction-only message shocks and wide-tolerance preference-share smoke
tests. Same discipline as the elections rubric it forks: frozen targets, no outcome
leakage, an unscored weak-instrument control bucket.

```bash
cargo run --bin validate -- --rubric rubric_marketing.yaml   # exits 0 iff gate cleared
```

## Reproduce it

```bash
# 0) secret: copy .env.example -> .env, set ANTHROPIC_API_KEY (live) and/or
#    MODEL_API_KEY (Azure, for the gpt-4o backtests). Without a key the API still
#    runs (MODEL_OFFLINE=1) and returns neutral estimates.

cargo test                                   # 44 green: engine, weighting, contract, segments
MODEL_OFFLINE=1 PORT=8080 cargo run --bin server   # axum API on :8080 (offline mode)

cd frontend && python3 -m http.server 8123   # → http://localhost:8123 (auto-targets :8080)
```

Open the app, click **test**, paste a tagline (or several, one per line), and watch the
city react. Deployment matches upstream: Dockerfile + fly.toml for the API, static
frontend anywhere (`frontend/src/config.js` sets the production API base).
