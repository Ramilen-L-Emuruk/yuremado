/**
 * 揺れ検知からの震源推定（`kyoshinHypocenterTracker.ts`）を Web Worker の中で動かす受け口と、伝言の形。
 *
 * 1 回解くのに数百ミリ秒かかることがあるので、揺れ検知の Worker（`kyoshinEnsembleWorkerHost.ts`）とは分ける ——
 * 同じ Worker で解くと、その間は検知そのものが遅れる。
 *
 * **溜まったら最後の 1 秒だけ解く。** 届いたフレームは受け取った順に積み、次の区切りでまとめて進める。そのうち
 * 最後の 1 秒だけで解き直し、手前の秒は揺れ始めと加わった秒を拾うだけにする（助走や取り直しで数十秒ぶんが一度に
 * 届いても、解く回数は 1 回で済む）。
 *
 * **作り直し。** 観測点の並び（`sitesKey`）が変わったとき、データ時刻が巻き戻ったとき（リプレイの開始・移動・停止）は
 * 係を作り直す。主スレッドは並びが変わった最初のフレームに `sites` を添える。
 */
import { createHypocenterTracker, type HypoDetectionInput, type HypocenterEstimate, type HypocenterTracker } from './kyoshinHypocenterTracker'
import { depthPriorLookup, type DepthPriorTable } from './kyoshinDepthPrior'
import type { DepthPriorLookup } from './kyoshinHypocenter'

/** 主スレッド → Worker */
export type HypoWorkerRequest =
  | { type: 'prior'; table: DepthPriorTable }
  /** 時間軸が変わった（リプレイの開始・停止）。束の id は振り直されるので、持っている係を捨てる */
  | { type: 'reset' }
  /** `values` は `Int8Array` で転送する。`sites` は並びが変わった最初のフレームにだけ添える */
  | { type: 'frame'; ms: number; values: Int8Array; sitesKey: string; sites: [number, number][] | null; detections: HypoDetectionInput[]; silent: boolean }

/** Worker → 主スレッド */
export type HypoWorkerResponse =
  | { type: 'estimates'; ms: number; sitesKey: string; estimates: HypocenterEstimate[] }
  | { type: 'error'; ms: number; message: string }

export interface HypoWorkerPort {
  postMessage(msg: HypoWorkerResponse): void
  setMessageHandler(fn: (msg: HypoWorkerRequest) => void): void
}

export interface HypoWorkerHostOptions {
  schedule?: (fn: () => void) => void
}

type FrameMsg = Extract<HypoWorkerRequest, { type: 'frame' }>

export function attachHypoWorkerHost(port: HypoWorkerPort, opts: HypoWorkerHostOptions = {}): void {
  const schedule = opts.schedule ?? ((fn: () => void) => { setTimeout(fn, 0) })
  let prior: DepthPriorLookup | null = null
  let tracker: HypocenterTracker | null = null
  let trackerKey: string | null = null
  let sites: [number, number][] | null = null
  let sitesKey: string | null = null
  let lastMs = -Infinity
  let queue: FrameMsg[] = []
  let scheduled = false

  const drain = (): void => {
    scheduled = false
    const batch = queue
    queue = []
    batch.forEach((f, k) => {
      try {
        if (f.sites) { sites = f.sites; sitesKey = f.sitesKey }
        if (!prior || !sites || sitesKey !== f.sitesKey) return
        if (tracker === null || trackerKey !== f.sitesKey || f.ms <= lastMs) {
          tracker = createHypocenterTracker(sites, prior)
          trackerKey = f.sitesKey
        }
        lastMs = f.ms
        const last = k === batch.length - 1
        const estimates = tracker.push({ ms: f.ms, values: f.values }, f.detections, undefined, last)
        if (last && !f.silent) port.postMessage({ type: 'estimates', ms: f.ms, sitesKey: f.sitesKey, estimates })
      } catch (err) {
        tracker = null
        port.postMessage({ type: 'error', ms: f.ms, message: err instanceof Error ? err.message : String(err) })
      }
    })
  }

  port.setMessageHandler((msg) => {
    if (msg.type === 'prior') {
      try {
        prior = depthPriorLookup(msg.table)
      } catch (err) {
        port.postMessage({ type: 'error', ms: NaN, message: err instanceof Error ? err.message : String(err) })
      }
      tracker = null
      return
    }
    if (msg.type === 'reset') {
      // 積んだフレームも前の時間軸のもの
      queue = []
      tracker = null
      lastMs = -Infinity
      return
    }
    queue.push(msg)
    if (!scheduled) {
      scheduled = true
      schedule(drain)
    }
  })
}
