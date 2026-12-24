/**
 * 揺れ検知の束ごとに、1 秒ごとのフレームから揺れ始めを拾い、震源を解き直して門を通った解を返す係。
 * 先の答え（震源リスト）は一切見ない。ライブ・リプレイ・評価台（`scripts/bench-kyoshin-hypocenter.ts`）が同じこれを通る。
 *
 * - **平常の値**: 束ができた瞬間に、その前 `BASE_FROM_SEC`〜`BASE_TO_SEC` 秒のフレームの 90 パーセンタイルを観測点ごとに取る
 * - **揺れ始め**: 束ができる `ONSET_LOOKBACK_SEC` 秒前から、平常の値より `ONSET_DELTA` 上がった瞬間を、前の秒との間で補って拾う。
 *   束に加わった秒の `ONSET_LOOKBACK_SEC` 秒前までに拾えていればそれを、無ければ加わった秒を使う
 * - **揺れていない点**: 最初に揺れた点から `SILENT_RADIUS_KM` 以内で、束に加わらず揺れ始めも無い点（1 つおきに間引く）
 * - **解き直す時**: 揺れ始めの数が変わったか、前に解いてから `RESOLVE_INTERVAL_SEC` 秒たったとき。束ができてから
 *   `ESTIMATE_WINDOW_SEC` 秒を過ぎたら解き直さない
 * - **出す解**: 束ごとに、初めて門を通った解で固定する（評価台が当たりを数えたのはこの解）。S 波の円が検知の広がりを
 *   越えたら出さない（`SPREAD_MARGIN_KM`）
 *
 * 1 回解くのに数千の格子点を数えるので、画面と同じスレッドでは回さない（`kyoshinHypocenter.worker.ts`）。
 */
import { estimateHypocenter, HYPO_MAX_ONSETS, HYPO_ORIGIN_BIAS_SEC, passesHypoGate, type DepthPriorLookup, type HypoOnset, type HypoPoint, type HypoSolution } from './kyoshinHypocenter'
import { computeSiteKeys, indexToValue } from './kyoshinSiteKeys'
import { haversineKm } from './geo'
import { reachRadiusKm } from './travelTime'

/** 推定に渡す 1 秒ぶん。`values` は観測点ごとの計測震度インデックス（負は欠測） */
export interface HypoFrame {
  ms: number
  values: Int8Array
}

/** 推定に渡す束。`memberKeys` は `computeSiteKeys` の鍵（加わった順） */
export interface HypoDetectionInput {
  id: string
  memberKeys: readonly string[]
}

/** 門を通った推定。`originMs` は `HYPO_ORIGIN_BIAS_SEC` を差し引いた発生時刻（フレームと同じデータ時刻） */
export interface HypocenterEstimate {
  detectionId: string
  lat: number
  lng: number
  depthKm: number
  originMs: number
  /** 使った揺れ始めの数 */
  stations: number
  rmsSec: number
  uncSec: number
  /** この解を出したフレーム（束ができてから初めて門を通ったフレーム）のデータ時刻 */
  estimatedAtMs: number
}

/** 評価台が門の手前の解まで見るための記録（ライブでは使わない） */
export interface HypoStep {
  detectionId: string
  atMs: number
  solution: HypoSolution
  passed: boolean
}

export const BASE_FROM_SEC = 40
export const BASE_TO_SEC = 10
export const ONSET_LOOKBACK_SEC = 10
export const ONSET_DELTA = 1.0
export const SILENT_RADIUS_KM = 150
export const RESOLVE_INTERVAL_SEC = 3
export const ESTIMATE_WINDOW_SEC = 40
/**
 * 推定を出し続けるのは、S 波の円が「束に加わった点のうち震央からいちばん遠い点」にこの余白を足した距離を越えるまで
 * （2026-12-25 ユーザー選択「検知の広がりで決める (Recommended)」。余白の 30 km は案）。揺れが広がる間は残り、小さな地震は早く消える
 */
export const SPREAD_MARGIN_KM = 30
/** 平常の値を取るのに要る値の数の下限 */
const BASE_MIN_SAMPLES = 5
/** 持っておくフレームの秒数 */
const HISTORY_SEC = BASE_FROM_SEC + 4

interface DetState {
  createdSec: number
  base: Float64Array
  onsetAt: Float64Array
  prevVal: Float64Array
  /** `prevVal` を拾った秒 */
  prevT: Float64Array
  join: Map<number, number>
  lastN: number
  lastT: number
  history: HypoSolution[]
  shown: HypocenterEstimate | null
  /** S 波の円が検知の広がりを越えたので、もう出さない */
  expired: boolean
}

export interface HypocenterTracker {
  /**
   * 1 秒ぶんを進め、いま門を通っている推定を返す。`onStep` を渡すと、解いたたびに呼ぶ。
   * `solve` が偽なら、揺れ始めと加わった秒だけを拾い、解き直さない（溜まったフレームを追いつかせるとき）。
   * 揺れ始めが増えていれば、次に `solve` が真の秒で解く
   */
  push(frame: HypoFrame, detections: readonly HypoDetectionInput[], onStep?: (s: HypoStep) => void, solve?: boolean): HypocenterEstimate[]
}

/**
 * 観測点の並び（`sites` の順がフレームの `values` の順）ごとに 1 つ作る。並びが変わったら作り直す。
 */
export function createHypocenterTracker(sites: readonly [number, number][], depthPrior: DepthPriorLookup | null): HypocenterTracker {
  const nS = sites.length
  const keyIdx = new Map<string, number>(computeSiteKeys(sites as [number, number][]).map((k, i) => [k, i]))
  const histT: number[] = []
  const histV: Int8Array[] = []
  const states = new Map<string, DetState>()

  const val = (idx: number) => (idx < 0 ? NaN : indexToValue(idx))

  function makeState(nowSec: number): DetState {
    const base = new Float64Array(nS).fill(NaN)
    const from = nowSec - BASE_FROM_SEC
    const to = nowSec - BASE_TO_SEC
    const pre: Int8Array[] = []
    for (let k = 0; k < histT.length; k++) if (histT[k] >= from && histT[k] <= to) pre.push(histV[k])
    const vs: number[] = []
    for (let i = 0; i < nS; i++) {
      vs.length = 0
      for (const f of pre) {
        const v = val(f[i])
        if (Number.isFinite(v)) vs.push(v)
      }
      if (vs.length >= BASE_MIN_SAMPLES) {
        vs.sort((a, b) => a - b)
        base[i] = vs[Math.floor(vs.length * 0.9)]
      }
    }
    const s: DetState = {
      createdSec: nowSec,
      base,
      onsetAt: new Float64Array(nS).fill(NaN),
      prevVal: new Float64Array(nS).fill(NaN),
      prevT: new Float64Array(nS).fill(NaN),
      join: new Map(),
      lastN: 0,
      lastT: -Infinity,
      history: [],
      shown: null,
      expired: false,
    }
    // 束ができる前の揺れ始めを、持っているフレームから拾い直す
    for (let k = 0; k < histT.length; k++) if (histT[k] >= nowSec - ONSET_LOOKBACK_SEC) scanOnsets(s, histT[k], histV[k])
    return s
  }

  function scanOnsets(s: DetState, tSec: number, values: Int8Array): void {
    for (let i = 0; i < nS; i++) {
      const v = val(values[i])
      const b = s.base[i]
      if (!Number.isFinite(v) || !Number.isFinite(b)) continue
      if (Number.isNaN(s.onsetAt[i]) && v >= b + ONSET_DELTA) {
        const thr = b + ONSET_DELTA
        const pv = s.prevVal[i]
        // 補うのは前の値がちょうど 1 秒前のときだけ（欠測やフレームの抜けを挟んだら、この秒を揺れ始めにする）
        const contiguous = Math.abs(tSec - s.prevT[i] - 1) < 0.01
        s.onsetAt[i] = contiguous && Number.isFinite(pv) && pv < thr && v > pv ? tSec - 1 + (thr - pv) / (v - pv) : tSec
      }
      s.prevVal[i] = v
      s.prevT[i] = tSec
    }
  }

  function step(id: string, s: DetState, members: readonly string[], frameMs: number, tSec: number, onStep: ((st: HypoStep) => void) | undefined, solve: boolean): void {
    for (const k of members) {
      const i = keyIdx.get(k)
      if (i !== undefined && !s.join.has(i)) s.join.set(i, tSec)
    }
    if (!solve || tSec > s.createdSec + ESTIMATE_WINDOW_SEC) return
    const cl: (HypoOnset & { i: number })[] = []
    for (const [i, j] of s.join) {
      const o = s.onsetAt[i]
      const t = !Number.isNaN(o) && o <= j && o >= j - ONSET_LOOKBACK_SEC ? o : j
      cl.push({ i, lat: sites[i][0], lng: sites[i][1], tSec: t })
    }
    cl.sort((a, b) => a.tSec - b.tSec)
    if (cl.length > HYPO_MAX_ONSETS) cl.length = HYPO_MAX_ONSETS
    if (cl.length === s.lastN && tSec - s.lastT < RESOLVE_INTERVAL_SEC) return
    const c0 = cl[0]
    if (!c0) return
    const silent: HypoPoint[] = []
    let parity = 0
    for (let i = 0; i < nS; i++) {
      if (s.join.has(i) || !Number.isFinite(s.base[i]) || !Number.isNaN(s.onsetAt[i])) continue
      if (haversineKm(sites[i][0], sites[i][1], c0.lat, c0.lng) > SILENT_RADIUS_KM) continue
      if (parity++ % 2 === 0) silent.push({ lat: sites[i][0], lng: sites[i][1] })
    }
    s.lastN = cl.length
    s.lastT = tSec
    const sol = estimateHypocenter(cl, silent, tSec, depthPrior)
    if (!sol) return
    s.history.push(sol)
    if (s.history.length > 3) s.history.shift()
    const passed = passesHypoGate(s.history)
    onStep?.({ detectionId: id, atMs: frameMs, solution: sol, passed })
    // **初めて門を通った解で固定する。** 評価台が当たりを数えたのはこの解で、後の解は測っていない
    if (!passed || s.shown) return
    s.shown = {
      detectionId: id,
      lat: sol.lat,
      lng: sol.lng,
      depthKm: sol.depthKm,
      originMs: (sol.originSec - HYPO_ORIGIN_BIAS_SEC) * 1000,
      stations: sol.n,
      rmsSec: sol.rmsSec,
      uncSec: sol.uncSec,
      estimatedAtMs: frameMs,
    }
  }

  /** S 波の円が、束に加わった点のうち震央からいちばん遠い点に `SPREAD_MARGIN_KM` を足した距離を越えたか */
  function sWavePassedSpread(s: DetState, e: HypocenterEstimate, tSec: number): boolean {
    let far = 0
    for (const i of s.join.keys()) {
      const d = haversineKm(e.lat, e.lng, sites[i][0], sites[i][1])
      if (d > far) far = d
    }
    return reachRadiusKm('S', tSec - e.originMs / 1000, e.depthKm) > far + SPREAD_MARGIN_KM
  }

  return {
    push(frame, detections, onStep, solve = true) {
      if (frame.values.length !== nS) throw new Error(`震源推定: フレームの点数 ${frame.values.length} が観測点の数 ${nS} と違います`)
      const tSec = frame.ms / 1000
      const live = new Set<string>()
      for (const d of detections) {
        live.add(d.id)
        if (!states.has(d.id)) states.set(d.id, makeState(tSec))
      }
      for (const id of [...states.keys()]) if (!live.has(id)) states.delete(id)
      histT.push(tSec)
      histV.push(frame.values)
      while (histT.length > 0 && histT[0] < tSec - HISTORY_SEC) {
        histT.shift()
        histV.shift()
      }
      const out: HypocenterEstimate[] = []
      for (const d of detections) {
        const s = states.get(d.id)!
        scanOnsets(s, tSec, frame.values)
        step(d.id, s, d.memberKeys, frame.ms, tSec, onStep, solve)
        if (s.shown && !s.expired && sWavePassedSpread(s, s.shown, tSec)) s.expired = true
        if (s.shown && !s.expired) out.push(s.shown)
      }
      return out
    },
  }
}
