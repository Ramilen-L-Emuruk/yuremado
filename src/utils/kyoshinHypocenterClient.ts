/**
 * 揺れ検知からの震源推定の Web Worker（`workers/kyoshinHypocenter.worker.ts`）を主スレッドから動かす代理。
 *
 * - 深さの手がかりの表（`public/data/kyoshin-depth-prior.json`）を取り、届いたら Worker へ渡す。届くまで Worker は解かない
 * - 揺れ検知の結果（`useKyoshinDetectorV2` の `onResult`）を 1 秒ごとに受け取り、値を写して Worker へ送る
 *   （受け取った値は学び直しの係なども読むので、転送して手元から消さない）
 * - Worker を作れない環境では何もしない（画面と同じスレッドで数百ミリ秒の格子探索を回すと、揺れの最中に画面が止まるため）
 */
import { fetchJsonWithTimeout } from './fetchJson'
import { log } from './logger'
import type { DepthPriorTable } from './kyoshinDepthPrior'
import type { HypoDetectionInput, HypocenterEstimate } from './kyoshinHypocenterTracker'
import type { HypoWorkerRequest, HypoWorkerResponse } from './kyoshinHypocenterWorkerHost'

const DATA_URL = `${import.meta.env.BASE_URL}data/kyoshin-depth-prior.json`

export interface HypoWorkerLike {
  postMessage(msg: HypoWorkerRequest, transfer?: Transferable[]): void
  terminate(): void
  onmessage: ((ev: { data: HypoWorkerResponse }) => void) | null
  onerror: ((ev: unknown) => void) | null
}

export interface HypocenterClient {
  push(ms: number, values: Int8Array, sitesKey: string, sites: [number, number][], detections: readonly HypoDetectionInput[], silent: boolean): void
  /** 時間軸が変わった（リプレイの開始・停止）。Worker の係を捨てさせる */
  reset(): void
  dispose(): void
}

export interface HypocenterClientOptions {
  createWorker: () => HypoWorkerLike
  loadPrior?: () => Promise<DepthPriorTable>
  onEstimates: (ms: number, estimates: HypocenterEstimate[]) => void
}

const defaultLoadPrior = () => fetchJsonWithTimeout<DepthPriorTable>(DATA_URL, 'kyoshin-depth-prior', { trackStatus: false })

export function createHypocenterClient(opts: HypocenterClientOptions): HypocenterClient {
  let worker: HypoWorkerLike | null = null
  try {
    worker = opts.createWorker()
  } catch (err) {
    log.warn('[kyoshinHypocenter] Web Worker を作れないので、震源の推定を止めます:', err)
  }
  let disposed = false
  let sentSitesKey: string | null = null
  let errorLogged = false
  if (worker) {
    worker.onmessage = (ev) => {
      if (disposed) return
      const m = ev.data
      if (m.type === 'estimates') opts.onEstimates(m.ms, m.estimates)
      else if (!errorLogged) {
        errorLogged = true
        log.error(`[kyoshinHypocenter] 震源の推定が例外を投げました（以後は初めの 1 回だけ残す）: ${m.message}`)
      }
    }
    worker.onerror = (ev) => {
      log.error('[kyoshinHypocenter] 震源の推定の Web Worker が止まりました:', ev)
      worker?.terminate()
      worker = null
    }
    ;(opts.loadPrior ?? defaultLoadPrior)()
      .then((table) => { if (!disposed) worker?.postMessage({ type: 'prior', table }) })
      .catch((err) => log.error('[kyoshinHypocenter] 深さの手がかりの表を取れないので、震源を推定できません:', err))
  }
  return {
    push(ms, values, sitesKey, sites, detections, silent) {
      if (!worker || disposed) return
      const copy = Int8Array.from(values)
      const withSites = sitesKey !== sentSitesKey
      sentSitesKey = sitesKey
      worker.postMessage({
        type: 'frame', ms, values: copy, sitesKey, sites: withSites ? sites : null,
        detections: detections.map(d => ({ id: d.id, memberKeys: d.memberKeys })), silent,
      }, [copy.buffer])
    },
    reset() {
      if (!worker || disposed) return
      worker.postMessage({ type: 'reset' })
    },
    dispose() {
      disposed = true
      worker?.terminate()
      worker = null
    },
  }
}
