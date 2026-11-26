-- PLATEAU の建物の輪郭と計測高さを、Flateau（PLATEAU を GeoParquet に変換した公開データ）から取り出し、
-- Planetiler が読める GeoPackage に書き出す。
--
-- Parquet は列ごとに読めるので、6.3GB のファイル全体ではなく、輪郭・高さ・範囲の列だけがダウンロードされる。
-- 使い方（作業フォルダで）:
--   全国:       duckdb -c ".read <このファイル>"
--   範囲を限定: duckdb -cmd "SET VARIABLE bbox = [136.85, 35.10, 136.95, 35.20]" -c ".read <このファイル>"
--   出力: plateau-buildings.gpkg（同じフォルダ）
--
-- Flateau: (c) Pacific Spatial Solutions, inc. CC BY 4.0。元データ: 国土交通省 Project PLATEAU。
-- 2023年度の PLATEAU データ（2024年5月時点）。2026-11 の確認: 2,203万棟、うち計測高さあり 2,060万棟、市区コード 353。
--
-- 確認済みの点:
-- - 輪郭の列は GEOM（WKB）。GeoParquet の座標系メタデータが不正で DuckDB が読み込みを拒むため、
--   GeoParquet としての自動変換を切り、WKB として読む
-- - 座標は経度・緯度（cal_xmin ≈ 141.3, cal_ymin ≈ 42.9 など）。PLATEAU は JGD2011（EPSG:6668）
-- - 高さは measured_height（PLATEAU の bldg:measuredHeight、m）を使う。Flateau が独自に計算した cal_height_m は
--   3D 形状の最低点からの高さで、地面からの高さではないことがあるため使わない

INSTALL spatial; LOAD spatial;
INSTALL httpfs;  LOAD httpfs;
SET enable_geoparquet_conversion = false;
-- 座標は常に「経度, 緯度」の順（書き出し時に GDAL が緯度・経度の順と取り違えないように）
SET geometry_always_xy = true;

SET VARIABLE src = 'https://data.source.coop/pacificspatial/flateau/merged/merged_building_lod0.parquet';
SET VARIABLE box = coalesce(getvariable('bbox'), [-180.0, -90.0, 180.0, 90.0]);

-- 輪郭と計測高さだけを書き出す。-9999 などの欠損値・明らかな異常値は除く
-- （高さが無い建物は書き出さない。その場所は OpenStreetMap の建物と「平屋以上」の仮定を使う）
COPY (
  SELECT ST_Force2D(ST_GeomFromWKB(GEOM)) AS geom, round(measured_height, 1) AS h
  FROM read_parquet(getvariable('src'))
  WHERE measured_height > 0 AND measured_height < 700
    AND cal_xmax >= getvariable('box')[1] AND cal_xmin <= getvariable('box')[3]
    AND cal_ymax >= getvariable('box')[2] AND cal_ymin <= getvariable('box')[4]
) TO 'plateau-buildings.gpkg' WITH (FORMAT GDAL, DRIVER 'GPKG', LAYER_NAME 'buildings', SRS 'EPSG:6668');

SELECT count(*) AS written FROM ST_Read('plateau-buildings.gpkg');
