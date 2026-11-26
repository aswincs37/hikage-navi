import fs from "node:fs/promises";
import { VectorTile, classifyRings } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { PMTiles, type RangeResponse, type Source } from "pmtiles";
import type { LonLat, SourceRef } from "@/lib/domain/types";
import { samplePointsAlong } from "@/lib/geo/geometry";
import { TtlCache } from "@/lib/http/memoCache";
import { buildingHeightFromTags, type Building } from "@/lib/shade/engine";
import type { ShadeDataProvider } from "./types";

/**
 * 日本全国の建物タイル（buildings.pmtiles、scripts/buildings/ で作成）から建物を読む。
 * 毎回 Overpass に問い合わせる代わりに、経路の回廊に掛かるズーム14のタイル（1枚 約2km四方）だけを読む。
 *
 * - plateau レイヤー: PLATEAU の計測高さ（heightSource "measured"）
 * - osm レイヤー: OpenStreetMap の建物。高さは元のタグから buildingHeightFromTags で解釈する（平屋以上の仮定を含む）
 * 同じ建物が両方にある場合（OSM の建物の中心が PLATEAU の建物の輪郭内にある場合）は PLATEAU を使う。
 *
 * ファイルはローカルのパス（開発）か HTTPS の URL（本番。オブジェクトストレージなど）。
 */

export const BUILDING_TILE_ZOOM = 14;
/** 1回の検索で読むタイル数の上限（5km の経路でも 20枚前後） */
const MAX_TILES = 200;

/** ローカルのファイルを PMTiles として読むための Source */
class LocalFileSource implements Source {
  constructor(private readonly path: string) {}
  getKey() {
    return this.path;
  }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const fh = await fs.open(this.path, "r");
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, offset);
      return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead) };
    } finally {
      await fh.close();
    }
  }
}

/** タイル1枚分の建物は、出発時刻や経路に関係なく同じなので長く使い回す */
const tileCache = new TtlCache<Building[]>(2_000, 24 * 60 * 60 * 1000);

export class BuildingTilesShadeDataProvider implements ShadeDataProvider {
  readonly id = "building-tiles";
  private readonly archive: PMTiles;

  constructor(private readonly location: string) {
    this.archive = new PMTiles(/^https?:\/\//.test(location) ? location : new LocalFileSource(location));
  }

  async buildingsNear(lines: LonLat[][], radiusM: number): Promise<{ buildings: Building[]; source: SourceRef }> {
    const tiles = tilesForCorridor(lines, radiusM, BUILDING_TILE_ZOOM);
    if (tiles.length > MAX_TILES) throw new Error(`building-tiles: corridor needs ${tiles.length} tiles`);
    const perTile = await Promise.all(
      tiles.map(([x, y]) => tileCache.getOrCreate(`${this.location}|${x}/${y}`, () => this.loadTile(x, y))),
    );
    return {
      // タイルは約2km四方なので、回廊（経路から radiusM 以内）に掛かる建物だけを渡す（日陰の計算を速くするため）
      buildings: withinCorridor(perTile.flat(), lines, radiusM),
      source: {
        provider: this.id,
        kind: "modelled",
        retrievedAt: new Date().toISOString(),
        attribution: "© OpenStreetMap contributors (ODbL); 出典：国土交通省 Project PLATEAU（Flateau / Pacific Spatial Solutions, CC BY 4.0）",
      },
    };
  }

  private async loadTile(x: number, y: number): Promise<Building[]> {
    const z = BUILDING_TILE_ZOOM;
    const res = await this.archive.getZxy(z, x, y);
    if (!res) return []; // 建物が無いタイル（海・山など）
    return buildingsFromTile(new VectorTile(new PbfReader(new Uint8Array(res.data))), z, x, y);
  }
}

// ---------------------------------------------------------------- タイルの計算

/** 経度・緯度 → タイル番号（小数。整数部がタイル、小数部がタイル内の位置） */
export function lonLatToTile([lon, lat]: LonLat, z: number): [number, number] {
  const n = 2 ** z;
  const rad = (lat * Math.PI) / 180;
  return [((lon + 180) / 360) * n, ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n];
}

/** タイル内の座標（0〜extent）→ 経度・緯度 */
export function tilePointToLonLat(px: number, py: number, extent: number, z: number, x: number, y: number): LonLat {
  const n = 2 ** z;
  const lon = ((x + px / extent) / n) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + py / extent)) / n))) * 180) / Math.PI;
  return [lon, lat];
}

/** 折れ線から radiusM 以内に掛かるタイル（約50m ごとの点の周り radiusM の四角が掛かるタイル） */
export function tilesForCorridor(lines: LonLat[][], radiusM: number, z: number): [number, number][] {
  const seen = new Map<string, [number, number]>();
  for (const line of lines) {
    if (line.length === 0) continue;
    for (const { point } of samplePointsAlong(line, 50, 2000)) {
      const dLat = radiusM / 111_320;
      const dLon = radiusM / (111_320 * Math.cos((point[1] * Math.PI) / 180));
      const [x0, y0] = lonLatToTile([point[0] - dLon, point[1] + dLat], z);
      const [x1, y1] = lonLatToTile([point[0] + dLon, point[1] - dLat], z);
      for (let x = Math.floor(x0); x <= Math.floor(x1); x++) {
        for (let y = Math.floor(y0); y <= Math.floor(y1); y++) seen.set(`${x}/${y}`, [x, y]);
      }
    }
  }
  return [...seen.values()];
}

/** 回廊の判定に使うマスの大きさ（度。約100m） */
const CORRIDOR_CELL = 0.001;

/** 経路から radiusM 以内に掛かるかもしれない建物だけを残す（マス単位の判定なので、少し広めに残る） */
export function withinCorridor(buildings: Building[], lines: LonLat[][], radiusM: number): Building[] {
  const C = CORRIDOR_CELL;
  const cells = new Set<string>();
  for (const line of lines) {
    if (line.length === 0) continue;
    for (const { point } of samplePointsAlong(line, 50, 2000)) {
      const dLat = radiusM / 111_320;
      const dLon = radiusM / (111_320 * Math.cos((point[1] * Math.PI) / 180));
      for (let i = Math.floor((point[0] - dLon) / C); i <= Math.floor((point[0] + dLon) / C); i++) {
        for (let j = Math.floor((point[1] - dLat) / C); j <= Math.floor((point[1] + dLat) / C); j++) cells.add(`${i},${j}`);
      }
    }
  }
  return buildings.filter((b) => {
    let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of b.ring) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    for (let i = Math.floor(minX / C); i <= Math.floor(maxX / C); i++) {
      for (let j = Math.floor(minY / C); j <= Math.floor(maxY / C); j++) if (cells.has(`${i},${j}`)) return true;
    }
    return false;
  });
}

// ---------------------------------------------------------------- タイル → 建物

/** VectorTile のうち、ここで使う部分だけ（テストで差し替えられるように） */
export interface TileLike {
  layers: Record<string, { extent: number; length: number; feature(i: number): FeatureLike }>;
}
interface FeatureLike {
  type: 0 | 1 | 2 | 3;
  properties: Record<string, number | string | boolean>;
  loadGeometry(): { x: number; y: number }[][];
}

export function buildingsFromTile(tile: TileLike, z: number, x: number, y: number): Building[] {
  const read = (layerName: string, toHeight: (props: FeatureLike["properties"]) => Pick<Building, "heightM" | "heightSource" | "minHeightM"> | null) => {
    const layer = tile.layers[layerName];
    const out: Building[] = [];
    if (!layer) return out;
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      if (f.type !== 3) continue; // ポリゴンだけ
      const height = toHeight(f.properties);
      if (!height) continue;
      // 外周だけを使う（中庭の穴は日陰の判定にほぼ影響しないため、Overpass の場合と同じ扱い）
      classifyRings(f.loadGeometry() as never).forEach((polygon, k) => {
        const outer = (polygon as unknown as { x: number; y: number }[][])[0];
        if (!outer || outer.length < 3) return;
        const ring = outer.map((p) => tilePointToLonLat(p.x, p.y, layer.extent, z, x, y));
        const [a, b] = [ring[0]!, ring[ring.length - 1]!];
        if (a[0] !== b[0] || a[1] !== b[1]) ring.push(a);
        out.push({ id: `${layerName}/${z}/${x}/${y}/${i}${k ? `#${k}` : ""}`, ring, ...height });
      });
    }
    return out;
  };

  const plateau = read("plateau", (p) => {
    const h = Number(p.h);
    return Number.isFinite(h) && h > 0 ? { heightM: h, heightSource: "measured" } : null;
  });
  const osm = read("osm", (p) => {
    const tags: Record<string, string> = {};
    for (const [k, v] of Object.entries(p)) tags[k] = String(v);
    return tags["building"] === "no" ? null : buildingHeightFromTags(tags);
  });
  if (plateau.length === 0) return osm;
  const index = new RingGrid(plateau);
  return [...plateau, ...osm.filter((b) => !index.covers(centre(b.ring)))];
}

/** 頂点の平均（閉じた輪郭の最後の点は除く） */
function centre(ring: LonLat[]): LonLat {
  const pts = ring.length > 1 ? ring.slice(0, -1) : ring;
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}

/**
 * 「点がどれかの建物の輪郭内にあるか」を速く調べるための格子（約50m四方のマス）。
 * 都心のタイルでは建物が1万棟を超えるため、全組み合わせを調べると遅すぎる。
 */
class RingGrid {
  private static readonly CELL = 0.0005;
  private readonly cells = new Map<string, LonLat[][]>();

  constructor(buildings: Building[]) {
    const C = RingGrid.CELL;
    for (const b of buildings) {
      let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
      for (const [x, y] of b.ring) {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      }
      for (let i = Math.floor(minX / C); i <= Math.floor(maxX / C); i++) {
        for (let j = Math.floor(minY / C); j <= Math.floor(maxY / C); j++) {
          const k = `${i},${j}`;
          const list = this.cells.get(k);
          if (list) list.push(b.ring);
          else this.cells.set(k, [b.ring]);
        }
      }
    }
  }

  covers([x, y]: LonLat): boolean {
    const list = this.cells.get(`${Math.floor(x / RingGrid.CELL)},${Math.floor(y / RingGrid.CELL)}`);
    return !!list && list.some((ring) => pointInRing(x, y, ring));
  }
}

function pointInRing(x: number, y: number, ring: LonLat[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]!;
    const [xj, yj] = ring[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
