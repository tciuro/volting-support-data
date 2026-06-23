# volting-support-data

Public data + publishing pipeline for the [Volting](https://github.com/tciuro/Volting)
app. The app source is private; this repo holds only the **publicly downloadable
support data** the app fetches at runtime.

## Speed-camera dataset

A daily GitHub Action (`.github/workflows/speed-cameras.yml`) runs the ingest in
`Tools/speed-camera-ingest/` — pulling fixed speed cameras from OpenStreetMap
(Overpass), Spain's DGT, and France's data.gouv.fr — validates the result, and
publishes it to the rolling **`speed-cameras-latest`** release as:

- `speed-cameras.json` — the dataset the app downloads
- `manifest.json` — `{version, url, sha256, count}` the app fetches first

The app verifies the asset's sha256 against the manifest and keeps its last-good
copy on any failure. Because this repo is public, the release assets are
downloadable without authentication. See `Tools/speed-camera-ingest/README.md`
for details and the failsafe validation gate.

## Attribution

Camera data © OpenStreetMap contributors (ODbL), Spain DGT (CC-BY), and
data.gouv.fr.
