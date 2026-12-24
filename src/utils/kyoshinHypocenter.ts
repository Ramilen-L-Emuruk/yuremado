/**
 * 揺れ検知の束から震源（震央・深さ・発生時刻）を解く部品。地図や画面から切り離した純粋な関数だけを置く。
 *
 * **入力は 1 秒ごとの計測震度で、P 波の時刻は無い。** 観測点ごとの「揺れ始め」（揺れ検知に加わった秒か、
 * 平常の値から 1 段上がった瞬間を 1 秒の間で補ったもの）を P 波の着いた時刻とみなし、JMA2001 の P 波の
 * 走時（`travelTimeSec`）で格子を探す。揺れ始めは 1 秒刻みで、上がりきるまで遅れるので、走時との差は
 * `ONSET_SLACK_SEC` の幅までは咎めない。
 *
 * 解き方（どれも `estimateHypocenter` の中）:
 * 1. 最初に揺れた点を中心に、0.2 度刻み・8 つの深さの粗い格子を探す
 * 2. 深さの手がかり（その場所で過去 5 年に起きた地震の深さの分位点。`kyoshinDepthPrior.ts`）があれば、
 *    その深さだけで 0.05 度刻みに探し直す。無ければ見つけた深さの前後で探し直す
 * 3. 同じ深さで 0.01 度刻みに磨く
 * 4. 当てはまりがほぼ同じ解のあいだで、S 波の届く時刻がどれだけ動くか（`uncSec`）を見積もる
 *
 * 当てはまりは「揺れ始めとのずれ（外れ値の 25% を除いた二乗平均）」に、「揺れが着いているはずなのに
 * 揺れていない近くの点」の数（`neg`）を重みつきで足したもの。
 *
 * 画面に出してよいかは `passesHypoGate` が決める（門の値の根拠は docs/spec/kyoshin-detection-v3-design.md）。
 */
import { travelTimeSec, TT_MAX_DISTANCE_KM } from './travelTime'
import { haversineKm } from './geo'

/** 揺れ始めの 1 点。`tSec` は秒（どこを 0 にしても構わないが、同じ推定の中ではそろえる） */
export interface HypoOnset {
  lat: number
  lng: number
  tSec: number
}

/** 揺れていない観測点 */
export interface HypoPoint {
  lat: number
  lng: number
}

/** 解。`originSec` は `HypoOnset.tSec` と同じ尺度の発生時刻（`HYPO_ORIGIN_BIAS_SEC` はまだ差し引いていない） */
export interface HypoSolution {
  lat: number
  lng: number
  depthKm: number
  originSec: number
  /** 揺れ始めとのずれの二乗平均（秒）。点が 12 以上なら、ずれの大きい 25% を除いて数える */
  rmsSec: number
  /** 使った揺れ始めの数 */
  n: number
  /** 揺れが着いているはずなのに揺れていない近くの点の数 */
  neg: number
  /** 当てはまりがほぼ同じ解のあいだで、震央と周り 60 km の 8 点の S 波の届く時刻が動く幅の最大（秒） */
  uncSec: number
}

/** 深さの手がかり。その場所で候補にする深さ（km）を返す。手がかりが無ければ null */
export type DepthPriorLookup = (lat: number, lng: number) => readonly number[] | null

/** 推定に使う揺れ始めの上限（早い順）。格子探索の手間がこれに比例する */
export const HYPO_MAX_ONSETS = 60
/** 推定を始める揺れ始めの下限 */
export const HYPO_MIN_ONSETS = 3
/** 揺れ始めと走時の差を咎めない幅（秒）。揺れ始めは 1 秒刻みで、上がりきるまで遅れる */
export const ONSET_SLACK_SEC: readonly [number, number] = [-0.5, 1.5]
/** 「着いているはずなのに揺れていない点」1 つあたりの重み（秒） */
export const NEG_WEIGHT = 0.3
/** 揺れていない点を数える範囲。加わった点の震央距離の中央値にこれを掛けた距離まで */
const NEG_FOOTPRINT = 0.7
/** 揺れていない点を「着いているはず」とみなすのは、届く予想からこの秒数を過ぎてから */
const NEG_ARRIVED_MARGIN_SEC = 2
/** ずれの大きい揺れ始めを除く割合と、除く処理を始める点数・除いた後に残す下限 */
const TRIM_FRACTION = 0.25
const TRIM_MIN_ONSETS = 12
const TRIM_KEEP_MIN = 8
/** 粗い格子で探す深さ（km） */
const COARSE_DEPTHS_KM = [10, 30, 50, 80, 120, 200, 300, 450] as const
/** ぶれの見積もりに数える解の、当てはまりの差の上限 */
const UNC_COST_MARGIN = 0.15
/** ぶれを見る周りの点の距離（km） */
const UNC_REF_KM = 60

/**
 * 揺れ始めの組から震源を解く。揺れ始めが `HYPO_MIN_ONSETS` 未満か、走時表の外にしか解が無ければ null。
 * `onsets` は早い順に並べ、`HYPO_MAX_ONSETS` 以下に切っておく（ここでは並べ替えない）。
 * `nowSec` はいまの時刻（`tSec` と同じ尺度）で、揺れていない点が「着いているはず」かを決めるのに使う。
 */
export function estimateHypocenter(
  onsets: readonly HypoOnset[],
  silent: readonly HypoPoint[],
  nowSec: number,
  depthPrior: DepthPriorLookup | null,
): HypoSolution | null {
  if (onsets.length < HYPO_MIN_ONSETS) return null
  const n = onsets.length
  const c0 = onsets[0]
  const seen: HypoSolution[] = []
  const dist = new Float64Array(n)
  const tt = new Float64Array(n)
  const t0s = new Float64Array(n)

  const evalAt = (lat: number, lng: number, depthKm: number): HypoSolution | null => {
    for (let k = 0; k < n; k++) {
      const o = onsets[k]
      const d = haversineKm(lat, lng, o.lat, o.lng)
      if (d > TT_MAX_DISTANCE_KM) return null
      const t = travelTimeSec('P', d, depthKm)
      if (!Number.isFinite(t)) return null
      dist[k] = d
      tt[k] = t
      t0s[k] = o.tSec - t
    }
    const sorted = Float64Array.from(t0s).sort()
    const origin = sorted[Math.floor(n / 2)]
    const sq = new Float64Array(n)
    let ss = 0
    for (let k = 0; k < n; k++) {
      const r = onsets[k].tSec - (origin + tt[k])
      const e = r < ONSET_SLACK_SEC[0] ? r - ONSET_SLACK_SEC[0] : r > ONSET_SLACK_SEC[1] ? r - ONSET_SLACK_SEC[1] : 0
      sq[k] = e * e
      ss += e * e
    }
    const md = Float64Array.from(dist).sort()
    const foot = md[Math.floor(n / 2)] * NEG_FOOTPRINT
    let neg = 0
    for (const s of silent) {
      const d = haversineKm(lat, lng, s.lat, s.lng)
      if (d > foot) continue
      const t = travelTimeSec('P', d, depthKm)
      if (Number.isFinite(t) && origin + t < nowSec - NEG_ARRIVED_MARGIN_SEC) neg++
    }
    let rmsSec: number
    if (n >= TRIM_MIN_ONSETS) {
      sq.sort()
      const keep = Math.max(TRIM_KEEP_MIN, Math.floor(n * (1 - TRIM_FRACTION)))
      let s2 = 0
      for (let k = 0; k < keep; k++) s2 += sq[k]
      rmsSec = Math.sqrt(s2 / keep)
    } else rmsSec = Math.sqrt(ss / n)
    const sol: HypoSolution = { lat, lng, depthKm, originSec: origin, rmsSec, n, neg, uncSec: 0 }
    seen.push(sol)
    return sol
  }
  const cost = (e: HypoSolution) => e.rmsSec + e.neg * NEG_WEIGHT
  const better = (e: HypoSolution | null, b: HypoSolution | null): boolean => e !== null && (b === null || cost(e) < cost(b))

  let best: HypoSolution | null = null
  for (let i = -10; i <= 10; i++) for (let j = -12; j <= 12; j++) for (const d of COARSE_DEPTHS_KM) {
    const e = evalAt(c0.lat + i * 0.2, c0.lng + j * 0.2, d)
    if (better(e, best)) best = e
  }
  if (!best) return null

  const prior = depthPrior?.(best.lat, best.lng) ?? null
  if (prior && prior.length > 0) {
    const c = best
    let bp: HypoSolution | null = null
    for (let i = -8; i <= 8; i++) for (let j = -10; j <= 10; j++) for (const d of prior) {
      const e = evalAt(c.lat + i * 0.05, c.lng + j * 0.05, d)
      if (better(e, bp)) bp = e
    }
    if (bp) return polish(bp)
  }
  const b0 = best
  for (let i = -5; i <= 5; i++) for (let j = -6; j <= 6; j++) for (const f of [0.6, 0.8, 1, 1.25, 1.5]) {
    const e = evalAt(b0.lat + i * 0.05, b0.lng + j * 0.05, Math.max(0, b0.depthKm * f))
    if (better(e, best)) best = e
  }
  return polish(best ?? b0)

  function polish(e0: HypoSolution): HypoSolution {
    let b = e0
    for (let i = -5; i <= 5; i++) for (let j = -6; j <= 6; j++) {
      const e = evalAt(e0.lat + i * 0.01, e0.lng + j * 0.01, e0.depthKm)
      if (e && cost(e) < cost(b)) b = e
    }
    return { ...b, uncSec: arrivalSpread(b, seen, cost) }
  }
}

/** 当てはまりがほぼ同じ解のあいだで、震央と周り `UNC_REF_KM` の 8 点の S 波の届く時刻が動く幅の最大 */
function arrivalSpread(b: HypoSolution, seen: readonly HypoSolution[], cost: (e: HypoSolution) => number): number {
  const refs: [number, number][] = [[b.lat, b.lng]]
  const kmLat = UNC_REF_KM / 111
  const kmLng = UNC_REF_KM / (111 * Math.cos((b.lat * Math.PI) / 180))
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4
    refs.push([b.lat + kmLat * Math.cos(a), b.lng + kmLng * Math.sin(a)])
  }
  const sAt = (e: HypoSolution, r: [number, number]) => {
    const d = haversineKm(e.lat, e.lng, r[0], r[1])
    return d > TT_MAX_DISTANCE_KM ? NaN : e.originSec + travelTimeSec('S', d, e.depthKm)
  }
  const base = refs.map(r => sAt(b, r))
  const lim = cost(b) + UNC_COST_MARGIN
  let unc = 0
  for (const e of seen) {
    if (cost(e) > lim) continue
    for (let k = 0; k < refs.length; k++) {
      const v = Math.abs(sAt(e, refs[k]) - base[k])
      if (Number.isFinite(v) && v > unc) unc = v
    }
  }
  return unc
}

/**
 * 画面に出してよいかの門。評価台の学習用の窓（2026-05〜07・速報の出なかった地震）だけで選んだ値。
 * 選ぶのに使っていない窓での当たりの割合は docs/spec/kyoshin-detection-v3-design.md。
 */
export const HYPO_GATE = {
  /** 揺れ始めの数の下限 */
  minOnsets: 20,
  /** ずれの二乗平均（外れ値の 25% を除く）の上限（秒） */
  maxRmsSec: 0.3,
  /** 揺れが着いているはずなのに揺れていない点の上限 */
  maxNeg: 0,
  /** 続けて何回の解が `stableKm` の中に収まるか */
  stableCount: 3,
  stableKm: 8,
  /** S 波の届く時刻のぶれの上限（秒） */
  maxUncSec: 3,
} as const

/**
 * 解いた発生時刻から差し引く秒。揺れ始めは上がりきるまで遅れるので、解く発生時刻はいつも遅めに出る。
 * 学習用の窓で、S 波の届く時刻が一番よく当たる値（0・0.5・1・1.5 秒から選んだ）
 */
export const HYPO_ORIGIN_BIAS_SEC = 1.0

/** 直近の解の並び（古い順）の最後が門を通るか */
export function passesHypoGate(history: readonly HypoSolution[]): boolean {
  const g = HYPO_GATE
  if (history.length < g.stableCount) return false
  const s = history[history.length - 1]
  if (s.n < g.minOnsets || s.rmsSec > g.maxRmsSec || s.neg > g.maxNeg || s.uncSec > g.maxUncSec) return false
  const tail = history.slice(history.length - g.stableCount)
  for (const a of tail) for (const b of tail) if (haversineKm(a.lat, a.lng, b.lat, b.lng) > g.stableKm) return false
  return true
}
