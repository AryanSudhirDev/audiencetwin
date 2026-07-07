// ─────────────────────────────────────────────────────────────────────────
// AudienceTwin · pixel-map frontend · configuration
// ─────────────────────────────────────────────────────────────────────────

// Backend (see ../INTEGRATION.md). CORS is wide-open, so browser fetch works.
// When the frontend itself is served from localhost, use the local backend —
// the deployed simfrancisco API predates the AudienceTwin endpoints.
export const BASE = ["localhost", "127.0.0.1"].includes(location.hostname)
  ? "http://localhost:8080"
  : "https://sf-digital-twin-tp.fly.dev";

// Synthetic population to spin up on load. 5,000 agents → a denser, more diverse
// crowd; poll latency stays bounded because agents are clustered into ≤160 archetypes
// before the LLM is called, so the call count (not N) sets the wait.
export const SIM = {
  n: 10000,
  seed: 42,
  start_datetime: "2026-06-13T08:00:00Z",
  tick_seconds: 30,
};

// Per-prediction branch + poll defaults. Model is Claude Sonnet 4.6 (current-events
// capable); as_of_date is "today" so it reasons about live markets.
export const PREDICT = {
  branch_ticks: 2,
  as_of_date: "2026-06-13",
  model: "claude-sonnet-4-6",
};

// Animation timing (ms).
export const TIMING = {
  revealMs: 3000,         // green/red verdicts accumulate over the crowd
  driftMs: 9000,
  fadeBackMs: 420,
};

// Pixel-art map base (whole-city render from the golden-future-map track).
// Residents are procedural glow orbs — no sprite sheet, no licensed art.
export const MAP = {
  base: "assets/sf_tiles.png",        // 2144×1920 whole-city LOD-4 tile render
  // WGS-84 bbox the base image spans (from tiles.db manifest).
  bbox: { west: -122.5247, east: -122.3366, south: 37.6983, north: 37.8312 },
  detailZoomMul: 6.5,                 // click-to-zoom factor over the fit-to-screen zoom
  // "market pulse" night look: the day-lit tile render is re-tinted at draw time.
  nightFilter: "brightness(0.42) saturate(0.55) hue-rotate(15deg) contrast(1.08)",
};

// Neon market-pulse palette: dark city, residents as living light.
export const COLORS = {
  water:   "#070D18",   // letterbox / deep-night water behind the tinted map
  ink:     "#EAF2FF",   // primary text on dark glass
  inkSoft: "#8FA0BC",   // secondary text
  accent:  "#5DE1FF",   // electric cyan chrome accent
  yes:     "#3DFFA2",   // resonates — neon mint
  no:      "#FF5C7A",   // repelled — neon coral
  bubbleFill:   "rgba(10, 18, 32, 0.88)",
  bubbleEdge:   "rgba(93, 225, 255, 0.55)",
  bubbleText:   "#EAF2FF",
  // 10 neon hues (degrees) for the resident orbs — varied crowd, one art system
  orbHues: [186, 205, 262, 288, 322, 348, 24, 48, 142, 165],
};
