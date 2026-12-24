/**
 * 揺れ検知からの震源推定を動かす Web Worker。中身は `utils/kyoshinHypocenterWorkerHost.ts`。
 * 主スレッド側は `utils/kyoshinHypocenterClient.ts` がこれを立てる。
 */
import { attachHypoWorkerHost, type HypoWorkerRequest, type HypoWorkerResponse } from '../utils/kyoshinHypocenterWorkerHost'

const scope = self as unknown as {
  postMessage(msg: HypoWorkerResponse): void
  onmessage: ((ev: MessageEvent<HypoWorkerRequest>) => void) | null
}

attachHypoWorkerHost({
  postMessage: (msg) => scope.postMessage(msg),
  setMessageHandler: (fn) => {
    scope.onmessage = (ev) => fn(ev.data)
  },
})
