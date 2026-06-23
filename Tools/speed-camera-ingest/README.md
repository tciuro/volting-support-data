# speed-camera-ingest

Build script + scheduled workflow that produce this repo's published dataset.

## What it does

`ingest.mjs` pulls fixed speed cameras from open sources, normalizes them to a
compact JSON shape, runs a failsafe validation gate, and writes:

- `out/speed-cameras.json` — the dataset
- `out/manifest.json` — `{version, url, sha256, count}` for integrity checking

Sources: OpenStreetMap via Overpass (ODbL), Spain DGT (CC-BY), France
data.gouv.fr. OSM is the backbone; the others are merged in and de-duped.

## Failsafe gate

The run **aborts without writing outputs** (so the last published release stays
live) when OSM returns nothing, the merged count is below `MIN_COUNT`, or it
differs from the previously published count by more than ±15%.

## Run locally

```sh
VERSION=dev ASSET_URL=https://example/speed-cameras.json node ingest.mjs
```

Requires Node 20+ (global `fetch`, `crypto`). No dependencies. The scheduled
workflow runs it daily and publishes the two files to the `speed-cameras-latest`
release.
