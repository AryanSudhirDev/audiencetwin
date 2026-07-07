// ─────────────────────────────────────────────────────────────────────────
// sim francisco · pixel-map frontend · orchestration
//
// Flow:  idle → click "ask" (bottom-center) → multiline composer
//        → submit → branch + poll the electorate (composer shows "predicting…")
//        → stochastic green/red verdicts pop over the sprite crowd
//        → result card expands above the composer → dismiss → idle
// Map:   click anywhere → camera zooms into that spot (sprites walk the roads);
//        the "whole city" button returns to the overview.
// ─────────────────────────────────────────────────────────────────────────

import { SIM, PREDICT, TIMING, MAP } from "./config.js";
import { SFMap } from "./map.js";
import { assignVerdicts } from "./verdict.js";
import * as api from "./api.js";

const $ = (id) => document.getElementById(id);
const els = {
  canvas: $("map"),
  titleSelect: $("title-select"),
  titleBtn: $("title-btn"),
  titleCurrent: $("title-current"),
  titleMenu: $("title-menu"),
  status: $("status"),
  newsBubble: $("news-bubble"),
  boot: $("boot"),
  bootFill: $("boot-fill"),
  returnBtn: $("return"),
  summary: $("summary"),
  summaryLabel: $("summary-label"),
  summaryText: $("summary-text"),
  progress: $("progress"),
  progressFill: $("progress-fill"),
  progressLabel: $("progress-label"),
  dock: $("dock"),
  ask: $("ask"),
  askInput: $("ask-input"),
  askLabel: $("ask-label"),
  resultCard: $("result-card"),
  toast: $("toast"),
  infoBtn: $("info-btn"),
  about: $("about"),
  aboutScrim: $("about-scrim"),
  aboutClose: $("about-close"),
  charCard: $("char-card"),
  audBtn: $("aud-btn"),
  audPanel: $("aud-panel"),
  audClose: $("aud-close"),
  audReach: $("aud-reach"),
  audGroups: $("aud-groups"),
  audUse: $("aud-use"),
  audClear: $("aud-clear"),
  audPill: $("aud-pill"),
  audPillText: $("aud-pill-text"),
  audPillX: $("aud-pill-x"),
  studio: $("studio"),
  studioScrim: $("studio-scrim"),
  studioClose: $("studio-close"),
  studioRun: $("studio-run"),
  studioAudText: $("studio-aud-text"),
  studioAudEdit: $("studio-aud-edit"),
};

const map = new SFMap(els.canvas);
const show = (el) => el.classList.remove("hidden");
const hide = (el) => el.classList.add("hidden");

const state = {
  phase: "booting",
  simId: null, mainBranch: null, branchId: null,
  lastResult: null, reqId: 0, abort: null,
  residents: SIM.n,
  cities: [],            // [{slug, display, bbox, ...}] from GET /cities
  city: null,            // the active city object (falls back to a synthetic "sf")
  switching: false,      // true while a city swap is re-creating the simulation
  news: [],              // the active city's recent articles (expandable bubble)
  newsExpanded: false,   // whether the news bubble is showing all of them
};

// fallback city when /cities is unavailable — keeps the single-city SF behavior.
const SF_FALLBACK = { slug: "sf", display: "sim francisco", bbox: { ...MAP.bbox }, default: true };
const citySlug = () => state.city?.slug || "sf";

// fetch LLM chatter for the residents now on screen (sparse, batched, best-effort)
async function requestChatter(ids) {
  if (!state.mainBranch || !ids?.length) return;
  const branch = state.mainBranch;
  try {
    const data = await api.getChatter(branch, ids);
    if (branch !== state.mainBranch) return;            // city swapped mid-flight — drop it
    const ch = data?.chatter || {};
    for (const [id, text] of Object.entries(ch)) map.setThought(Number(id), text);
  } catch { /* best-effort: residents keep their neutral fallback thought */ }
}
map.onNeedChatter = requestChatter;

const isBusy = () => state.phase === "waiting" || state.phase === "reveal";
const inputOpen = () => !els.studio.classList.contains("hidden");

function setAsk(s) {
  els.ask.dataset.state = s;
  els.askLabel.textContent = s === "busy" ? "testing…" : "open studio";
}

function cleanupBranch() {
  if (state.branchId) { api.deleteBranch(state.branchId); state.branchId = null; }
}

// ── boot ───────────────────────────────────────────────────────────────
// 0 → 1 progress on the thin boot bar. createSim is one slow step (~0.2); the
// agent fetch is paged, so it fills the rest (0.2 → 0.97) as residents arrive.
function setBoot(p) { els.bootFill.style.width = `${Math.round(Math.max(0, Math.min(1, p)) * 100)}%`; }

async function boot() {
  map.onZoomChange = (zoomedIn) => { zoomedIn ? show(els.returnBtn) : hide(els.returnBtn); };
  map.start();
  els.status.textContent = "waking the city…";

  // Load the city catalog first (best-effort). If it fails we keep the existing
  // single-city SF behavior — the switcher just stays hidden.
  let initial = SF_FALLBACK;
  try {
    const data = await api.getCities();
    const cities = (data?.cities || []).filter((c) => c && c.slug);
    if (cities.length) {
      state.cities = cities;
      initial = cities.find((c) => c.default) || cities[0];
      buildTitleSelect();
    }
  } catch (err) {
    console.warn("city catalog unavailable, falling back to SF:", err);
  }

  await loadCity(initial);
}

// Create (or re-create) the simulation for a city, point the map base/bbox at it,
// load that city's agents and reset the overview. Shared by boot + the switcher.
async function loadCity(city) {
  state.city = city;
  // point the renderer at this city's tiles + bbox before agents are placed
  MAP.base = `assets/${city.slug}_tiles.png`;
  if (city.bbox) MAP.bbox = { ...city.bbox };
  map.setBase(MAP.base);
  syncActiveTitle();

  els.status.textContent = `waking ${city.display}…`;
  hide(els.newsBubble);            // clear the previous city's news while loading
  show(els.boot); setBoot(0.06);
  try {
    const sim = await api.createSimulation({ city: city.slug });
    state.simId = sim.simulation_id;
    state.mainBranch = sim.main_branch;
    setBoot(0.2);
    const agents = await api.getAllAgents(state.mainBranch, (loaded, total) => {
      setBoot(0.2 + 0.77 * (total ? loaded / total : 0));
    });
    if (!agents.length) throw new Error("no agents returned");
    map.setAgents(agents);
    state.residents = agents.length;
    map.setSim(city.slug, state.mainBranch);     // scope ambient chatter to this city + branch
    setBoot(1);
    setIdleStatus();
    // let the bar finish, fade it out, then surface the news in its place (no overlap)
    setTimeout(() => { hide(els.boot); loadNews(city.slug); }, 450);
    state.phase = "idle";
  } catch (err) {
    console.error(err);
    hide(els.boot);
    hide(els.newsBubble);
    state.simId = null; state.mainBranch = null;
    map.setAgents(fallbackAgents(SIM.n));        // never leave an empty city
    els.status.textContent = "offline preview · backend unreachable";
    toast("Couldn't reach the backend — showing an offline preview.");
    state.phase = "error";
  }
}

function setIdleStatus() {
  const n = state.residents.toLocaleString();
  const display = (state.city?.display || "san francisco").toLowerCase();
  const kd = state.city?.knowledge_date;
  // the clock = the date up to which the residents know the news (their knowledge cutoff)
  const clock = kd
    ? `<span class="status-clock">residents know the news up to ${escapeHtml(fmtDate(kd))}</span>`
    : "";
  if (window.innerWidth < 560) {
    els.status.innerHTML = `${n} residents`;              // compact on phones
  } else {
    els.status.innerHTML = `${escapeHtml(display)} · ${n} residents${clock}`;
  }
  show(els.status);
}

function fmtDate(iso) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// fetch the city's recent news into the bubble (best-effort); click to expand all
async function loadNews(slug) {
  state.newsExpanded = false;
  try {
    const data = await api.getNews(slug);
    state.news = data.articles || [];
    if (!state.news.length) { hide(els.newsBubble); return; }
    renderNews();
    show(els.newsBubble);
  } catch {
    state.news = [];
    hide(els.newsBubble);
  }
}

// render the news bubble in its current (collapsed / expanded) state
function renderNews() {
  const arts = state.news;
  if (!arts.length) { hide(els.newsBubble); return; }
  els.newsBubble.dataset.expanded = state.newsExpanded ? "true" : "false";
  const caret = arts.length > 1
    ? `<svg class="news-toggle" viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" d="M6 9l6 6 6-6"/></svg>`
    : "";
  const head = `<span class="news-head"><span>informing the residents</span>${caret}</span>`;
  // on mobile the status drops the clock for space, so surface it here when opened
  const kd = state.city?.knowledge_date;
  const clock = (state.newsExpanded && kd && window.innerWidth < 560)
    ? `<div class="news-clock">residents know the news up to ${escapeHtml(fmtDate(kd))}</div>` : "";
  const body = clock + (state.newsExpanded
    ? arts.map((a) =>
        `<div class="news-art">` +
        (a.date ? `<span class="news-art-date">${escapeHtml(fmtDate(a.date))}</span>` : "") +
        `<span class="news-art-head">${escapeHtml(a.headline)}</span>` +
        (a.summary ? `<span class="news-art-sum">${escapeHtml(a.summary)}</span>` : "") +
        `</div>`
      ).join("")
    : arts.slice(0, 3).map((a) => `<span class="news-item">${escapeHtml(a.headline)}</span>`).join(""));
  els.newsBubble.innerHTML = head + body;
}

// click the bubble to expand it to all the news updating the residents (and back)
els.newsBubble.addEventListener("click", () => {
  if (!state.news.length) return;
  state.newsExpanded = !state.newsExpanded;
  renderNews();
});

// ── title-select: the title itself is the city switcher ────────────────────
function buildTitleSelect() {
  els.titleMenu.innerHTML = state.cities.map((c) =>
    `<button class="title-option" type="button" role="option" data-slug="${escapeHtml(c.slug)}"
       aria-selected="false">${escapeHtml(c.display)}</button>`
  ).join("");
  els.titleMenu.querySelectorAll(".title-option").forEach((btn) => {
    btn.addEventListener("click", () => { closeTitleMenu(); onSelectCity(btn.dataset.slug); });
  });
  syncActiveTitle();
}

function titleMenuOpen() { return els.titleBtn.getAttribute("aria-expanded") === "true"; }
function openTitleMenu() {
  if (state.cities.length <= 1 || state.switching) return;
  show(els.titleMenu);
  els.titleBtn.setAttribute("aria-expanded", "true");
}
function closeTitleMenu() {
  hide(els.titleMenu);
  els.titleBtn.setAttribute("aria-expanded", "false");
}
function toggleTitleMenu() { titleMenuOpen() ? closeTitleMenu() : openTitleMenu(); }

// reflect the active city in the title button + the menu; lock while swapping
function syncActiveTitle() {
  const city = state.cities.find((c) => c.slug === citySlug());
  els.titleCurrent.textContent = city?.display || state.city?.display || "sim francisco";
  els.titleMenu.querySelectorAll(".title-option").forEach((btn) => {
    btn.setAttribute("aria-selected", btn.dataset.slug === citySlug() ? "true" : "false");
    btn.disabled = state.switching;
  });
  els.titleBtn.disabled = state.switching || state.cities.length <= 1;
}

// title-button toggles the dropdown; click-away / Escape close it
els.titleBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (!els.titleBtn.disabled) toggleTitleMenu();
});
document.addEventListener("click", (e) => {
  if (titleMenuOpen() && !els.titleSelect.contains(e.target)) closeTitleMenu();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && titleMenuOpen()) closeTitleMenu();
});

async function onSelectCity(slug) {
  if (state.switching || slug === citySlug()) return;
  const city = state.cities.find((c) => c.slug === slug);
  if (!city) return;

  // tear down any in-flight prediction / lingering UI from the previous city
  state.reqId++;
  if (state.abort) { state.abort.abort(); state.abort = null; }
  map.onProgress = null; map.onRevealComplete = null;
  els.progress.classList.remove("indeterminate");
  cleanupBranch();
  closeCharCard();
  hide(els.summary); hide(els.resultCard);
  if (inputOpen()) closeInput();

  state.switching = true;
  state.phase = "booting";
  syncActiveTitle();
  try {
    await loadCity(city);
  } finally {
    state.switching = false;
    syncActiveTitle();
  }
}
// keep the status text right-sized across orientation changes
window.addEventListener("resize", () => {
  if (state.phase === "idle" || state.phase === "results") setIdleStatus();
});

// random points inside the map bbox, for the offline preview only
function fallbackAgents(n) {
  const { bbox } = map.proj;
  const out = [];
  for (let i = 0; i < n; i++) {
    const lon = bbox.minLon + Math.random() * (bbox.maxLon - bbox.minLon);
    const lat = bbox.minLat + Math.random() * (bbox.maxLat - bbox.minLat);
    out.push({ lonlat: [lon, lat] });
  }
  return out;
}

// ── audience builder (Meta-Ads-style filter composer) ─────────────────────
// Chip groups mirror the backend filter grammar (crate::audience): OR within a
// group, AND across groups. A debounced /audience call keeps the reach counter
// live; "Use this audience" applies the filter to every subsequent test.
const AUD_GROUPS = [
  { key: "age_band", label: "age", chips: [["18-24","18–24"],["25-34","25–34"],["35-44","35–44"],["45-54","45–54"],["55-64","55–64"],["65+","65+"]] },
  { key: "sex", label: "sex", chips: [["female","women"],["male","men"]] },
  { key: "income_q", label: "income", chips: [["q0","lowest 20%"],["q1","lower-mid"],["q2","middle"],["q3","upper-mid"],["q4","top 20%"]] },
  { key: "educ", label: "education", chips: [["hs","high school"],["some_college","some college"],["bachelors","bachelor's"],["graduate","graduate"]] },
  { key: "tenure", label: "housing", chips: [["rent","renters"],["own","homeowners"]] },
  { key: "employed", label: "work status", chips: [["yes","employed"],["no","not working"]] },
  { key: "occupation", label: "occupation", chips: [["tech","tech"],["manager","management"],["healthcare","healthcare"],["sales","sales/office"],["teacher","education"],["service","service"],["engineer","engineering"],["artist","creative/media"]] },
  { key: "interest", label: "interests", chips: [["hiking_outdoors","outdoors"],["team_sports","sports"],["gym_fitness","fitness"],["gaming","gaming"],["reading","reading"],["cooking","cooking"],["dining_out","dining out"],["live_music_arts","music & arts"],["gardening","gardening"],["volunteering","volunteering"],["travel","travel"]] },
];
const aud = { sel: {}, filter: null, reach: null, debounce: null };

function audFilterString(sel = aud.sel) {
  const parts = [];
  for (const g of AUD_GROUPS) {
    const on = (sel[g.key] || []);
    if (on.length) parts.push(`${g.key}=${on.join("|")}`);
  }
  return parts.length ? parts.join(",") : null;
}

// short human label for the pill, e.g. "renters · 25–34/35–44 · gaming"
function audHumanLabel() {
  const bits = [];
  for (const g of AUD_GROUPS) {
    const on = aud.sel[g.key] || [];
    if (!on.length) continue;
    const labels = on.map((v) => (g.chips.find(([k]) => k === v) || [v, v])[1]);
    bits.push(labels.join("/"));
  }
  return bits.join(" · ") || "everyone";
}

function buildAudPanel() {
  els.audGroups.innerHTML = AUD_GROUPS.map((g) => `
    <div class="aud-group">
      <div class="aud-group-label">${escapeHtml(g.label)}</div>
      <div class="aud-chips">${g.chips.map(([v, label]) =>
        `<button type="button" class="aud-chip" data-group="${escapeHtml(g.key)}" data-value="${escapeHtml(v)}">${escapeHtml(label)}</button>`
      ).join("")}</div>
    </div>`).join("");
  els.audGroups.querySelectorAll(".aud-chip").forEach((btn) => {
    btn.addEventListener("click", () => {
      const g = btn.dataset.group, v = btn.dataset.value;
      const on = (aud.sel[g] = aud.sel[g] || []);
      const i = on.indexOf(v);
      if (i >= 0) on.splice(i, 1); else on.push(v);
      btn.classList.toggle("on", i < 0);
      // LIVE: the selection IS the audience — the city dims as you click,
      // the pill + studio line follow, and the weighted reach re-sizes.
      syncAudienceUI();
      scheduleReach();
    });
  });
}

function scheduleReach() {
  clearTimeout(aud.debounce);
  aud.debounce = setTimeout(updateReach, 220);
}

async function updateReach() {
  const f = audFilterString();
  if (!f) { aud.reach = null; els.audReach.textContent = "everyone · whole city"; return; }
  if (!state.mainBranch) { els.audReach.textContent = "backend offline — can't size the audience"; return; }
  els.audReach.textContent = "sizing…";
  try {
    const r = await api.getAudience(state.mainBranch, f);
    aud.reach = r;
    const people = r.weighted_reach >= 1000 ? `${Math.round(r.weighted_reach / 1000)}k` : `${Math.round(r.weighted_reach)}`;
    els.audReach.textContent = `~${people} people · ${Math.round(r.share_of_population * 100)}% of the city · ${r.matched.toLocaleString()} panelists`;
    syncAudienceUI();      // fold the fresh reach into the pill + studio line
  } catch (err) {
    els.audReach.textContent = `couldn't size: ${err.message}`;
  }
}

const audOpen = () => !els.audPanel.classList.contains("hidden");
function openAud() { buildAudPanelOnce(); show(els.audPanel); }
function closeAud() { hide(els.audPanel); }
let audBuilt = false;
function buildAudPanelOnce() { if (!audBuilt) { buildTitleForChips(); buildAudPanel(); audBuilt = true; } }
function buildTitleForChips() { /* chips reflect current selection on rebuild */ }

// client-side approximation of the backend filter for map dimming (only the
// attributes present in the /agents payload; income/religion etc. skip dimming)
function agentMatchesAud(a) {
  const sel = aud.sel;
  const band = a.age == null ? null : a.age < 18 ? "u18" : a.age < 25 ? "18-24" : a.age < 35 ? "25-34" : a.age < 45 ? "35-44" : a.age < 55 ? "45-54" : a.age < 65 ? "55-64" : "65+";
  const checks = {
    age_band: () => !band || sel.age_band.includes(band),
    sex: () => !a.sex || sel.sex.includes(a.sex),
    educ: () => !a.educ || sel.educ.includes(a.educ),
    tenure: () => !a.tenure || sel.tenure.includes(a.tenure),
    occupation: () => !a.occupation || sel.occupation.some((v) => a.occupation.toLowerCase().includes(v)),
    interest: () => !a.interest_keys || sel.interest.some((v) => a.interest_keys.includes(v)),
  };
  for (const [k, fn] of Object.entries(checks)) {
    if (sel[k]?.length && !fn()) return false;
  }
  return true;
}

// The selection is live: dimming, the pill, and the studio's audience line all
// update on every chip click. aud.filter mirrors the current selection.
function syncAudienceUI() {
  aud.filter = audFilterString();
  if (aud.filter) {
    els.audPillText.textContent = audHumanLabel();
    show(els.audPill);
    map.setAudienceDim((a) => agentMatchesAud(a));
  } else {
    hide(els.audPill);
    map.setAudienceDim(null);
  }
  const reachBit = aud.reach && aud.filter
    ? ` · ~${aud.reach.weighted_reach >= 1000 ? Math.round(aud.reach.weighted_reach / 1000) + "k" : Math.round(aud.reach.weighted_reach)} people`
    : "";
  els.studioAudText.textContent = aud.filter ? `${audHumanLabel()}${reachBit}` : "everyone · whole city";
}

function clearAudience() {
  aud.sel = {};
  aud.reach = null;
  if (audBuilt) {
    els.audGroups.querySelectorAll(".aud-chip.on").forEach((b) => b.classList.remove("on"));
    els.audReach.textContent = "everyone · whole city";
  }
  syncAudienceUI();
}

els.audBtn.addEventListener("click", () => (audOpen() ? closeAud() : openAud()));
els.audClose.addEventListener("click", closeAud);
els.audUse.addEventListener("click", closeAud);       // selection is already live
els.audClear.addEventListener("click", clearAudience);
els.audPillX.addEventListener("click", clearAudience);
els.studioAudEdit.addEventListener("click", () => openAud());

// ── campaign brief (optional, shown while composing) ──────────────────────
function currentBrief() {
  const b = {
    product: $("brief-product").value.trim(),
    objective: $("brief-objective").value,
    channel: $("brief-channel").value,
    price_note: $("brief-price").value.trim(),
  };
  return Object.values(b).some(Boolean) ? b : null;
}

// ── campaign studio (the full test workspace) ─────────────────────────────
// Opened from the center dock button. Holds the big message/variants box, the
// brief fields, and the audience summary. `prefill` (optional) seeds the box.
function openInput(prefill) {
  if (isBusy()) return;
  if (state.phase === "error" || !state.simId) { toast("Tests need the backend — it's currently unreachable."); return; }
  cleanupBranch();
  map.clearVerdicts();
  closeCharCard();
  hide(els.summary);
  hide(els.resultCard);
  setAsk("input");
  syncAudienceUI();
  show(els.studioScrim);
  show(els.studio);
  state.phase = "idle";
  setIdleStatus();
  requestAnimationFrame(() => { if (prefill != null) els.askInput.value = prefill; els.askInput.focus(); });
}

function closeInput() {
  setAsk("idle");
  hide(els.studio);
  hide(els.studioScrim);
  els.askInput.blur();
}

function dismissResults() {
  hide(els.resultCard);
  hide(els.summary);
  map.clearVerdicts();
  cleanupBranch();
  setAsk("idle");
  setIdleStatus();
  state.phase = "idle";
}

function cancelPrediction() {
  state.reqId++;
  if (state.abort) { state.abort.abort(); state.abort = null; }
  map.onProgress = null; map.onRevealComplete = null;
  els.progress.classList.remove("indeterminate");
  hide(els.summary);
  hide(els.resultCard);
  map.clearVerdicts();
  cleanupBranch();
  setAsk("idle");
  setIdleStatus();
  state.phase = "idle";
}

// heuristic framing, used only as a fallback when /parse is unavailable
function guessFraming(question) {
  if (splitVariants(question)) return "consumer";     // multi-line taglines → A/B test
  return /\b(will|won't|by \d{4}|going to)\b/i.test(question) ||
    /^(will|is|are|does|do|can|could|would|should)\b/i.test(question) ? "belief" : "vote";
}

// 2-5 short non-empty lines → treat as A/B variants; otherwise null (one message).
function splitVariants(raw) {
  const lines = (raw || "").split(/\n+/).map((l) => l.trim()).filter(Boolean);
  if (lines.length >= 2 && lines.length <= 5 && lines.every((l) => l.length <= 120)) return lines;
  return null;
}

// ── prediction flow ─────────────────────────────────────────────────────
// 1) classify the question for the current city (POST /cities/<slug>/parse)
// 2) if unsupported → a gentle "try rephrasing" card (no poll)
// 3) if supported → poll the branch with the parsed {framing, question, description, options}
async function runPrediction(question) {
  question = (question || "").trim();
  if (!question) return;
  if (state.phase === "error" || !state.simId) { toast("Predictions need the backend — it's currently unreachable."); return; }

  cleanupBranch();
  const myReq = ++state.reqId;
  state.abort = new AbortController();
  const signal = state.abort.signal;
  state.phase = "waiting";
  setAsk("busy");
  hide(els.studio);
  hide(els.studioScrim);
  els.askInput.blur();

  els.summaryLabel.textContent = "READING";
  els.summaryText.textContent = question;
  els.progressFill.style.width = "12%";
  els.progress.classList.add("indeterminate");
  els.progressLabel.textContent = "understanding your question… (esc to cancel)";
  hide(els.resultCard);
  show(els.summary);
  map.setWaiting();

  try {
    // classify first; fall back to a heuristic binary framing if /parse is missing
    let parsed = null;
    try {
      parsed = await api.parseQuestion(citySlug(), question, signal);
    } catch (perr) {
      console.warn("parse unavailable, falling back to binary framing:", perr);
    }
    if (myReq !== state.reqId) return;

    if (parsed && parsed.supported === false) {
      showRephrase(parsed, question);
      return;
    }

    const framing = parsed?.framing || guessFraming(question);
    const description = parsed?.description || "";
    const options = parsed?.options && parsed.options.length ? parsed.options : undefined;
    const pollQuestion = parsed?.question || question;

    const variants = framing === "consumer" ? splitVariants(question) : null;
    els.summaryLabel.textContent = framing === "consumer" ? (variants ? "A/B TESTING" : "TESTING") : "PREDICTING";
    els.progressFill.style.width = "18%";
    els.progressLabel.textContent = framing === "consumer"
      ? "showing it to the whole city… (esc to cancel)"
      : "tallying the electorate… (esc to cancel)";

    const branch = await api.createBranch(state.simId, { ticks: PREDICT.branch_ticks, name: "predict", signal });
    if (myReq !== state.reqId) { api.deleteBranch(branch.branch_id); return; }
    state.branchId = branch.branch_id;

    // the active audience + brief ride along on every consumer test
    const audienceArgs = aud.filter ? { audience: aud.filter } : {};
    const brief = currentBrief();
    const briefArgs = brief ? { brief } : {};

    let result;            // shape used by the reveal (p_yes + sample_rationales)
    let bundle = null;     // consumer bundle (test-message / ab-test) for the report card
    if (framing === "consumer" && variants) {
      bundle = await api.abTest(state.branchId, {
        variants, context: description, model: PREDICT.model, ...audienceArgs, ...briefArgs,
      }, signal);
      result = bundle.variants[bundle.winner.index].result;
    } else if (framing === "consumer") {
      bundle = await api.testMessage(state.branchId, {
        message: pollQuestion, context: description, model: PREDICT.model, ...audienceArgs, ...briefArgs,
      }, signal);
      result = bundle.result;
    } else {
      result = await api.poll(state.branchId, {
        question: pollQuestion, description, framing, ...(options ? { options } : {}),
        as_of_date: PREDICT.as_of_date, model: PREDICT.model, ...audienceArgs,
      }, signal);
    }
    if (myReq !== state.reqId) return;

    state.lastResult = bundle ? { ...bundle, framing } : { ...result, framing, question: pollQuestion };

    // p_yes drives the on-map green/red reveal for every path; for options it is the
    // winning option's share, for A/B tests the winning variant's resonance — the
    // crowd always visualizes the headline number's strength.
    const verdicts = assignVerdicts(map.agents, result.p_yes, pollQuestion, map.proj.planarSize);
    map.setRationales(result.sample_rationales);   // real per-agent reasoning → thought bubbles
    els.progress.classList.remove("indeterminate");
    els.progressLabel.textContent = `0 / ${map.agents.length.toLocaleString()} responses`;
    map.onProgress = onRevealProgress;
    map.onRevealComplete = () => { if (myReq === state.reqId) showResults(state.lastResult); };
    state.phase = "reveal";
    map.startReveal(verdicts, TIMING.revealMs);
  } catch (err) {
    if (myReq !== state.reqId) return;
    console.error(err);
    toast(`Poll failed: ${err.message}`);
    hide(els.summary);
    els.progress.classList.remove("indeterminate");
    cleanupBranch();
    setAsk("idle");
    setIdleStatus();
    state.phase = "idle";
  }
}

function onRevealProgress(done, total) {
  const pct = total ? Math.round((done / total) * 100) : 0;
  els.progressFill.style.width = `${Math.max(6, pct)}%`;
  els.progressLabel.textContent = `${done.toLocaleString()} / ${total.toLocaleString()} responses`;
}

// ── result card ──────────────────────────────────────────────────────────
function showResults(result) {
  state.phase = "results";
  setAsk("idle");
  els.progressFill.style.width = "100%";
  hide(els.summary);
  clearTimeout(toastTimer); hide(els.toast);

  if (result.kind === "ab-test") {
    showAbResults(result);
    return;
  }
  if (result.kind === "test-message") {
    showConsumerResults(result);
    return;
  }
  if (result.framing === "options" && Array.isArray(result.p_distribution) && result.p_distribution.length) {
    showOptionResults(result);
    return;
  }

  const pct = Math.round((result.p_yes ?? 0) * 100);
  const noPct = 100 - pct;
  const belief = result.framing === "belief";
  const ciLow = Math.round((result.ci_low ?? result.p_yes) * 100);
  const ciHigh = Math.round((result.ci_high ?? result.p_yes) * 100);
  const n = result.n_agents ?? map.agents.length;
  const rationales = (result.sample_rationales || []).slice(0, 3);

  els.resultCard.innerHTML = `
    <div class="res-q">${escapeHtml(result.question || "")}</div>
    <div class="res-headline">
      <span class="res-pct">${pct}<span class="res-pct-sym">%</span></span>
      <span class="res-verb">${belief ? "likely" : "vote yes"}</span>
    </div>
    <div class="res-bar">
      <div class="res-bar-yes" style="width:${pct}%"></div>
      <div class="res-bar-no" style="width:${noPct}%"></div>
    </div>
    <div class="res-legend">
      <span><i class="dot yes"></i>${belief ? "yes" : "support"} ${pct}%</span>
      <span><i class="dot no"></i>${belief ? "no" : "oppose"} ${noPct}%</span>
    </div>
    <div class="res-meta">${n.toLocaleString()} synthetic residents · 95% CI ${ciLow}–${ciHigh}%</div>
    ${rationales.length ? `<div class="res-why">
      <div class="res-why-label">what people said</div>
      <ul>${rationales.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
    </div>` : ""}
    <div class="res-actions">
      <button id="res-again" class="btn btn-primary">Ask another</button>
      <button id="res-dismiss" class="btn">Dismiss</button>
    </div>
  `;
  show(els.resultCard);
  wireResultActions();
}

// the "Ask another / Dismiss" footer is identical across every result card
function wireResultActions(focusEl) {
  const again = $("res-again");
  again.addEventListener("click", openInput);
  $("res-dismiss").addEventListener("click", dismissResults);
  requestAnimationFrame(() => (focusEl || again).focus());
}

const RESULT_ACTIONS = `
  <div class="res-actions">
    <button id="res-again" class="btn btn-primary">Ask another</button>
    <button id="res-dismiss" class="btn">Dismiss</button>
  </div>`;

// multi-option result: a horizontal bar per option (sorted desc), winner emphasized
function showOptionResults(result) {
  const dist = (result.p_distribution || [])
    .filter((d) => Array.isArray(d) && d.length >= 2)
    .map(([label, p]) => ({ label: String(label), p: Number(p) || 0 }))
    .sort((a, b) => b.p - a.p);
  const n = result.n_agents ?? map.agents.length;
  const rationales = (result.sample_rationales || []).slice(0, 3);

  const rows = dist.map((d, i) => {
    const pct = Math.round(d.p * 100);
    return `
      <div class="res-opt${i === 0 ? " win" : ""}">
        <div class="res-opt-head">
          <span class="res-opt-label">${escapeHtml(d.label)}</span>
          <span class="res-opt-pct">${pct}%</span>
        </div>
        <div class="res-opt-track"><div class="res-opt-fill" style="width:${pct}%"></div></div>
      </div>`;
  }).join("");

  els.resultCard.innerHTML = `
    <div class="res-q">${escapeHtml(result.question || "")}</div>
    <div class="res-options">${rows}</div>
    <div class="res-meta">${n.toLocaleString()} synthetic residents</div>
    ${rationales.length ? `<div class="res-why">
      <div class="res-why-label">what people said</div>
      <ul>${rationales.map((r) => `<li>${escapeHtml(r)}</li>`).join("")}</ul>
    </div>` : ""}
    ${RESULT_ACTIONS}
  `;
  show(els.resultCard);
  wireResultActions();
}

// ── campaign report cards (consumer framing) ─────────────────────────────
// segment chips: green "core" audiences (with weighted reach) + red "avoid" ones
function segmentChips(segments) {
  const segs = (segments || []).slice(0, 8);
  if (!segs.length) return "";
  const chip = (s) => {
    const reach = s.weighted_size >= 1000
      ? `${Math.round(s.weighted_size / 1000)}k people`
      : `${Math.round(s.weighted_size)} people`;
    const pct = Math.round((s.p_yes ?? 0) * 100);
    return `<span class="seg-chip ${s.kind}" title="${escapeHtml(s.targeting?.brief || "")}">
      ${escapeHtml(s.targeting?.brief?.split(" in ")[0] || s.label)} · ${pct}% · ~${reach}</span>`;
  };
  const core = segs.filter((s) => s.kind === "core");
  const avoid = segs.filter((s) => s.kind === "avoid");
  return `
    ${core.length ? `<div class="res-why-label">target these</div><div class="seg-row">${core.map(chip).join("")}</div>` : ""}
    ${avoid.length ? `<div class="res-why-label">message repels</div><div class="seg-row">${avoid.map(chip).join("")}</div>` : ""}`;
}

// 3-stage funnel graphic: attention → relevance → intent with drop-off deltas
function funnelBlock(funnel) {
  if (!funnel) return "";
  const stages = [
    ["notice it", funnel.attention],
    ["feels relevant", funnel.relevance],
    ["would act", funnel.intent],
  ];
  let prev = null;
  const rows = stages.map(([label, p]) => {
    const pct = Math.round((p ?? 0) * 100);
    const drop = prev == null ? "" : `<span class="funnel-drop">−${Math.max(0, Math.round((prev - p) * 100))}</span>`;
    prev = p;
    return `
      <div class="funnel-row">
        <span class="funnel-label">${label}</span>
        <div class="funnel-track"><div class="funnel-fill" style="width:${pct}%"></div></div>
        <span class="funnel-pct">${pct}%${drop}</span>
      </div>`;
  }).join("");
  return `<div class="res-why-label">the funnel</div><div class="funnel">${rows}</div>`;
}

// "tested on: …" line when an audience filter was active for this test
function testedOnLine() {
  if (!aud.filter) return "";
  const r = aud.reach;
  const reach = r ? ` · ~${r.weighted_reach >= 1000 ? Math.round(r.weighted_reach / 1000) + "k" : Math.round(r.weighted_reach)} people` : "";
  return `<div class="res-audience">tested on: ${escapeHtml(audHumanLabel())}${reach}</div>`;
}

// copy the ad-platform targeting spec for a completed test to the clipboard
async function copyTargetingSpec(pollId, btn) {
  try {
    const spec = await api.getExport(pollId);
    await navigator.clipboard.writeText(JSON.stringify(spec, null, 2));
    if (btn) btn.textContent = "copied ✓";
    toast("Targeting spec copied — paste it into your media plan.");
  } catch (err) {
    toast(`Couldn't export the spec: ${err.message}`);
  }
}

// single-message campaign report: resonance headline + segments + reasons + export
function showConsumerResults(bundle) {
  const r = bundle.result || {};
  const pct = Math.round((r.p_yes ?? 0) * 100);
  const ciLow = Math.round((r.ci_low ?? r.p_yes ?? 0) * 100);
  const ciHigh = Math.round((r.ci_high ?? r.p_yes ?? 0) * 100);
  const n = r.n_agents ?? map.agents.length;
  const rationales = (r.sample_rationales || []).slice(0, 3);
  const hasCore = (r.segments || []).some((s) => s.kind === "core");

  els.resultCard.innerHTML = `
    <div class="res-q">${escapeHtml(bundle.message || "")}</div>
    <div class="res-headline">
      <span class="res-pct">${pct}<span class="res-pct-sym">%</span></span>
      <span class="res-verb">resonates</span>
    </div>
    <div class="res-bar">
      <div class="res-bar-yes" style="width:${pct}%"></div>
      <div class="res-bar-no" style="width:${100 - pct}%"></div>
    </div>
    <div class="res-meta">${n.toLocaleString()} synthetic residents · 95% CI ${ciLow}–${ciHigh}% · synthetic-panel estimate</div>
    ${testedOnLine()}
    ${funnelBlock(r.funnel)}
    ${segmentChips(r.segments)}
    ${rationales.length ? `<div class="res-why">
      <div class="res-why-label">what people said</div>
      <ul>${rationales.map((x) => `<li>${escapeHtml(x)}</li>`).join("")}</ul>
    </div>` : ""}
    <div class="res-actions">
      ${hasCore ? `<button id="res-export" class="btn">Copy targeting spec</button>` : ""}
      <button id="res-again" class="btn btn-primary">Test another</button>
      <button id="res-dismiss" class="btn">Dismiss</button>
    </div>
  `;
  show(els.resultCard);
  const exp = $("res-export");
  if (exp) exp.addEventListener("click", () => copyTargetingSpec(bundle.poll_id, exp));
  wireResultActions();
}

// A/B report: ranked variant bars + per-segment winners + export for the winner
function showAbResults(bundle) {
  const ranked = bundle.variants
    .map((v, i) => ({ ...v, i, p: v.result?.p_yes ?? 0 }))
    .sort((a, b) => b.p - a.p);
  const rows = ranked.map((v, rank) => {
    const pct = Math.round(v.p * 100);
    return `
      <div class="res-opt${rank === 0 ? " win" : ""}">
        <div class="res-opt-head">
          <span class="res-opt-label"><b>${escapeHtml(v.label)}</b> · ${escapeHtml(v.text)}</span>
          <span class="res-opt-pct">${pct}%</span>
        </div>
        <div class="res-opt-track"><div class="res-opt-fill" style="width:${pct}%"></div></div>
      </div>`;
  }).join("");
  // the most decisive demographic splits: biggest lead first, cross-variant only
  const splits = (bundle.segment_winners || [])
    .filter((s) => s.winner !== bundle.winner.index)
    .slice(0, 4)
    .map((s) => `<li>${escapeHtml(s.group)} (${escapeHtml(s.dimension)}) prefers <b>${escapeHtml(s.winner_label)}</b> at ${Math.round(s.resonance * 100)}%</li>`)
    .join("");
  const winnerSegs = bundle.variants[bundle.winner.index]?.result?.segments;

  els.resultCard.innerHTML = `
    <div class="res-q">A/B test · ${bundle.variants.length} variants · winner: <b>${escapeHtml(bundle.winner.label)}</b></div>
    <div class="res-options">${rows}</div>
    <div class="res-meta">${(ranked[0]?.result?.n_agents ?? map.agents.length).toLocaleString()} synthetic residents per variant · synthetic-panel estimate</div>
    ${testedOnLine()}
    ${funnelBlock(bundle.variants[bundle.winner.index]?.result?.funnel)}
    ${splits ? `<div class="res-why">
      <div class="res-why-label">where the ranking flips</div>
      <ul>${splits}</ul>
    </div>` : ""}
    ${segmentChips(winnerSegs)}
    <div class="res-actions">
      <button id="res-export" class="btn">Copy targeting spec</button>
      <button id="res-again" class="btn btn-primary">Test another</button>
      <button id="res-dismiss" class="btn">Dismiss</button>
    </div>
  `;
  show(els.resultCard);
  const exp = $("res-export");
  if (exp) exp.addEventListener("click", () => copyTargetingSpec(bundle.poll_id, exp));
  wireResultActions();
}

// gentle "try rephrasing" card for an unsupported question (no map reveal)
function showRephrase(parsed, question) {
  state.phase = "results";
  setAsk("idle");
  els.progress.classList.remove("indeterminate");
  hide(els.summary);
  clearTimeout(toastTimer); hide(els.toast);
  map.clearVerdicts();
  cleanupBranch();

  const reason = parsed.reason || "I couldn't turn that into a poll for this city.";
  const examples = (parsed.examples || []).filter(Boolean).slice(0, 4);

  els.resultCard.innerHTML = `
    <div class="res-q">${escapeHtml(question || "")}</div>
    <div class="res-rephrase-label">try rephrasing</div>
    <div class="res-rephrase-reason">${escapeHtml(reason)}</div>
    ${examples.length ? `<div class="res-examples">
      ${examples.map((ex) => `<button type="button" class="res-example">${escapeHtml(ex)}</button>`).join("")}
    </div>` : ""}
    ${RESULT_ACTIONS}
  `;
  show(els.resultCard);
  // clicking an example pre-fills the composer with it, ready to submit
  els.resultCard.querySelectorAll(".res-example").forEach((btn) => {
    btn.addEventListener("click", () => openInput(btn.textContent));
  });
  wireResultActions();
}

// ── misc ─────────────────────────────────────────────────────────────────
let toastTimer = null;
function toast(msg) {
  els.toast.textContent = msg;
  show(els.toast);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => hide(els.toast), 4200);
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const typingTarget = (el) => el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);

// ── events ───────────────────────────────────────────────────────────────
els.ask.addEventListener("click", () => {
  if (isBusy()) { cancelPrediction(); return; }
  if (inputOpen()) { els.askInput.focus(); return; }
  openInput();
});

// studio: plain Enter makes a new variant line; ⌘/Ctrl+Enter runs the test
els.askInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runPrediction(els.askInput.value); }
});
els.studioRun.addEventListener("click", () => runPrediction(els.askInput.value));
els.studioClose.addEventListener("click", closeInput);
els.studioScrim.addEventListener("click", closeInput);

els.returnBtn.addEventListener("click", () => { map.returnToOverview(); });

// ── character inspector (tap a character when zoomed in) ────────────────────
const charOpen = () => !els.charCard.classList.contains("hidden");
function closeCharCard() { hide(els.charCard); }
const RACE_LABEL = { white: "white", black: "Black", asian: "Asian", hispanic: "Latino/Hispanic", pacific: "Pacific Islander", native: "Native American", other_multi: "multiracial" };
const EDUC_LABEL = { lt_hs: "no HS diploma", hs: "high-school educated", some_college: "some college", bachelors: "bachelor's degree", graduate: "graduate degree" };
const ISSUE_LABEL = { s_housing: "housing", s_crime: "public safety", s_homeless: "homelessness", s_cost: "cost of living", s_environment: "climate", s_immigration: "immigration" };
function leanLabel(v, lo, hi) { if (v == null) return null; return v < -0.33 ? lo : v > 0.33 ? hi : null; }
function topIssues(v, n = 2) {
  if (!v) return [];
  return Object.keys(ISSUE_LABEL).map((k) => [ISSUE_LABEL[k], v[k] ?? 0]).sort((a, b) => b[1] - a[1]).slice(0, n).map((x) => x[0]);
}
function showCharCard(s) {
  if (!s || !s.name) return;                 // offline-preview agents have no persona
  const v = s.values || {};
  const dem = [s.age != null ? `${s.age}` : null, RACE_LABEL[s.race] || s.race, EDUC_LABEL[s.educ] || s.educ].filter(Boolean).join(" · ");
  const tags = [leanLabel(v.economic, "economically left", "economically right"), leanLabel(v.social, "socially progressive", "socially conservative")].filter(Boolean);
  const issues = topIssues(v, 2);
  const isPoll = s.verdict != null;
  const label = isPoll ? `leaning ${s.verdict}` : "thinking";
  const labelClass = isPoll ? (s.verdict === "yes" ? "yes" : "no") : "";
  const thought = isPoll && s.rationale ? s.rationale : s.thought;
  els.charCard.innerHTML = `
    <button id="char-close" class="char-close" aria-label="Close">×</button>
    <div class="char-head">
      <canvas id="char-portrait" class="char-portrait" width="46" height="46"></canvas>
      <div class="char-id">
        <div class="char-name">${escapeHtml(s.name)}</div>
        <div class="char-sub">${escapeHtml(dem)}${s.hood ? " · " + escapeHtml(s.hood) : ""}</div>
      </div>
    </div>
    <div class="char-tags">
      ${tags.map((t) => `<span class="char-tag">${escapeHtml(t)}</span>`).join("")}
      ${issues.map((i) => `<span class="char-tag issue">cares about ${escapeHtml(i)}</span>`).join("")}
    </div>
    <div class="char-think">
      <div class="char-label ${labelClass}">${label}</div>
      <div class="char-thought">“${escapeHtml(thought || "…")}”</div>
    </div>`;
  show(els.charCard);
  $("char-close").addEventListener("click", closeCharCard);
  map.drawCharTo($("char-portrait"), s.char, s.name?.[0]);
}
map.onSpriteTap = showCharCard;
map.onEmptyTap = () => { if (charOpen()) { closeCharCard(); return true; } return false; };

// about card (the ? button)
const aboutOpen = () => !els.about.classList.contains("hidden");
function openAbout() { show(els.about); show(els.aboutScrim); }
function closeAbout() { hide(els.about); hide(els.aboutScrim); }
els.infoBtn.addEventListener("click", openAbout);
els.aboutClose.addEventListener("click", closeAbout);
els.aboutScrim.addEventListener("click", closeAbout);

// (studio is modal: its scrim + × + Escape close it)

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (aboutOpen()) closeAbout();
    else if (audOpen()) closeAud();
    else if (charOpen()) closeCharCard();
    else if (isBusy()) cancelPrediction();
    else if (state.phase === "results") dismissResults();
    else if (inputOpen()) closeInput();
    else if (map.zoomedIn) map.returnToOverview();
  } else if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    if (!isBusy() && !inputOpen()) openInput();
  } else if (e.key === "/" && !isBusy() && !inputOpen() && !typingTarget(document.activeElement)) {
    e.preventDefault();
    openInput();
  }
});

boot();
