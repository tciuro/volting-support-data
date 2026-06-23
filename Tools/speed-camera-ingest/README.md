# Speed-camera dataset ingest

Builds the fixed speed-camera dataset the Volting app downloads. **CI tooling —
not part of the app target and never run on user devices.**

## What it does

`ingest.mjs` pulls fixed speed cameras from the open sources, normalizes them to
the app's `SpeedCamera` JSON shape, runs a failsafe validation gate, and writes:

- `out/speed-cameras.json` — the dataset the app downloads
- `out/manifest.json` — `{version, url, sha256, count}` the app fetches first

Sources:

| Source | Coverage | Licence |
|---|---|---|
| OpenStreetMap via Overpass (`highway=speed_camera`) | Europe + North America bboxes | ODbL |
| Spain DGT "Radares fijos" (DATEX2 XML) | Spain (best-effort) | CC-BY |
| France data.gouv.fr radars (CSV) | France (best-effort) | Open |

OSM is the backbone; DGT/France are merged in and de-duped within ~25 m. The
OSM step is required — if it returns nothing the run aborts (likely an upstream
outage), so a bad fetch never overwrites a good release.

## Failsafe gate

The run **aborts without writing outputs** (so the last published release stays
live) when:

- OSM returns zero cameras, or
- the merged count is below `MIN_COUNT` (default 1000), or
- the count differs from the previously published count by more than ±15%.

## Run locally

```sh
VERSION=dev ASSET_URL=https://example/speed-cameras.json node ingest.mjs
# → out/speed-cameras.json, out/manifest.json
```

Requires Node 20+ (global `fetch`, `crypto`). No dependencies.

## In CI

`.github/workflows/speed-cameras.yml` runs this weekly (and on demand),
publishing the two files as assets on the rolling `speed-cameras-latest` release.
The app's `SpeedCameraManifestURL` (in `Volting/Info.plist`) points at that
release's `manifest.json`. The client verifies the asset's sha256 against the
manifest and keeps its last-good copy on any failure.

## Extending coverage

- Add regions to `OSM_REGIONS` (bbox = `[south, west, north, east]`).
- Tune `MIN_COUNT` / the ±15% delta as real numbers settle.
- `enforcement=*` relations (red-light / section control) aren't fetched yet —
  v1 treats every camera as `fixed`. Add a relation query + `kind` mapping when
  the app starts distinguishing them.
