"use client";

import { useEffect, useState } from "react";
import type { Place, TransportMode } from "@/lib/domain/types";
import { fetchWithTimeout } from "@/lib/http/fetchWithTimeout";
import type { JourneyPreview } from "./preview";

/**
 * 検索前の地図に描く実際の道のり（道路または線路）を取得する。
 * - 入力が落ち着いてから（0.6秒後）取得する
 * - 同じ組み合わせは再取得しない（タブを開いている間は sessionStorage にも残す。
 *   さらに応答はブラウザのキャッシュとサーバーのメモリにも残る）
 * - 道路の形は時刻で変わらないので、車は時刻をキーに含めない。電車は選んだ出発時刻で調べる
 * 読み込み中は loading: true。取得できなかった場合（経路なし・失敗）は preview: null, loading: false。
 * 地図は道のりが届くまで出発地・目的地のピンだけを表示する（直線は描かない）。
 * 一時的な失敗（時間切れ・通信失敗・サーバーエラー・混雑）は少し待って取り直す。
 * 「経路なし」はこのページを開いている間だけ覚え、sessionStorage には残さない（再読み込みで取り直す）。
 */

const STORE_KEY = "hikage:preview";
const MAX_STORED = 30;
const DEBOUNCE_MS = 600;
const TIMEOUT_MS = 20_000;
/** 一時的な失敗のあと、取り直すまでの待ち時間（ミリ秒）。この回数だけ取り直す */
const RETRY_DELAYS_MS = [2_000, 6_000];

const memory = new Map<string, JourneyPreview | null>();
let loadedFromStore = false;

function loadStore() {
  if (loadedFromStore) return;
  loadedFromStore = true;
  try {
    const raw = sessionStorage.getItem(STORE_KEY);
    const list = raw ? (JSON.parse(raw) as [string, JourneyPreview | null][]) : [];
    for (const [k, v] of list) if (v) memory.set(k, v);
  } catch {
    // 読めなければ使わない
  }
}

function remember(key: string, value: JourneyPreview | null) {
  memory.set(key, value);
  while (memory.size > MAX_STORED) memory.delete(memory.keys().next().value!);
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify([...memory].filter(([, v]) => v !== null)));
  } catch {
    // 容量超過・プライベートモードではメモリ上だけで持つ
  }
}

const usesTimetable = (mode: TransportMode) => mode === "train" || mode === "bus";

export function previewQuery(o: Place, d: Place, mode: TransportMode, departure: string): string {
  const q = new URLSearchParams({
    olat: o.lat.toFixed(5),
    olon: o.lon.toFixed(5),
    dlat: d.lat.toFixed(5),
    dlon: d.lon.toFixed(5),
    m: mode,
    // 車は時刻に関係なく同じ形なので、キャッシュが効くよう時刻を固定値（日付だけ）にする
    t: usesTimetable(mode) ? departure : `${departure.slice(0, 10)}T12:00`,
  });
  return q.toString();
}

/**
 * @param departure 出発日時（"YYYY-MM-DDTHH:mm"）。電車の経路はこの時刻で調べる
 */
export function usePreviewRoute(origin: Place | null, destination: Place | null, mode: TransportMode, departure: string, enabled = true) {
  const query = enabled && origin && destination ? previewQuery(origin, destination, mode, departure) : null;
  // 車は日付が変わっても同じ形なので、覚えておくキーからは日付も外す
  const key = query && !usesTimetable(mode) ? query.replace(/&t=[^&]*/, "") : query;
  const [state, setState] = useState<{ key: string; preview: JourneyPreview | null } | null>(null);
  const settle = (preview: JourneyPreview | null) => setState({ key: key!, preview });

  useEffect(() => {
    if (!query || !key) return;
    loadStore();
    const known = memory.has(key);
    const ctrl = new AbortController();
    // 覚えている区間はすぐ（待ち時間なしで）表示する
    const timer = setTimeout(async () => {
      if (memory.has(key)) {
        settle(memory.get(key) ?? null);
        return;
      }
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetchWithTimeout(`/api/v1/journeys/preview?${query}`, { signal: ctrl.signal, timeoutMs: TIMEOUT_MS });
          // 経路が無い・入力エラーは答えが変わらないので覚える。それ以外（5xx・混雑）は取り直す
          if (res.ok || res.status === 400 || res.status === 404) {
            const preview = res.ok ? ((await res.json()) as JourneyPreview) : null;
            remember(key, preview);
            settle(preview);
            return;
          }
        } catch {
          // 時間切れ・通信失敗は取り直す。入力が変わって中断された場合はやめる
        }
        if (ctrl.signal.aborted) return;
        if (attempt >= RETRY_DELAYS_MS.length) return settle(null); // 取り直しても取れない
        const ok = await new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(true), RETRY_DELAYS_MS[attempt]);
          ctrl.signal.addEventListener("abort", () => (clearTimeout(t), resolve(false)), { once: true });
        });
        if (!ok) return;
      }
    }, known ? 0 : DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
    // query が同じなら origin / destination / mode / departure も同じ
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  if (!key) return { preview: null, loading: false };
  return state?.key === key ? { preview: state.preview, loading: false } : { preview: null, loading: true };
}
