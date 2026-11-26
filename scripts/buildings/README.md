# Japan-wide building tiles for shade

Builds `buildings.pmtiles`: building outlines and heights for all of Japan, used by the shade model instead of querying the public Overpass server for every search.

| Layer | Source | Height |
|---|---|---|
| `plateau` | PLATEAU measured heights via [Flateau](https://source.coop/pacificspatial/flateau) (2023 PLATEAU data, about 211 cities) | `h`, metres, measured |
| `osm` | OpenStreetMap buildings (Geofabrik Japan extract) | raw tags; the app applies `height` → `building:levels × 3 m` → "at least one storey" |

Only zoom 14 is written, because the app reads tiles along a route; nothing renders these tiles.

**Status:** tested end to end on central Nagoya (2026-11-26): 260,626 PLATEAU buildings extracted in 25 s, Planetiler with the Chubu extract in 3.5 min (mostly download), 12 MB file. The tallest buildings (247 m, 245 m) match the Nagoya Station towers.

Findings about Flateau's merged file (checked 2026-11-26): 22.0 M buildings, 20.6 M with a valid `measured_height`, 353 city/ward codes, lon/lat coordinates. Its GeoParquet CRS metadata is invalid, so the script reads the `GEOM` column as plain WKB. Flateau's own `cal_height_m` is measured from the lowest point of the 3D shape, not the ground, so the script uses PLATEAU's `measured_height`.

## Requirements

- Java 21+ (for [Planetiler](https://github.com/onthegomap/planetiler) v0.10.2, single `planetiler.jar`)
- [DuckDB](https://duckdb.org/) CLI 2.x (single `duckdb.exe`)
- About 30–60 GB of free disk space while building and 16 GB RAM. Use a folder outside the repo, for example `C:\hikage-data`.

## Steps

Run in the work folder (for example `C:\hikage-data`):

```bash
# 1. PLATEAU heights → plateau-buildings.gpkg
#    Downloads only the outline, height and bounding-box columns (not the whole 6.3 GB file).
duckdb -c ".read D:/NextJS/hikage-michi/scripts/buildings/plateau-extract.sql"
#    Small area only:
#    duckdb -cmd "SET VARIABLE bbox = [136.85, 35.10, 136.95, 35.20]" -c ".read D:/NextJS/hikage-michi/scripts/buildings/plateau-extract.sql"

# 2. Japan OSM extract (about 2–3 GB) + PLATEAU → buildings.pmtiles
java -Xmx10g -jar planetiler.jar generate-custom \
  --schema=D:/NextJS/hikage-michi/scripts/buildings/schema.yml \
  --download --output=buildings.pmtiles --force
```

To try a small area first, add `--bounds=136.85,35.10,136.95,35.20` (central Nagoya) to step 2, and use a regional extract with `--area=chubu` instead of all of Japan.

## Using the file

Set `BUILDINGS_PMTILES_URL` to the file: a local path in development, or an HTTPS URL on object storage (for example Cloudflare R2) in production. Without it, the app keeps using Overpass.

## Licences and attribution

- OpenStreetMap: ODbL, "© OpenStreetMap contributors".
- PLATEAU via Flateau: Flateau is CC BY 4.0 ("(c) Pacific Spatial Solutions, inc. … Original building data are from PROJECT PLATEAU"), and the PLATEAU site policy also applies (https://www.mlit.go.jp/plateau/site-policy/). Show 「出典：国土交通省 Project PLATEAU」.

## Later

Add the ~95 PLATEAU cities that Flateau does not have, from the official CityGML via the PLATEAU GIS Converter (GeoPackage output), as a second GeoPackage source in `schema.yml`.
