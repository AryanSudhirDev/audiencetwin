// ─────────────────────────────────────────────────────────────────────────
// "Market pulse" city renderer: the whole-city tile image re-tinted to night
// via ctx.filter, with residents as procedural GLOW ORBS — living points of
// light whose color is the art system (hue = identity, green/red = reaction).
//
// Perf: orbs are pre-rendered ONCE to small offscreen canvases (per hue and
// per verdict state) and blitted like sprites; no per-frame shadowBlur, so
// 10k residents stay smooth. Camera model: world space == base-image pixels;
// only the visible source sub-rect is blitted; off-screen orbs are culled.
//
// The frosted UI chrome lives in the HTML overlay; backdrop-filter can't touch
// canvas pixels.
// ─────────────────────────────────────────────────────────────────────────

import { COLORS, TIMING, MAP } from "./config.js";

const POP_MS = 340; // per-orb verdict bloom duration

const N_HUES = COLORS.orbHues.length;
const SPRITE_WORLD = 22;        // orb footprint in world px (~one 2 m cell ×~)
const BOB_HZ = 1.6;             // idle bob frequency (replaces the walk cycle)
// Keep the overview zoomed in enough that residents render as small orbs, not
// bare dots (dot LOD kicks in below ~9 on-screen px). Bigger cities have much
// larger tile images, so their fit-to-screen zoom would otherwise collapse.
const OVERVIEW_SPRITE_PX = 10;

// Pre-rendered orb stamps: STAMP_PX canvas per hue (neutral) + yes/no states.
// A radial gradient fakes the bloom — bright core, saturated mid, soft halo.
const STAMP_PX = 48;
function renderOrb(hue, sat = 90, core = "#ffffff") {
  const c = document.createElement("canvas");
  c.width = c.height = STAMP_PX;
  const g = c.getContext("2d");
  const r = STAMP_PX / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  grad.addColorStop(0.0, core);
  grad.addColorStop(0.22, `hsla(${hue}, ${sat}%, 72%, 0.95)`);
  grad.addColorStop(0.45, `hsla(${hue}, ${sat}%, 55%, 0.55)`);
  grad.addColorStop(1.0, `hsla(${hue}, ${sat}%, 50%, 0)`);
  g.fillStyle = grad;
  g.fillRect(0, 0, STAMP_PX, STAMP_PX);
  return c;
}
const ORBS = COLORS.orbHues.map((h) => renderOrb(h));
const ORB_YES = renderOrb(152, 100);   // neon mint bloom
const ORB_NO = renderOrb(348, 100);    // neon coral bloom
// solid dot colors for the sub-9px LOD (one per hue, brighter than the map)
const DOT_COLORS = COLORS.orbHues.map((h) => `hsl(${h}, 85%, 68%)`);

// Pokémon-style thought bubbles (shown when zoomed in)
const BUBBLE = { maxAtOnce: 7, sep: 165, cycleMs: 2600, font: '600 11px "neue-haas-grotesk-display", -apple-system, sans-serif', maxW: 156 };
const easeOutBack = (x) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); };

// ── diverse persona thoughts ────────────────────────────────────────────────
// Each agent's bubble is drawn from its FULL backend persona (value vector +
// demographics + neighborhood), mixing five modes so 1,200 residents read as
// 1,200 distinct people rather than one repeated complaint.
const ISSUE = {
  s_housing:     ["rent is brutal here", "we need more housing", "another rent hike…", "priced out again", "saving for a place feels hopeless", "three roommates and counting", "my landlord won't fix anything", "just build more homes"],
  s_crime:       ["is it safe to walk home?", "another car break-in", "tired of the break-ins", "where are the cops?", "they took my catalytic converter", "feels less safe lately", "lock your doors out here", "we need real public safety"],
  s_homeless:    ["the city has to help folks outside", "so many tents lately", "this isn't working", "we need more shelters", "compassion, not sweeps", "it breaks my heart", "where's the housing-first plan?", "everyone deserves a roof"],
  s_cost:        ["everything's so expensive", "groceries cost a fortune", "two jobs and still broke", "$18 for a sandwich?!", "this city eats your paycheck", "can I even afford to stay?", "wages haven't kept up", "another surprise fee"],
  s_environment: ["gotta bike more", "more bike lanes please", "ditching the car today", "recycle, reuse, repeat", "cleaner air would help", "protect the parks", "climate can't wait", "less plastic, please"],
  s_immigration: ["thinking of family back home", "finally getting my papers", "still new to the city", "sending money home", "learning the ropes here", "proud to be here", "my kids will have it better", "two cultures, one home"],
};
// city-neutral fallback chatter (shown only until the per-resident LLM thought
// arrives, or if that call fails) — nothing here should name a specific city.
const DAILY = ["need more coffee", "is it Friday yet?", "another meeting today", "what's for dinner?", "parking is impossible", "walking the dog", "running late again", "weekend can't come soon", "long day ahead", "running errands", "traffic's bad today", "gotta call mom back", "love this city honestly", "should've worn a jacket", "off to the gym", "grabbing lunch soon", "so much on my plate", "almost the weekend", "could use a vacation", "where'd the day go?", "another bill due", "time for a break", "kids to pick up", "my feet are killing me"];
const POL = {
  prog:  ["the city should do more", "housing is a human right", "tax the rich already", "fund the schools", "we can do better than this"],
  mod:   ["city hall wastes our money", "enough with the spending", "just want it to work", "common sense, please", "fix the basics first"],
  notrust:["politicians never listen", "nothing changes around here", "same old at city hall", "who's actually in charge?"],
  change:["time for something new", "we need real change", "shake things up", "out with the old"],
};
const HOOD = [
  [/Bayview|Hunters/i, ["the city forgets us out here", "Third Street's home", "we deserve investment too"]],
  [/Richmond|Presidio/i, ["dim sum on Clement after this", "foggy and green out here", "the avenues are peaceful"]],
  [/Chinatown|North Beach|Russian/i, ["best dumplings are right here", "espresso in North Beach", "the alleys tell stories"]],
  [/SoMa/i, ["so many empty offices now", "the commute's brutal", "construction everywhere"]],
  [/Mission/i, ["best tacos in the city", "another mural going up", "the Mission's changing fast"]],
  [/Bernal|central/i, ["the view from the hill", "village vibes up here", "quiet little corner"]],
  [/Sunset/i, ["the fog never lifts out here", "the ocean's right there", "quiet in the avenues"]],
  [/Ingleside|Oceanview/i, ["quiet side of town", "City College's right here", "underrated neighborhood"]],
  [/Marina|Western Addition/i, ["perfect day by the bay", "brunch by the water", "jog along the marina"]],
];
const YOUNG = ["rent eats my whole check", "trying to make it here", "first apartment grind", "building a life here"];
const OLD = ["this city's changed so much", "miss how it used to be", "watching it all change", "lived here for decades", "so many new faces now", "the old days were simpler"];

function mulberry32(a) { return function () { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pickFrom = (rng, arr) => arr[(rng() * arr.length) | 0];

// active city slug — the SF-specific neighbourhood flavour only applies to SF;
// every other city's residents get the LLM thought (or the neutral fallback).
let CITY = "sf";

function makeThought(a, id) {
  const rng = mulberry32((id >>> 0) * 2654435761 + 12345);
  const v = a.values || {};
  const age = a.age || 40;
  const hood = a.neighborhood || a.hood || "";
  // weighted mode choice: issues dominate but daily life + flavor keep it varied
  const r = rng();
  if (r < 0.40) {
    // weighted-random issue (not argmax) so the same person isn't always on rent
    const keys = ["s_housing", "s_crime", "s_homeless", "s_cost", "s_environment", "s_immigration"];
    const weights = keys.map((k) => Math.max(0.05, (v[k] ?? 0.4)) ** 2);
    let tot = weights.reduce((s, w) => s + w, 0), x = rng() * tot, pick = keys[0];
    for (let i = 0; i < keys.length; i++) { x -= weights[i]; if (x <= 0) { pick = keys[i]; break; } }
    return pickFrom(rng, ISSUE[pick]);
  }
  if (r < 0.68) return pickFrom(rng, DAILY);
  if (r < 0.82) {
    if (age < 28 && rng() < 0.6) return pickFrom(rng, YOUNG);
    if (age > 64 && rng() < 0.6) return pickFrom(rng, OLD);
  }
  if (r < 0.90) {
    if (CITY === "sf") { for (const [re, arr] of HOOD) if (re.test(hood)) return pickFrom(rng, arr); }
    return pickFrom(rng, DAILY);
  }
  // political mood from the value vector
  const soc = v.social ?? 0, trust = v.trust ?? 0, change = v.change ?? 0;
  if (trust < -0.25 && rng() < 0.5) return pickFrom(rng, POL.notrust);
  if (change > 0.3 && rng() < 0.5) return pickFrom(rng, POL.change);
  return pickFrom(rng, soc < -0.2 ? POL.prog : POL.mod);
}

const REACT_YES = ["I'm a yes on this", "voting yes for sure", "yeah, count me in", "this gets my vote", "yes — about time", "leaning yes", "makes sense to me", "finally, yes"];
const REACT_NO = ["hard no for me", "I'm voting no", "no way", "not convinced", "this is a no", "leaning no", "not buying it", "nope, not this"];
function verdictReaction(verdict, id) {
  const rng = mulberry32((id >>> 0) * 40503 + 7);
  return pickFrom(rng, verdict === "yes" ? REACT_YES : REACT_NO);
}
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const lerp = (a, b, t) => a + (b - a) * t;

export class SFMap {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.agents = [];

    this.imgW = 2144; this.imgH = 1920;           // updated when base loads
    this.base = new Image(); this.baseReady = false; this.landMask = null; this.landBox = null;
    this.base.onload = () => {
      this.imgW = this.base.naturalWidth; this.imgH = this.base.naturalHeight;
      this.baseReady = true; this._fitOverview(true); this._buildLandMask();
    };
    this.base.src = MAP.base;

    this.cam = { x: 1072, y: 960, zoom: 0.4 };
    this.camTarget = { ...this.cam };
    this.zoomedIn = false;
    this.onZoomChange = null;                      // (zoomedIn:boolean) => {}
    this.onSpriteTap = null;                       // (sprite) => {}  tap a character
    this.onEmptyTap = null;                        // () => bool      tap empty space (return true to suppress zoom)

    this.mode = "idle";                            // idle|waiting|reveal|results|clearing
    this.t0 = performance.now();
    this.lastT = this.t0;
    this.revealT0 = 0; this.revealDur = TIMING.revealMs;
    this.clearT0 = 0; this.clearFade = 1; this.revealCount = 0;
    this.onProgress = null; this.onRevealComplete = null;
    this.bubbleIdx = []; this.bubbleT = 0;   // which sprites currently show a thought bubble
    this.branchId = null;                          // current branch (for sparse LLM chatter)
    this.chatterAsked = new Set();                 // resident ids already requested
    this.onNeedChatter = null;                     // (ids:number[]) => void  — app fetches + setThought
    this._raf = null;

    this._loop = this._loop.bind(this);
    this.resize = this.resize.bind(this);
    window.addEventListener("resize", this.resize);
    this._setupPointer();                          // tap-to-zoom · drag-to-pan · pinch-zoom
    this.resize();
  }

  // legacy hook from the old vector map — the pixel base replaces the outline.
  setOutline() {}

  // Point the chatter system at the active city + branch (clears the request log).
  setSim(slug, branchId) {
    CITY = slug || "sf";
    this.branchId = branchId || null;
    this.chatterAsked = new Set();
  }

  // Replace a resident's thought with its LLM-generated one (matched by backend id).
  setThought(id, text) {
    if (!text) return;
    for (const a of this.agents) if (a.seed === id) { a.thought = text; return; }
  }

  // Ask the app to fetch LLM chatter for the on-screen residents we haven't yet
  // requested (sparse + batched; results come back through setThought).
  _requestChatter() {
    if (!this.branchId || !this.onNeedChatter || !this.bubbleIdx.length) return;
    const ids = [];
    for (const i of this.bubbleIdx) {
      const a = this.agents[i];
      if (a && a.seed != null && !this.chatterAsked.has(a.seed)) {
        this.chatterAsked.add(a.seed);
        ids.push(a.seed);
      }
    }
    if (ids.length) this.onNeedChatter(ids);
  }

  // Swap the city: load a new base tile image (MAP.base/MAP.bbox are already
  // updated by the caller) and rebuild the land mask + overview around it. Agents
  // are cleared so they don't linger on the old map until the caller re-seeds them.
  setBase(src) {
    this.agents = [];
    this.clearVerdicts();
    this.bubbleIdx = [];
    this.baseReady = false;
    this.landMask = null;
    this.landBox = null;
    const img = new Image();
    img.onload = () => {
      this.base = img;
      this.imgW = img.naturalWidth; this.imgH = img.naturalHeight;
      this.baseReady = true;
      this._fitOverview(true);
      this._buildLandMask();
    };
    img.onerror = () => { console.warn("city tiles failed to load:", src); };
    img.src = src;
  }

  // shims used by app.js: verdict field sizing + offline fallback scatter.
  get proj() {
    return {
      planarSize: { w: this.imgW, h: this.imgH },
      bbox: { minLon: MAP.bbox.west, maxLon: MAP.bbox.east, minLat: MAP.bbox.south, maxLat: MAP.bbox.north },
    };
  }
  get inside() { return { inside: () => true, clamp: (lon, lat) => [lon, lat] }; }

  lonlatToWorld(lon, lat) {
    const b = MAP.bbox;
    return {
      x: ((lon - b.west) / (b.east - b.west)) * this.imgW,
      y: ((b.north - lat) / (b.north - b.south)) * this.imgH,
    };
  }

  // raw: [{ lonlat:[lon,lat], ... }]
  setAgents(raw) {
    this.agents = raw
      .filter((a) => Array.isArray(a.lonlat))
      .map((a, i) => {
        const w0 = this.lonlatToWorld(a.lonlat[0], a.lonlat[1]);
        const w = this._snapToLand(w0.x, w0.y);   // keep every resident on land
        const ang = Math.random() * Math.PI * 2;
        return {
          wx: w.x, wy: w.y,
          hx: w.x, hy: w.y,                 // verdict-field home (world px)
          char: i % N_HUES,
          dir: 0, frame: 1, frameClock: Math.random() * 1000,
          ang, speed: 5 + Math.random() * 9, // world px/sec
          turnClock: Math.random() * 2.5,
          verdict: null, activateAt: 0,
          seed: a.id ?? i,
          thought: makeThought(a, a.id ?? i),   // diverse persona thought (backend value vector + demographics)
          rationale: null,                       // set from a poll's sample_rationales
          // seeded persona, surfaced when you tap a character
          name: a.name, age: a.age, race: a.race_eth, educ: a.educ,
          hood: a.neighborhood, values: a.values, action: a.action,
          // audience-filter attributes (for client-side dimming)
          sex: a.sex, tenure: a.tenure, occupation: a.occupation,
          interest_keys: a.interest_keys, interests: a.interests,
          dim: false,
        };
      });
    if (this._audMatch) this.setAudienceDim(this._audMatch);
  }

  /// Dim residents outside the active audience. `match` is (agent) => bool, or
  /// null to clear. Computed ONCE here, not per frame.
  setAudienceDim(match) {
    this._audMatch = match || null;
    for (const a of this.agents) a.dim = match ? !match(a) : false;
  }

  // Build a land/water mask from the base image so sprites never wander into the
  // bay/ocean. Water in sf_tiles.png is deep blue rgb(33,92,129) (+ wave variants);
  // everything else (grass, roads, buildings, sand) is land. Same-origin image, so
  // getImageData is allowed.
  _buildLandMask() {
    try {
      const oc = document.createElement("canvas");
      oc.width = this.imgW; oc.height = this.imgH;
      const octx = oc.getContext("2d", { willReadFrequently: true });
      octx.imageSmoothingEnabled = false;
      octx.drawImage(this.base, 0, 0);
      const data = octx.getImageData(0, 0, this.imgW, this.imgH).data;
      const mask = new Uint8Array(this.imgW * this.imgH);
      let minX = this.imgW, minY = this.imgH, maxX = 0, maxY = 0, x = 0, y = 0;
      for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const water = b > 100 && b - r > 28 && b - g > 12;   // blue-dominant
        mask[i] = water ? 0 : 1;                              // 1 = land
        if (!water) { if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y; }
        if (++x === this.imgW) { x = 0; y++; }
      }
      this.landMask = mask;
      // landmass bounding box → fit the overview to the CITY, not the water margins
      this.landBox = maxX > minX ? { minX, minY, maxX, maxY } : null;
    } catch (e) {
      console.warn("land mask unavailable:", e);
      this.landMask = null; this.landBox = null;
    }
    if (!this.zoomedIn) this._fitOverview(true);   // re-fit now that we know the land box
    // snap any already-placed agents onto land
    for (const a of this.agents) {
      const s = this._snapToLand(a.wx, a.wy);
      a.wx = s.x; a.wy = s.y; a.hx = s.x; a.hy = s.y;
    }
  }

  _isLand(wx, wy) {
    if (!this.landMask) return true;
    const x = wx | 0, y = wy | 0;
    if (x < 0 || y < 0 || x >= this.imgW || y >= this.imgH) return false;
    return this.landMask[y * this.imgW + x] === 1;
  }

  // nearest land pixel via an outward spiral (most agents are already on land).
  // The projection the backend places with and this frontend's land mask disagree
  // slightly near coastlines, so a whole strip of residents can need snapping —
  // scattering the landing point over nearby land keeps them from piling into a
  // single overexposed shoreline pixel.
  _snapToLand(wx, wy) {
    if (this._isLand(wx, wy)) return { x: wx, y: wy };
    const phase = Math.random() * Math.PI * 2;   // per-agent angular phase: no shared spokes
    for (let r = 2; r <= 260; r += 2) {
      for (let a = 0; a < 16; a++) {
        const ang = phase + (a / 16) * Math.PI * 2;
        const nx = wx + Math.cos(ang) * r, ny = wy + Math.sin(ang) * r;
        if (this._isLand(nx, ny)) return this._scatterInland(nx, ny);
      }
    }
    return { x: this.imgW / 2, y: this.imgH / 2 };
  }

  // spread a snapped landing point over nearby land (biased away from the shore)
  _scatterInland(x, y) {
    for (let t = 0; t < 24; t++) {
      const r = 8 + Math.random() * 85;
      const ang = Math.random() * Math.PI * 2;
      const nx = x + Math.cos(ang) * r, ny = y + Math.sin(ang) * r;
      // require a little land margin so scattered agents sit inland, not on the edge
      if (this._isLand(nx, ny) && this._isLand(nx + 4, ny) && this._isLand(nx - 4, ny) && this._isLand(nx, ny + 4) && this._isLand(nx, ny - 4)) {
        return { x: nx, y: ny };
      }
    }
    return { x, y };
  }

  // ── camera ───────────────────────────────────────────────────────────────
  // Overview fits the CITY (land bounding box) to the screen, not the full image —
  // so on a tall phone the city fills the viewport instead of shrinking into a band.
  _fitZoom() {
    const pad = 10;
    if (this.landBox) {
      const lw = this.landBox.maxX - this.landBox.minX, lh = this.landBox.maxY - this.landBox.minY;
      return Math.min((this.cssW - pad * 2) / lw, (this.cssH - pad * 2) / lh);
    }
    return Math.min(this.cssW / this.imgW, this.cssH / this.imgH);
  }
  _fitCenter() {
    if (this.landBox) return { x: (this.landBox.minX + this.landBox.maxX) / 2, y: (this.landBox.minY + this.landBox.maxY) / 2 };
    return { x: this.imgW / 2, y: this.imgH / 2 };
  }
  // overview zoom = fit-to-screen, but never so far out that sprites become squares
  _overviewZoom() { return Math.max(this._fitZoom(), OVERVIEW_SPRITE_PX / SPRITE_WORLD); }
  _minZoom() { return this._overviewZoom(); }

  _fitOverview(snap) {
    const z = this._overviewZoom();
    const c = this._fitCenter();
    this.camTarget = { x: c.x, y: c.y, zoom: z };
    this.zoomedIn = false;
    if (snap) this.cam = { ...this.camTarget };
    this.onZoomChange && this.onZoomChange(false);
  }

  zoomTo(wx, wy) {
    // detail zoom is clamped to an absolute range so "zoomed in" looks the same
    // (crisp, walkable) on a phone and a desktop, regardless of the overview scale.
    const z = Math.min(3.0, Math.max(2.0, this._fitZoom() * MAP.detailZoomMul));
    this.camTarget = this._clamped({ x: wx, y: wy, zoom: z });
    this.zoomedIn = true;
    this.onZoomChange && this.onZoomChange(true);
  }

  returnToOverview() { this._fitOverview(false); }

  // keep the camera centre such that the viewport stays over the image
  _clamped(c) {
    const halfW = (this.cssW / 2) / c.zoom;
    const halfH = (this.cssH / 2) / c.zoom;
    let x = c.x, y = c.y;
    if (this.imgW * c.zoom > this.cssW) x = Math.max(halfW, Math.min(this.imgW - halfW, x));
    else x = this.imgW / 2;
    if (this.imgH * c.zoom > this.cssH) y = Math.max(halfH, Math.min(this.imgH - halfH, y));
    else y = this.imgH / 2;
    return { x, y, zoom: c.zoom };
  }

  screenToWorld(sx, sy) {
    return { x: this.cam.x + (sx - this.cssW / 2) / this.cam.zoom, y: this.cam.y + (sy - this.cssH / 2) / this.cam.zoom };
  }
  worldToScreen(wx, wy) {
    return { x: (wx - this.cam.x) * this.cam.zoom + this.cssW / 2, y: (wy - this.cam.y) * this.cam.zoom + this.cssH / 2 };
  }

  // Unified pointer input (mouse + touch): tap → zoom to that spot; drag → pan
  // (when zoomed in); two-finger pinch → zoom around the midpoint. Works on phones.
  _setupPointer() {
    const c = this.canvas;
    c.style.touchAction = "none";   // we handle gestures ourselves
    const pts = new Map();
    let moved = 0, lastX = 0, lastY = 0, startDist = 0, startZoom = 0;
    const rect = () => c.getBoundingClientRect();
    const panBy = (dxScreen, dyScreen) => {
      this.camTarget.x -= dxScreen / this.cam.zoom;
      this.camTarget.y -= dyScreen / this.cam.zoom;
      this.camTarget = this._clamped(this.camTarget);
      this.cam.x = this.camTarget.x; this.cam.y = this.camTarget.y; // immediate while dragging
    };
    c.addEventListener("pointerdown", (e) => {
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      try { c.setPointerCapture(e.pointerId); } catch {}
      if (pts.size === 1) { moved = 0; lastX = e.clientX; lastY = e.clientY; }
      else if (pts.size === 2) { const [a, b] = [...pts.values()]; startDist = Math.hypot(a.x - b.x, a.y - b.y); startZoom = this.cam.zoom; }
    });
    c.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (startDist > 0) {
          const r = rect();
          const mx = (a.x + b.x) / 2 - r.left, my = (a.y + b.y) / 2 - r.top;
          const wb = this.screenToWorld(mx, my);
          const z = Math.min(4.0, Math.max(this._minZoom(), startZoom * (dist / startDist)));
          this.cam.zoom = z; this.camTarget.zoom = z;
          const wa = this.screenToWorld(mx, my);
          this.camTarget.x += wb.x - wa.x; this.camTarget.y += wb.y - wa.y;
          this.camTarget = this._clamped(this.camTarget);
          this.cam.x = this.camTarget.x; this.cam.y = this.camTarget.y;
          const zi = z > this._minZoom() * 1.4;
          if (zi !== this.zoomedIn) { this.zoomedIn = zi; this.onZoomChange && this.onZoomChange(zi); }
        }
        moved += 30;
        return;
      }
      const dx = e.clientX - lastX, dy = e.clientY - lastY;
      lastX = e.clientX; lastY = e.clientY;
      moved += Math.abs(dx) + Math.abs(dy);
      if (this.zoomedIn) panBy(dx, dy);
    });
    const end = (e) => {
      if (!pts.has(e.pointerId)) return;
      const wasSingle = pts.size === 1;
      pts.delete(e.pointerId);
      try { c.releasePointerCapture(e.pointerId); } catch {}
      if (pts.size < 2) startDist = 0;
      if (wasSingle && moved < 8) {            // a tap (not a drag)
        const r = rect();
        const tx = e.clientX - r.left, ty = e.clientY - r.top;
        if (this.zoomedIn) {
          const hit = this._hitSprite(tx, ty);
          if (hit) { this.onSpriteTap && this.onSpriteTap(hit); return; }   // tapped a character → inspect
          if (this.onEmptyTap && this.onEmptyTap()) return;                  // app closed an open card
        }
        const w = this.screenToWorld(tx, ty);
        this.zoomTo(w.x, w.y);                  // empty space (or overview) → zoom in
      }
    };
    c.addEventListener("pointerup", end);
    c.addEventListener("pointercancel", end);

    // Trackpad pinch (a wheel event with ctrlKey) + mouse wheel / two-finger
    // scroll → zoom around the cursor, mirroring the touch-pinch behavior.
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      const r = rect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      const wb = this.screenToWorld(mx, my);                    // world point under cursor (before)
      const k = e.ctrlKey ? 0.012 : 0.0022;                     // pinch is finer than a wheel notch
      const z = Math.min(4.0, Math.max(this._minZoom(), this.camTarget.zoom * Math.exp(-e.deltaY * k)));
      this.cam.zoom = z; this.camTarget.zoom = z;
      const wa = this.screenToWorld(mx, my);                    // same point under cursor (after)
      this.camTarget.x += wb.x - wa.x; this.camTarget.y += wb.y - wa.y;   // keep it pinned under the cursor
      this.camTarget = this._clamped(this.camTarget);
      this.cam.x = this.camTarget.x; this.cam.y = this.camTarget.y;
      const zi = z > this._minZoom() * 1.4;
      if (zi !== this.zoomedIn) { this.zoomedIn = zi; this.onZoomChange && this.onZoomChange(zi); }
    }, { passive: false });
  }

  // nearest character under a screen point (only when sprites are big enough to tap)
  _hitSprite(sx, sy) {
    const drawPx = Math.max(3, SPRITE_WORLD * this.cam.zoom);
    if (drawPx < 14) return null;
    const rx = drawPx * 0.55, ry = drawPx * 0.9;
    let best = null, bestD = Infinity;
    for (const a of this.agents) {
      const s = this.worldToScreen(a.wx, a.wy);     // feet
      const cx = s.x, cy = s.y - drawPx * 0.5;       // body centre
      if (Math.abs(sx - cx) > rx || Math.abs(sy - cy) > ry) continue;
      const d = (sx - cx) * (sx - cx) + (sy - cy) * (sy - cy);
      if (d < bestD) { bestD = d; best = a; }
    }
    return best;
  }

  // draw a resident's orb portrait into a small canvas (for the inspector card).
  // `initial` (optional) letters the orb with the resident's first initial.
  drawCharTo(canvas, char, initial) {
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const w = canvas.width, h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = COLORS.water;
    ctx.fillRect(0, 0, w, h);
    const orb = ORBS[(char | 0) % N_HUES];
    ctx.drawImage(orb, w * 0.08, h * 0.08, w * 0.84, h * 0.84);
    if (initial) {
      ctx.font = `700 ${Math.round(h * 0.42)}px "Space Grotesk", system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "rgba(7, 13, 24, 0.85)";
      ctx.fillText(String(initial).toUpperCase(), w / 2, h / 2 + 1);
    }
  }

  resize() {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.round(w * this.dpr);
    this.canvas.height = Math.round(h * this.dpr);
    this.cssW = w; this.cssH = h;
    if (!this.zoomedIn) this._fitOverview(true);
    else this.camTarget = this._clamped(this.camTarget);
  }

  // ── state transitions (same surface app.js drives) ─────────────────────────
  setWaiting() { this.mode = "waiting"; }

  startReveal(verdicts, durationMs = TIMING.revealMs) {
    this.revealDur = durationMs;
    const now = performance.now();
    this.revealT0 = now; this.clearFade = 1;
    const spread = durationMs * 0.82;
    this.agents.forEach((a, i) => { a.verdict = verdicts[i]; a.activateAt = now + Math.random() * spread; });
    this.revealCount = 0; this.mode = "reveal";
  }

  clearVerdicts() {
    for (const a of this.agents) a.rationale = null;
    if (this.mode === "idle") return;
    this.clearT0 = performance.now(); this.mode = "clearing";
  }

  // distribute a poll's real sample_rationales across agents as thought bubbles
  setRationales(rationales) {
    const arr = (rationales || []).filter(Boolean);
    if (!arr.length) return;
    for (let i = 0; i < this.agents.length; i++) this.agents[i].rationale = arr[i % arr.length];
  }

  start() { if (!this._raf) { this.lastT = performance.now(); this._raf = requestAnimationFrame(this._loop); } }
  stop() { if (this._raf) { cancelAnimationFrame(this._raf); this._raf = null; } }

  // ── render loop ───────────────────────────────────────────────────────────
  _loop(now) { this._raf = requestAnimationFrame(this._loop); this._draw(now); }

  _draw(now) {
    const ctx = this.ctx;
    const dt = Math.min(0.05, (now - this.lastT) / 1000);
    this.lastT = now;

    // animate camera toward target (snappy critically-damped-ish lerp)
    const k = 1 - Math.pow(0.0001, dt); // ~time-constant independent of fps
    this.cam.x = lerp(this.cam.x, this.camTarget.x, k);
    this.cam.y = lerp(this.cam.y, this.camTarget.y, k);
    this.cam.zoom = lerp(this.cam.zoom, this.camTarget.zoom, k);

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = COLORS.water;
    ctx.fillRect(0, 0, this.cssW, this.cssH);

    // base map: blit only the visible source sub-rect, scaled (crisp pixels)
    if (this.baseReady) {
      const z = this.cam.zoom;
      let l = this.cam.x - (this.cssW / 2) / z, t = this.cam.y - (this.cssH / 2) / z;
      let r = this.cam.x + (this.cssW / 2) / z, b = this.cam.y + (this.cssH / 2) / z;
      l = Math.max(0, l); t = Math.max(0, t); r = Math.min(this.imgW, r); b = Math.min(this.imgH, b);
      if (r > l && b > t) {
        const d = this.worldToScreen(l, t);
        ctx.imageSmoothingEnabled = false;
        // night tint: the day-lit pixel render becomes the dark city under the orbs
        ctx.filter = MAP.nightFilter || "none";
        ctx.drawImage(this.base, l, t, r - l, b - t, d.x, d.y, (r - l) * z, (b - t) * z);
        ctx.filter = "none";
      }
    }

    // clearing fade factor
    if (this.mode === "clearing") {
      const f = clamp01((now - this.clearT0) / TIMING.fadeBackMs);
      this.clearFade = 1 - f;
      if (f >= 1) { for (const a of this.agents) a.verdict = null; this.clearFade = 1; this.mode = "idle"; this.revealCount = 0; }
    }

    this._drawSprites(now, dt);
    this._updateBubbles(now);
    this._drawBubbles();

    // reveal progress + completion (unchanged contract for app.js)
    if (this.mode === "reveal") {
      let revealed = 0;
      for (const a of this.agents) if (a.verdict && now >= a.activateAt) revealed++;
      if (revealed !== this.revealCount) { this.revealCount = revealed; this.onProgress && this.onProgress(revealed, this.agents.length); }
      if (now > this.revealT0 + this.revealDur + POP_MS) {
        this.revealCount = this.agents.length;
        this.onProgress && this.onProgress(this.agents.length, this.agents.length);
        this.mode = "results";
        this.onRevealComplete && this.onRevealComplete();
      }
    }
  }

  _drawSprites(now, dt) {
    const ctx = this.ctx;
    const z = this.cam.zoom;
    const drawPx = Math.max(3, SPRITE_WORLD * z);          // on-screen orb size
    const showVerdict = this.mode === "reveal" || this.mode === "results" || this.mode === "clearing";
    const breathing = this.mode === "waiting";
    const margin = drawPx * 2;
    // Additive light ("lighter") makes overlapping residents bloom — gorgeous when
    // zoomed in, but at overview density 10k overlapping halos saturate to white.
    // So: dots below 9px, plain soft orbs to 14px, additive bloom in real detail.
    const detail = drawPx >= 9;
    const additive = drawPx >= 14;
    if (additive) ctx.globalCompositeOperation = "lighter";

    for (const a of this.agents) {
      // wander: occasionally pick a new heading; integrate but never step into water
      a.turnClock -= dt;
      if (a.turnClock <= 0) { a.ang += (Math.random() - 0.5) * 1.6; a.turnClock = 1.2 + Math.random() * 2.4; }
      const vx = Math.cos(a.ang) * a.speed, vy = Math.sin(a.ang) * a.speed;
      const nx = a.wx + vx * dt, ny = a.wy + vy * dt;
      if (this._isLand(nx, ny)) { a.wx = nx; a.wy = ny; }
      else { a.ang += Math.PI * 0.65 + (Math.random() - 0.5) * 0.8; a.turnClock = 0.25; } // turn off the shoreline
      a.frameClock += dt * 1000;

      const s = this.worldToScreen(a.wx, a.wy);
      if (s.x < -margin || s.x > this.cssW + margin || s.y < -margin || s.y > this.cssH + margin) continue;

      // verdict bloom scale
      let vScale = 0;
      if (showVerdict && a.verdict) {
        const local = now - a.activateAt;
        if (local >= 0) vScale = easeOutBack(clamp01(local / POP_MS)) * this.clearFade;
      }
      const verdictOn = vScale > 0.01;
      const stamp = verdictOn ? (a.verdict === "yes" ? ORB_YES : ORB_NO) : ORBS[a.char % N_HUES];

      // idle bob + per-resident phase so the crowd shimmers instead of marching
      const bob = Math.sin((a.frameClock / 1000) * BOB_HZ * Math.PI * 2 + a.wx * 0.13);
      const footX = s.x, footY = s.y + bob * drawPx * 0.06;

      // residents outside the active audience fade back but stay visible
      const dimMul = a.dim ? 0.18 : 1;
      if (!detail) {
        // dot LOD: a bright pixel per resident (keeps 10k at 60fps)
        const sz = Math.max(2, Math.round(drawPx * 0.6));
        ctx.globalAlpha = (breathing ? 0.5 + 0.4 * Math.sin(now / 240 + a.wx) : 0.95) * dimMul;
        ctx.fillStyle = verdictOn ? (a.verdict === "yes" ? COLORS.yes : COLORS.no) : DOT_COLORS[a.char % N_HUES];
        ctx.fillRect(Math.round(footX - sz / 2), Math.round(footY - sz), sz, sz);
        ctx.globalAlpha = 1;
      } else {
        // detail: pre-rendered glow orb (bloom pop on verdict activation).
        // 0.85× keeps the halo from doubling the visual footprint in dense blocks.
        const w = drawPx * 0.85 * (1 + (verdictOn ? 0.55 * vScale : 0.08 * bob));
        const base = additive ? 0.68 : 0.72;   // soft alphas: crowds glow, not burn
        ctx.globalAlpha = (breathing ? 0.55 + 0.35 * Math.sin(now / 240 + a.wx) : (verdictOn ? Math.max(0.55, vScale) : base)) * dimMul;
        ctx.drawImage(stamp, footX - w / 2, footY - w, w, w);
        ctx.globalAlpha = 1;
      }
    }
    if (additive) ctx.globalCompositeOperation = "source-over";
  }

  // Pick a rotating, spread-apart set of on-screen sprites to show thought bubbles
  // (only when zoomed in, so the overview stays clean and fast).
  _updateBubbles(now) {
    if (!this.zoomedIn) { this.bubbleIdx = []; return; }
    if (now < this.bubbleT && this.bubbleIdx.length) return;
    this.bubbleT = now + BUBBLE.cycleMs;
    const cand = [];
    for (let i = 0; i < this.agents.length; i++) {
      const a = this.agents[i];
      const s = this.worldToScreen(a.wx, a.wy);
      if (s.x < 60 || s.x > this.cssW - 60 || s.y < 140 || s.y > this.cssH - 80) continue;
      cand.push({ i, x: s.x, y: s.y });
    }
    // shuffle so the selection rotates each cycle, then greedily pick spread-apart ones
    for (let k = cand.length - 1; k > 0; k--) { const j = (Math.random() * (k + 1)) | 0; [cand[k], cand[j]] = [cand[j], cand[k]]; }
    const picked = [];
    for (const c of cand) {
      if (picked.length >= BUBBLE.maxAtOnce) break;
      if (picked.every((p) => Math.hypot(p.x - c.x, p.y - c.y) > BUBBLE.sep)) picked.push(c);
    }
    this.bubbleIdx = picked.map((p) => p.i);
    this._requestChatter();   // sparse LLM chatter for the residents now on screen
  }

  _drawBubbles() {
    if (!this.bubbleIdx.length) return;
    const ctx = this.ctx;
    const showVerdict = this.mode === "reveal" || this.mode === "results";
    const drawPx = Math.max(3, SPRITE_WORLD * this.cam.zoom);
    for (const i of this.bubbleIdx) {
      const a = this.agents[i];
      if (!a) continue;
      let text;
      if (showVerdict && a.verdict) {
        // ~40% surface a real backend rationale; the rest show a varied stance line
        const useReal = a.rationale && ((a.seed >>> 0) % 5) < 2;
        text = useReal ? a.rationale : verdictReaction(a.verdict, a.seed);
      } else {
        text = a.thought;
      }
      if (!text) continue;
      const s = this.worldToScreen(a.wx, a.wy);
      this._drawBubble(ctx, s.x, s.y - drawPx - 5, text);
    }
  }

  // a small Pokémon-style speech box (white fill, black border, downward tail)
  _drawBubble(ctx, cx, tipY, text) {
    ctx.font = BUBBLE.font;
    const pad = 6, lh = 14, tail = 7, radius = 5;
    // word-wrap to BUBBLE.maxW, max 3 lines
    const words = String(text).split(/\s+/);
    const lines = []; let line = "";
    for (const w of words) {
      const t = line ? line + " " + w : w;
      if (ctx.measureText(t).width > BUBBLE.maxW && line) { lines.push(line); line = w; }
      else line = t;
      if (lines.length >= 3) break;
    }
    if (line && lines.length < 3) lines.push(line);
    if (!lines.length) return;
    let bw = 0; for (const l of lines) bw = Math.max(bw, ctx.measureText(l).width);
    bw = Math.ceil(bw) + pad * 2;
    const bh = lines.length * lh + pad * 2;
    let bx = Math.round(cx - bw / 2);
    bx = Math.max(6, Math.min(this.cssW - bw - 6, bx));
    const by = Math.round(tipY - tail - bh);

    ctx.save();
    ctx.lineJoin = "round";
    // box
    ctx.beginPath();
    roundRect(ctx, bx, by, bw, bh, radius);
    ctx.fillStyle = COLORS.bubbleFill; ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = COLORS.bubbleEdge; ctx.stroke();
    // tail (anchored toward the sprite, clamped within the box width)
    const tcx = Math.max(bx + 10, Math.min(bx + bw - 10, Math.round(cx)));
    ctx.beginPath();
    ctx.moveTo(tcx - 6, by + bh - 1);
    ctx.lineTo(tcx + 6, by + bh - 1);
    ctx.lineTo(tcx, by + bh + tail);
    ctx.closePath();
    ctx.fillStyle = COLORS.bubbleFill; ctx.fill();
    ctx.beginPath();            // re-stroke only the two slanted edges so the box base stays open
    ctx.moveTo(tcx - 6, by + bh - 1); ctx.lineTo(tcx, by + bh + tail); ctx.lineTo(tcx + 6, by + bh - 1);
    ctx.lineWidth = 1.5; ctx.strokeStyle = COLORS.bubbleEdge; ctx.stroke();
    // text
    ctx.fillStyle = COLORS.bubbleText; ctx.textBaseline = "top";
    for (let k = 0; k < lines.length; k++) {
      const tw = ctx.measureText(lines[k]).width;
      ctx.fillText(lines[k], Math.round(bx + (bw - tw) / 2), by + pad + k * lh);
    }
    ctx.restore();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

