import type { LonLat, ShadeSample, SolarPosition } from "@/lib/domain/types";
import { pointInPolygonXY, rayPolygonDistance, toLocalXY } from "@/lib/geo/geometry";

/**
 * 建物の影による日陰推定（平坦な地面を仮定した2.5次元の光線判定）。
 *
 * 各サンプル点から太陽方位へ水平に半直線を伸ばし、建物の外周と交わる距離 d を求める。
 * 建物高さ H が d・tan(太陽高度) を超えれば、その建物が太陽を遮ると判定する。
 *
 * 判定の原則:
 * - 高さが分かる建物が遮る → "shaded"
 * - 高さ不明の建物でも、最低限の高さ（平屋の 2.5m）で遮れる → "shaded"（理由 "building_shadow_min_height"）
 * - 高さ不明の建物が光線上にあり、最低限の高さでは遮れない（それより高ければ遮るかもしれない） → "unknown"
 * - 近くに建物データが全く無い → "unknown"（データが無いことは日なたの根拠にならない）
 * - 光線上に建物が無い → "exposed"（ただし樹木・地形・アーケード等は考慮していない）
 */

export interface Building {
  id: string;
  ring: LonLat[];
  heightM: number | null;
  /** measured: PLATEAU の計測高さ / height_tag: OSM の height タグ / levels_estimate: OSM の階数 × 3m / none: 不明 */
  heightSource: "measured" | "height_tag" | "levels_estimate" | "none";
  /**
   * 高さが不明（heightM が null）でも確実に言える最低限の高さ（m）。
   * 壁のある普通の建物なら平屋でもこれ以上あるため、これで遮れるなら日陰と言える。
   * 物置・カーポート・屋根だけの構造物など、低い・壁がないかもしれないものは 0（省略時も 0）。
   */
  minHeightM?: number;
}

export interface ShadeModelOptions {
  /** 光線を伸ばす最大距離（m） */
  maxRayM: number;
  /** この高度未満の太陽では影が長すぎて判定できないため unknown とする（度） */
  minSunElevationDeg: number;
  /** この半径内に建物が1つも無ければ「建物データなし」とする（m） */
  coverageRadiusM: number;
  /** 判定点の高さ（m）。既定は地表 0 m */
  observerHeightM: number;
  /**
   * 光線の届く範囲（maxRayM）の外にある建物でも影を落としうる高さの目安（m）。
   * maxRayM・tan(太陽高度) がこれ未満なら、範囲外の建物の影を否定できないため unknown とする。
   */
  distantObstructionHeightM: number;
}

export const DEFAULT_SHADE_OPTIONS: ShadeModelOptions = {
  maxRayM: 200,
  minSunElevationDeg: 3,
  coverageRadiusM: 100,
  observerHeightM: 0,
  distantObstructionHeightM: 40,
};

/** 建物を取得する回廊の半径。光線の最大長と一致させる */
export const SHADE_CORRIDOR_M = DEFAULT_SHADE_OPTIONS.maxRayM;

interface PreparedBuilding {
  b: Building;
  xy: [number, number][];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export class ShadeModel {
  private readonly origin: LonLat;
  private readonly prepared: PreparedBuilding[];

  constructor(
    buildings: Building[],
    private readonly options: ShadeModelOptions = DEFAULT_SHADE_OPTIONS,
  ) {
    const first = buildings[0]?.ring[0];
    this.origin = first ?? [0, 0];
    this.prepared = buildings
      .filter((b) => b.ring.length >= 3)
      .map((b) => {
        const xy = b.ring.map((p) => toLocalXY(this.origin, p));
        const xs = xy.map((p) => p[0]);
        const ys = xy.map((p) => p[1]);
        return { b, xy, minX: Math.min(...xs), minY: Math.min(...ys), maxX: Math.max(...xs), maxY: Math.max(...ys) };
      });
  }

  get buildingCount(): number {
    return this.prepared.length;
  }

  /**
   * 道の左右の歩道にあたる地点（進行方向 bearingDeg に対して左・右）。
   * 経路の線は道の中央を通るため、真横に光線を出して最も近い建物の壁を探し、その壁の手前（WALL_GAP_M）を歩道とみなす。
   * 道幅に合わせて変わる（狭い路地なら数m、大通りなら十数m）。SIDEWALK_SEARCH_M 以内に建物が無い側（公園・川沿いなど）は OPEN_SIDE_M 先とする。
   */
  sidewalkPoints(point: LonLat, bearingDeg: number): { left: LonLat; right: LonLat } {
    const [px, py] = toLocalXY(this.origin, point);
    const R = SIDEWALK_SEARCH_M;
    const near = this.prepared.filter((p) => p.maxX >= px - R && p.minX <= px + R && p.maxY >= py - R && p.minY <= py + R);
    const b = (bearingDeg * Math.PI) / 180;
    const rings = near.map((p) => p.xy.map(([x, y]) => [x - px, y - py] as [number, number]));
    const at = (dir: [number, number]): LonLat => {
      // 真横と斜め（±SIDEWALK_RAY_SPREAD_DEG）の3本で探し、真横方向の距離に直して最も近い壁を使う
      // （真横の1本だけだと、駐車場や建物の間の隙間を抜けて壁を見落とす）
      let wall: number | null = null;
      for (const spread of [0, SIDEWALK_RAY_SPREAD_DEG, -SIDEWALK_RAY_SPREAD_DEG]) {
        const a = (spread * Math.PI) / 180;
        const ray: [number, number] = [dir[0] * Math.cos(a) - dir[1] * Math.sin(a), dir[0] * Math.sin(a) + dir[1] * Math.cos(a)];
        for (const ring of rings) {
          const d = rayPolygonDistance(ray, ring, R / Math.cos(a));
          if (d === null) continue;
          const across = d * Math.cos(a);
          if (wall === null || across < wall) wall = across;
        }
      }
      const off = wall === null ? OPEN_SIDE_M : Math.max(MIN_SIDEWALK_OFFSET_M, wall - WALL_GAP_M);
      return offsetLonLat(point, dir[0] * off, dir[1] * off);
    };
    // x は東、y は北。進行方向 (sin b, cos b) の右は (cos b, −sin b)、左はその逆
    return { left: at([-Math.cos(b), Math.sin(b)]), right: at([Math.cos(b), -Math.sin(b)]) };
  }

  evaluate(point: LonLat, sun: SolarPosition): ShadeSample {
    if (!sun.aboveHorizon) return { state: "night", reason: "sun_below_horizon" };
    if (sun.elevationDeg < this.options.minSunElevationDeg) return { state: "unknown", reason: "sun_too_low" };

    const [px, py] = toLocalXY(this.origin, point);
    const R = this.options.maxRayM;
    const near = this.prepared.filter(
      (p) => p.maxX >= px - R && p.minX <= px + R && p.maxY >= py - R && p.minY <= py + R,
    );

    const cov = this.options.coverageRadiusM;
    const hasCoverage = near.some(
      (p) => p.maxX >= px - cov && p.minX <= px + cov && p.maxY >= py - cov && p.minY <= py + cov,
    );

    const az = (sun.azimuthDeg * Math.PI) / 180;
    const dir: [number, number] = [Math.sin(az), Math.cos(az)];
    const tanEl = Math.tan((sun.elevationDeg * Math.PI) / 180);

    let unknownHit = false;
    for (const p of near) {
      const ring = p.xy.map(([x, y]) => [x - px, y - py] as [number, number]);
      if (pointInPolygonXY([0, 0], ring)) {
        // 経路が建物の輪郭内を通る（駅舎・アーケード・屋根付き通路など）。高さに関係なく覆われていると推定
        return { state: "shaded", reason: "inside_building", usedEstimatedHeight: p.b.heightSource !== "height_tag" && p.b.heightSource !== "measured" };
      }
      const d = rayPolygonDistance(dir, ring, R);
      if (d === null) continue;
      if (p.b.heightM === null) {
        // 高さ不明でも、最低限の高さ（平屋）で遮れるなら日陰と言える。遮れなければ、もっと高いかもしれないので不明
        if ((p.b.minHeightM ?? 0) - this.options.observerHeightM > d * tanEl) {
          return { state: "shaded", reason: "building_shadow_min_height", usedMinimumHeight: true };
        }
        unknownHit = true;
        continue;
      }
      if (p.b.heightM - this.options.observerHeightM > d * tanEl) {
        return { state: "shaded", reason: "building_shadow", usedEstimatedHeight: p.b.heightSource === "levels_estimate" };
      }
    }
    if (unknownHit) return { state: "unknown", reason: "obstruction_height_unknown" };
    if (!hasCoverage) return { state: "unknown", reason: "no_building_data" };
    if (R * tanEl < this.options.distantObstructionHeightM) return { state: "unknown", reason: "sun_too_low" };
    return { state: "exposed", reason: "no_obstruction_found" };
  }
}

/** 歩道を探す範囲（道の中央から、m）。名古屋の大通りのように幅 50m 前後の道もあるため広めにとる */
export const SIDEWALK_SEARCH_M = 45;
/** 壁を探す斜めの光線の角度（度） */
const SIDEWALK_RAY_SPREAD_DEG = 25;
/** 壁から歩道の中ほどまでの距離（m） */
const WALL_GAP_M = 1.5;
/** 中央からの最小の距離（m）。とても狭い路地でも、左右を少しはずらす */
const MIN_SIDEWALK_OFFSET_M = 1;
/** 建物が近くに無い側の歩道の位置（m） */
const OPEN_SIDE_M = 10;

/** 地点を東へ dx m、北へ dy m ずらす（数十m の範囲なので平面で近似） */
function offsetLonLat([lon, lat]: LonLat, dx: number, dy: number): LonLat {
  const R = 6_371_008.8;
  return [lon + ((dx / (R * Math.cos((lat * Math.PI) / 180))) * 180) / Math.PI, lat + ((dy / R) * 180) / Math.PI];
}

/** OSM の height タグ（"12", "12 m", "12.5m"）を m に変換。単位がメートル以外なら null */
export function parseHeightTag(v: string | undefined): number | null {
  if (!v) return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(m)?\s*$/i.exec(v);
  if (!m) return null;
  const h = Number(m[1]);
  return h > 0 && h < 700 ? h : null;
}

/** 1階あたりの高さの仮定値（m）。階数からの推定は "levels_estimate" として区別する */
export const ASSUMED_STOREY_HEIGHT_M = 3;

/**
 * 高さが分からない建物でも確実に言える最低限の高さ（m）。平屋の軒の高さよりやや低めにとる
 * （1階あたりの仮定値 3m より控えめにし、影を過大に見積もらないようにする）
 */
export const MIN_BUILDING_HEIGHT_M = 2.5;

/**
 * 最低限の高さを仮定しない building=* の値。2.5m より低いことがある、壁が無い（屋根だけ）、
 * 光を通す、宙に浮いている、まだ建っていない・崩れている、など
 */
const NO_MIN_HEIGHT_TYPES = new Set([
  "roof", "carport", "shed", "hut", "kiosk", "container", "greenhouse", "glasshouse", "tent", "static_caravan",
  "garage", "garages", "bunker", "ruins", "construction", "proposed", "demolished", "abandoned", "collapsed",
  "bridge", "no", "toilets", "shelter", "transformer_tower", "storage_tank", "silo",
]);

/** 高さ不明の建物の最低限の高さ。building=* の普通の建物で、地面から建っているものだけ */
function minHeightFromTags(tags: Record<string, string>): number {
  const type = tags["building"];
  if (!type) return 0; // building:part だけ（建物の一部。上の階だけの部分などがある）
  if (NO_MIN_HEIGHT_TYPES.has(type)) return 0;
  if (tags["min_height"] || tags["building:min_level"]) return 0; // 宙に浮いた部分（ピロティ・渡り廊下など）
  return MIN_BUILDING_HEIGHT_M;
}

export function buildingHeightFromTags(tags: Record<string, string>): Pick<Building, "heightM" | "heightSource" | "minHeightM"> {
  const h = parseHeightTag(tags["height"]);
  if (h !== null) return { heightM: h, heightSource: "height_tag" };
  const levels = Number(tags["building:levels"]);
  if (Number.isFinite(levels) && levels > 0 && levels < 200) {
    return { heightM: levels * ASSUMED_STOREY_HEIGHT_M, heightSource: "levels_estimate" };
  }
  return { heightM: null, heightSource: "none", minHeightM: minHeightFromTags(tags) };
}
