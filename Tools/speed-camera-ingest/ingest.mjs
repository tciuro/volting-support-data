#!/usr/bin/env node
//
// ingest.mjs — builds the published speed-camera dataset.
//
// Runs in CI on a schedule. It pulls fixed speed cameras from the open sources,
// normalizes them to a compact JSON shape, validates the result (failsafe
// gate), and writes:
//   - speed-cameras.json   the dataset
//   - manifest.json        {version, url, sha256, count} for integrity checking
//
// On any validation failure it exits non-zero WITHOUT writing outputs, so the
// workflow aborts and the previously published release stays live.
//
// Dependency-free: Node 20+ (global fetch, crypto). Sources:
//   - OpenStreetMap via Overpass  (highway=speed_camera)            [ODbL]
//   - Spain DGT "Radares fijos"   (DATEX2 XML, best-effort)         [CC-BY]
//   - France data.gouv.fr         (radars CSV, best-effort)         [open]
//
// Env / args:
//   VERSION       dataset version string (e.g. the run's date or git sha)
//   ASSET_URL     public URL the manifest should point at (release asset)
//   PREV_COUNT    last published camera count, for the ±15% delta gate (optional)
//   OUT_DIR       output directory (default: ./out)
//   MIN_COUNT     minimum acceptable count (default: 1000)
//

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const VERSION = process.env.VERSION || new Date().toISOString();
const ASSET_URL = process.env.ASSET_URL || "";
const OUT_DIR = process.env.OUT_DIR || "out";
const MIN_COUNT = Number(process.env.MIN_COUNT || 1000);
const PREV_COUNT = process.env.PREV_COUNT ? Number(process.env.PREV_COUNT) : null;
const MAX_DELTA = 0.15; // ±15% vs the last published count

// Bounding boxes to sweep for OSM cameras (south, west, north, east). Kept to
// Europe + North America for v1; widen as coverage expands.
const OSM_REGIONS = [
  { name: "Europe", bbox: [34.5, -11.0, 71.5, 40.0] },
  { name: "North America", bbox: [14.0, -169.0, 72.0, -52.0] },
];

const OVERPASS_ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
];

// Overpass rejects requests with a missing/blocked User-Agent (returns 406), so
// always identify ourselves (pointing at this public data repo).
const USER_AGENT = "volting-support-data ingest/1.0 (+https://github.com/tciuro/volting-support-data)";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fetch with a timeout, returning the Response (throws on non-2xx). */
async function fetchWithTimeout(url, opts = {}, ms = 180_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, {
      ...opts,
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, ...(opts.headers || {}) },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/** Parse an OSM `maxspeed` tag (e.g. "50", "30 mph") into km/h, or null. */
function parseMaxSpeed(raw) {
  if (!raw) return null;
  const m = String(raw).match(/(\d+)\s*(mph)?/i);
  if (!m) return null;
  const value = Number(m[1]);
  return m[2] ? Math.round(value * 1.60934) : value;
}

/** Query one Overpass region, trying endpoints in order. */
async function fetchOSMRegion(region) {
  const [s, w, n, e] = region.bbox;
  const query = `[out:json][timeout:300];node["highway"="speed_camera"](${s},${w},${n},${e});out body;`;
  let lastErr;
  // Try each endpoint a few times with backoff — public Overpass instances
  // rate-limit (429) and occasionally 5xx under load.
  for (const endpoint of OVERPASS_ENDPOINTS) {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetchWithTimeout(
          endpoint,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Accept: "application/json",
            },
            body: "data=" + encodeURIComponent(query),
          },
          300_000
        );
        const json = await res.json();
        return json.elements || [];
      } catch (err) {
        lastErr = err;
        console.warn(`Overpass ${endpoint} attempt ${attempt} failed for ${region.name}: ${err.message}`);
        if (attempt < 3) await sleep(attempt * 10_000); // 10s, 20s backoff
      }
    }
  }
  throw new Error(`All Overpass endpoints failed for ${region.name}: ${lastErr?.message}`);
}

async function fetchOSM() {
  const byId = new Map();
  for (const region of OSM_REGIONS) {
    const elements = await fetchOSMRegion(region);
    for (const el of elements) {
      if (el.type !== "node" || el.lat == null || el.lon == null) continue;
      const id = `OSM-node-${el.id}`;
      if (byId.has(id)) continue;
      const tags = el.tags || {};
      const direction = Number.parseFloat(tags.direction);
      byId.set(id, {
        id,
        latitude: el.lat,
        longitude: el.lon,
        kind: "fixed",
        maxSpeedKPH: parseMaxSpeed(tags.maxspeed),
        directionDegrees: Number.isFinite(direction) ? direction : null,
        source: "OSM",
      });
    }
    console.log(`OSM ${region.name}: ${elements.length} elements`);
  }
  return [...byId.values()];
}

/** Map a French radar `type` to our camera kind. */
function frenchKind(type) {
  const t = (type || "").toLowerCase();
  if (t.includes("feu rouge")) return "redLight";
  if (t.includes("moyenne") || t.includes("itin")) return "sectionControl";
  return "fixed";
}

/** France data.gouv.fr radars (CSV) — carries the posted limit + type, so we
 *  pull `maxSpeedKPH` and `kind`. Best-effort; returns [] on failure. */
async function fetchFranceRadars() {
  const url =
    "https://www.data.gouv.fr/fr/datasets/r/8a22b5a8-4b65-41be-891a-7c0aead4ba51"; // radars CSV
  try {
    const res = await fetchWithTimeout(url, {}, 120_000);
    const text = await res.text();
    const [header, ...rows] = text.split(/\r?\n/).filter(Boolean);
    const cols = header.split(",").map((c) => c.trim().toLowerCase());
    const latIdx = cols.indexOf("latitude");
    const lonIdx = cols.indexOf("longitude");
    const idIdx = cols.indexOf("id");
    const typeIdx = cols.indexOf("type");
    const speedIdx = cols.indexOf("vitesse_vehicules_legers_kmh");
    if (latIdx < 0 || lonIdx < 0) throw new Error("lat/lon columns not found");
    const cameras = [];
    rows.forEach((row, i) => {
      const f = row.split(",");
      const lat = Number.parseFloat(f[latIdx]);
      const lon = Number.parseFloat(f[lonIdx]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      // The CSV has some unquoted commas in text fields that shift later columns;
      // lat/lon sit before those, but only trust type/speed when the row's column
      // count matches the header. Red-light cameras legitimately have no speed.
      const aligned = f.length === cols.length;
      const speed = aligned ? Number.parseInt(f[speedIdx], 10) : NaN;
      const maxSpeedKPH = Number.isFinite(speed) && speed >= 10 && speed <= 200 ? speed : null;
      cameras.push({
        id: aligned && f[idIdx] ? `FR-${f[idIdx]}` : `FR-row-${i}`,
        latitude: lat,
        longitude: lon,
        kind: aligned ? frenchKind(f[typeIdx]) : "fixed",
        maxSpeedKPH,
        directionDegrees: null,
        source: "FR",
      });
    });
    console.log(`France data.gouv.fr: ${cameras.length} cameras`);
    return cameras;
  } catch (err) {
    console.warn(`France source failed (continuing): ${err.message}`);
    return [];
  }
}

/** Spain DGT (DATEX2 XML). This feed is the average-speed *section* dataset
 *  (CVM — cinemómetros de velocidad media): each record is a section with a
 *  from/to endpoint and NO posted-limit field, so we emit the endpoints as
 *  `sectionControl` with no maxSpeedKPH. Best-effort regex extraction. */
async function fetchDGTRadars() {
  const url =
    "https://infocar.dgt.es/datex2/dgt/PredefinedLocationsPublication/radares/content.xml";
  try {
    const res = await fetchWithTimeout(url, {}, 120_000);
    const xml = await res.text();
    // DATEX2 v1.0 from DGT namespaces the elements (e.g. <_0:latitude>) and
    // pretty-prints them, so allow an optional ns prefix and whitespace between
    // the lat/lon tags. Two endpoints per section.
    const re = /<(?:\w+:)?latitude>\s*([\-\d.]+)\s*<\/(?:\w+:)?latitude>\s*<(?:\w+:)?longitude>\s*([\-\d.]+)\s*<\/(?:\w+:)?longitude>/g;
    const cameras = [];
    let m;
    let i = 0;
    while ((m = re.exec(xml)) !== null) {
      const lat = Number.parseFloat(m[1]);
      const lon = Number.parseFloat(m[2]);
      if (Number.isFinite(lat) && Number.isFinite(lon)) {
        cameras.push({
          id: `DGT-${i++}`,
          latitude: lat,
          longitude: lon,
          kind: "sectionControl",
          maxSpeedKPH: null,
          directionDegrees: null,
          source: "DGT",
        });
      }
    }
    console.log(`Spain DGT: ${cameras.length} cameras`);
    return cameras;
  } catch (err) {
    console.warn(`DGT source failed (continuing): ${err.message}`);
    return [];
  }
}

/** Merge sources, de-duping any source's camera that sits within ~25 m of an
 *  already-kept one (cross-source overlap), preferring official feeds. */
function merge(sources) {
  const kept = [];
  const cell = (lat, lon) => `${lat.toFixed(3)}:${lon.toFixed(3)}`; // ~110 m grid
  const grid = new Map();
  for (const cam of sources.flat()) {
    const key = cell(cam.latitude, cam.longitude);
    const neighbors = grid.get(key) || [];
    const dupe = neighbors.some(
      (k) => haversine(k, cam) < 25
    );
    if (dupe) continue;
    kept.push(cam);
    neighbors.push(cam);
    grid.set(key, neighbors);
  }
  return kept;
}

function haversine(a, b) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const lat1 = toRad(a.latitude);
  const lat2 = toRad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** The failsafe gate: refuse to publish a suspiciously small or wildly
 *  different dataset. Throws (→ abort, keep last-good) on violation. */
function validate(count) {
  if (count < MIN_COUNT) {
    throw new Error(`count ${count} below floor ${MIN_COUNT} — refusing to publish`);
  }
  if (PREV_COUNT && PREV_COUNT > 0) {
    const delta = Math.abs(count - PREV_COUNT) / PREV_COUNT;
    if (delta > MAX_DELTA) {
      throw new Error(
        `count ${count} differs ${(delta * 100).toFixed(1)}% from previous ${PREV_COUNT} (> ${MAX_DELTA * 100}%) — refusing to publish`
      );
    }
  }
}

async function main() {
  console.log(`Ingest version=${VERSION}`);
  const [osm, france, dgt] = await Promise.all([
    fetchOSM(),
    fetchFranceRadars(),
    fetchDGTRadars(),
  ]);
  if (osm.length === 0) {
    throw new Error("OSM returned no cameras — refusing to publish (likely an upstream outage)");
  }
  const cameras = merge([osm, france, dgt]);
  console.log(`Merged total: ${cameras.length}`);

  validate(cameras.length);

  const payload = JSON.stringify(cameras);
  const sha256 = createHash("sha256").update(payload).digest("hex");
  const manifest = {
    version: VERSION,
    url: ASSET_URL,
    sha256,
    count: cameras.length,
  };

  await mkdir(OUT_DIR, { recursive: true });
  await writeFile(join(OUT_DIR, "speed-cameras.json"), payload);
  await writeFile(join(OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`Wrote ${cameras.length} cameras + manifest to ${OUT_DIR}/`);
}

main().catch((err) => {
  console.error(`Ingest failed: ${err.message}`);
  process.exit(1);
});
