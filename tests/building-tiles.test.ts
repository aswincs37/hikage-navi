import { describe, expect, it } from "vitest";
import { buildingsFromTile, lonLatToTile, tilePointToLonLat, tilesForCorridor, withinCorridor, type TileLike } from "@/lib/providers/buildingTiles";
import type { Building } from "@/lib/shade/engine";
import type { LonLat } from "@/lib/domain/types";

/** タイル内の座標で四角を作る（時計回り。MVT の外周の向き） */
const square = (x0: number, y0: number, size: number) => [
  [
    { x: x0, y: y0 },
    { x: x0 + size, y: y0 },
    { x: x0 + size, y: y0 + size },
    { x: x0, y: y0 + size },
    { x: x0, y: y0 },
  ],
];

const layer = (features: { properties: Record<string, string | number>; rings: { x: number; y: number }[][] }[]) => ({
  extent: 4096,
  length: features.length,
  feature: (i: number) => ({ type: 3 as const, properties: features[i]!.properties, loadGeometry: () => features[i]!.rings }),
});

describe("全国の建物タイル", () => {
  it("経度・緯度とタイル座標を往復できる（名古屋駅付近）", () => {
    const p: LonLat = [136.8815, 35.1709];
    const [tx, ty] = lonLatToTile(p, 14);
    const x = Math.floor(tx);
    const y = Math.floor(ty);
    const [lon, lat] = tilePointToLonLat((tx - x) * 4096, (ty - y) * 4096, 4096, 14, x, y);
    expect(lon).toBeCloseTo(p[0], 6);
    expect(lat).toBeCloseTo(p[1], 6);
  });

  it("経路の回廊に掛かるタイルだけを読む（ズーム14の1枚は約2km四方）", () => {
    // 東西に約1kmの道。回廊 200m なら 1〜4枚
    const tiles = tilesForCorridor([[[136.88, 35.17], [136.891, 35.17]]], 200, 14);
    expect(tiles.length).toBeGreaterThanOrEqual(1);
    expect(tiles.length).toBeLessThanOrEqual(4);
    // 約5km でも数十枚に収まる
    expect(tilesForCorridor([[[136.85, 35.17], [136.905, 35.17]]], 200, 14).length).toBeLessThan(20);
  });

  it("PLATEAU の計測高さを使い、同じ建物の OSM 版は捨て、PLATEAU に無い OSM の建物は残す", () => {
    const tile: TileLike = {
      layers: {
        plateau: layer([{ properties: { h: 31.5 }, rings: square(100, 100, 200) }]),
        osm: layer([
          // PLATEAU の建物と同じ場所（中心が輪郭内）→ 捨てる
          { properties: { building: "yes", "building:levels": "3" }, rings: square(120, 120, 150) },
          // PLATEAU に無い家 → 残す（高さ不明・平屋以上）
          { properties: { building: "house" }, rings: square(1000, 1000, 50) },
          // 物置 → 残すが最低限の高さは仮定しない
          { properties: { building: "shed" }, rings: square(2000, 2000, 20) },
        ]),
      },
    };
    const [tx, ty] = lonLatToTile([136.8815, 35.1709], 14); // 名古屋駅を含むタイル
    const b = buildingsFromTile(tile, 14, Math.floor(tx), Math.floor(ty));
    expect(b).toHaveLength(3);
    expect(b[0]).toMatchObject({ heightM: 31.5, heightSource: "measured" });
    expect(b[1]).toMatchObject({ heightM: null, heightSource: "none", minHeightM: 2.5 });
    expect(b[2]).toMatchObject({ heightM: null, minHeightM: 0 });
    // 輪郭は経度・緯度の閉じた多角形
    const ring = b[0]!.ring;
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(ring[0]![0]).toBeGreaterThan(136);
    expect(ring[0]![1]).toBeGreaterThan(35);
  });

  it("PLATEAU が無いタイルでは OSM の高さの解釈（height / 階数）をそのまま使う", () => {
    const tile: TileLike = {
      layers: {
        osm: layer([
          { properties: { building: "yes", height: "12" }, rings: square(0, 0, 100) },
          { properties: { building: "yes", "building:levels": 4 }, rings: square(500, 500, 100) },
        ]),
      },
    };
    const b = buildingsFromTile(tile, 14, 0, 0);
    expect(b.map((x) => [x.heightM, x.heightSource])).toEqual([
      [12, "height_tag"],
      [12, "levels_estimate"],
    ]);
  });

  it("回廊（経路から 200m 以内）に掛からない建物は渡さない", () => {
    const at = (lon: number, lat: number): Building => ({
      id: `${lon},${lat}`,
      ring: [[lon, lat], [lon + 0.0001, lat], [lon + 0.0001, lat + 0.0001], [lon, lat]],
      heightM: 10,
      heightSource: "measured",
    });
    const line: LonLat[] = [[136.88, 35.17], [136.89, 35.17]];
    const kept = withinCorridor([at(136.885, 35.1705), at(136.885, 35.175), at(136.885, 35.19)], [line], 200);
    // 50m 先は残し、約2.2km 先は捨てる（約550m 先はマス単位の判定なので、どちらでもよい）
    expect(kept.map((b) => b.id)).toContain("136.885,35.1705");
    expect(kept.map((b) => b.id)).not.toContain("136.885,35.19");
  });
});
