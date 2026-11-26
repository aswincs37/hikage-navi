import type { Endpoint } from "@/lib/config/env";
import type { LonLat, Place, RouteAlternative } from "@/lib/domain/types";
import { haversineM, proportionalOffsets } from "@/lib/geo/geometry";
import { fetchJson, ProviderError } from "@/lib/http/fetch";
import { TtlCache } from "@/lib/http/memoCache";
import { addSeconds, toTokyoIso } from "@/lib/time/tokyo";
import type { StreetRoutingProvider } from "./types";

/**
 * OSRM（Open Source Routing Machine）アダプター。徒歩と自動車はそれぞれ別のプロファイル
 * （別サーバーまたは別プロファイル名）を使う。
 *
 * OSRM は時刻による渋滞を考慮しないため、所要時間は出発時刻に依存しない。
 */

interface OsrmResponse {
  code: string;
  message?: string;
  routes?: {
    distance: number;
    duration: number;
    geometry: { type: "LineString"; coordinates: [number, number][] };
    legs: { annotation?: { duration?: number[]; distance?: number[] } }[];
  }[];
}

export class OsrmRoutingProvider implements StreetRoutingProvider {
  readonly id: string;
  constructor(
    private readonly mode: "car" | "walk",
    private readonly endpoint: Endpoint,
    private readonly http: { timeoutMs: number; userAgent: string },
    private readonly profile = "driving",
  ) {
    this.id = `osrm-${mode}`;
  }

  async route(origin: Place, destination: Place, departure: Date): Promise<RouteAlternative[]> {
    const coords = `${origin.lon},${origin.lat};${destination.lon},${destination.lat}`;
    const params = new URLSearchParams({
      overview: "full",
      geometries: "geojson",
      alternatives: "3",
      annotations: "duration,distance",
      steps: "false",
    });
    const url = `${this.endpoint.url}/route/v1/${this.profile}/${coords}?${params}`;
    let data: OsrmResponse;
    try {
      data = await fetchJson<OsrmResponse>(url, { provider: this.id, ...this.http });
    } catch (e) {
      // OSRM は経路が無い場合に 400 + code: "NoRoute" を返すことがある
      if (e instanceof ProviderError && e.kind === "http" && e.status === 400) return [];
      throw e;
    }
    return normaliseOsrm(data, this.mode, departure, this.id, this.endpoint.publicDemo);
  }
}

export function normaliseOsrm(
  data: OsrmResponse,
  mode: "car" | "walk",
  departure: Date,
  providerId: string,
  publicDemo = false,
): RouteAlternative[] {
  if (data.code === "NoRoute" || data.code === "NoSegment") return [];
  if (data.code !== "Ok" || !Array.isArray(data.routes)) throw new ProviderError("parse", providerId);
  const retrievedAt = new Date().toISOString();

  return data.routes
    .filter((r) => r.geometry?.coordinates?.length >= 2 && Number.isFinite(r.duration) && Number.isFinite(r.distance))
    .map((r, i) => {
      const geometry = r.geometry.coordinates.map(([lon, lat]) => [lon, lat] as LonLat);
      const annotated = r.legs.flatMap((l) => l.annotation?.duration ?? []);
      let offsets: number[];
      if (annotated.length === geometry.length - 1) {
        offsets = [0];
        for (const d of annotated) offsets.push(offsets[offsets.length - 1]! + d);
      } else {
        offsets = proportionalOffsets(geometry, r.duration);
      }
      const end = addSeconds(departure, r.duration);
      return {
        id: `${mode}-${i}`,
        mode,
        legs: [
          {
            mode,
            // 徒歩はすべて屋外（日差し・建物の日陰を判定する）。車は車内
            outdoor: mode === "walk",
            startTime: toTokyoIso(departure),
            endTime: toTokyoIso(end),
            durationSec: r.duration,
            distanceM: r.distance,
            geometry,
            vertexOffsetsSec: offsets,
          },
        ],
        startTime: toTokyoIso(departure),
        endTime: toTokyoIso(end),
        durationSec: r.duration,
        distanceM: r.distance,
        walkingSec: mode === "walk" ? r.duration : 0,
        source: {
          provider: providerId,
          kind: "provider_route" as const,
          retrievedAt,
          attribution: "© OpenStreetMap contributors / OSRM",
          note: publicDemo ? "public_demo_endpoint" : undefined,
        },
      };
    });
}

/** 2点間の徒歩の道のり。道路に沿った形状と、各頂点を通過する経過秒数 */
export interface WalkPath {
  geometry: LonLat[];
  vertexOffsetsSec: number[];
  durationSec: number;
  distanceM: number;
}

/** 電車の乗り換え・駅までの徒歩区間を、直線ではなく道路に沿って引くためのプロバイダー */
export interface WalkPathProvider {
  readonly id: string;
  /** 経路が無い・取得に失敗した場合は null（呼び出し側は直線のまま使う） */
  walk(from: LonLat, to: LonLat): Promise<WalkPath | null>;
}

/** 道路に乗るまで・道路から降りてからの短い直線部分の速さ（m/s） */
const CONNECTOR_WALK_MPS = 1.3;
/** 出発地・目的地と、道路上の最寄り点がこれ以上離れていれば、直線でつなぐ（m） */
const CONNECTOR_MIN_M = 3;

/**
 * 徒歩の道のりは出発時刻に関係しないので、同じ2点はしばらく使い回す
 * （出発時刻の比較では同じ駅まで何度も歩くため。失敗した結果は保存しない）
 */
const walkCache = new TtlCache<WalkPath | null>(500, 6 * 60 * 60 * 1000);
const walkKey = (a: LonLat, b: LonLat) => [a[0], a[1], b[0], b[1]].map((v) => v.toFixed(5)).join(",");

export class OsrmWalkPathProvider implements WalkPathProvider {
  readonly id = "osrm-foot";
  constructor(
    private readonly endpoint: Endpoint,
    private readonly http: { timeoutMs: number; userAgent: string },
    private readonly profile = "foot",
  ) {}

  walk(from: LonLat, to: LonLat): Promise<WalkPath | null> {
    return walkCache.getOrCreate(`${this.endpoint.url}|${walkKey(from, to)}`, () => this.fetchWalk(from, to), (v) => v !== null);
  }

  private async fetchWalk(from: LonLat, to: LonLat): Promise<WalkPath | null> {
    const params = new URLSearchParams({ overview: "full", geometries: "geojson", annotations: "duration", steps: "false" });
    const url = `${this.endpoint.url}/route/v1/${this.profile}/${from[0]},${from[1]};${to[0]},${to[1]}?${params}`;
    try {
      const data = await fetchJson<OsrmResponse>(url, { provider: this.id, ...this.http });
      return normaliseOsrmWalk(data, from, to);
    } catch {
      return null;
    }
  }
}

export function normaliseOsrmWalk(data: OsrmResponse, from: LonLat, to: LonLat): WalkPath | null {
  const r = data.code === "Ok" ? data.routes?.[0] : undefined;
  if (!r || !(r.geometry?.coordinates?.length >= 2) || !Number.isFinite(r.duration) || !Number.isFinite(r.distance)) return null;
  const road = r.geometry.coordinates.map(([lon, lat]) => [lon, lat] as LonLat);
  const annotated = r.legs.flatMap((l) => l.annotation?.duration ?? []);
  const roadOffsets = annotated.length === road.length - 1 ? annotated.reduce((acc, d) => (acc.push(acc[acc.length - 1]! + d), acc), [0]) : proportionalOffsets(road, r.duration);

  // OSRM の経路は道路上の最寄り点から始まるので、元の地点（駅の中心など）とは直線でつなぐ
  const head = haversineM(from, road[0]!);
  const tail = haversineM(road[road.length - 1]!, to);
  const headSec = head >= CONNECTOR_MIN_M ? head / CONNECTOR_WALK_MPS : 0;
  const geometry: LonLat[] = headSec > 0 ? [from, ...road] : [...road];
  const vertexOffsetsSec = headSec > 0 ? [0, ...roadOffsets.map((s) => s + headSec)] : [...roadOffsets];
  let durationSec = headSec + r.duration;
  let distance = (headSec > 0 ? head : 0) + r.distance;
  if (tail >= CONNECTOR_MIN_M) {
    durationSec += tail / CONNECTOR_WALK_MPS;
    distance += tail;
    geometry.push(to);
    vertexOffsetsSec.push(durationSec);
  }
  return {
    geometry,
    vertexOffsetsSec: vertexOffsetsSec.map((s) => Math.round(s * 10) / 10),
    durationSec: Math.round(durationSec),
    distanceM: Math.round(distance),
  };
}
