import { describe, expect, it } from 'vitest'
import { createHypocenterTracker, type HypoStep } from './kyoshinHypocenterTracker'
import { attachHypoWorkerHost, type HypoWorkerRequest, type HypoWorkerResponse } from './kyoshinHypocenterWorkerHost'
import { buildDepthPriorTable, depthPriorLookup } from './kyoshinDepthPrior'
import { computeSiteKeys } from './kyoshinSiteKeys'
import { travelTimeSec } from './travelTime'
import { haversineKm } from './geo'

const SRC = { lat: 36.1, lng: 140.2, depthKm: 40 }
/** 地震の発生（秒）。その前の 40 秒は平常 */
const ORIGIN = 50
const T0_MS = 1_800_000_000_000

const SITES: [number, number][] = []
for (let i = 0; i < 6; i++) for (let j = 0; j < 6; j++) SITES.push([SRC.lat - 0.75 + i * 0.3, SRC.lng - 0.75 + j * 0.3])
const KEYS = computeSiteKeys(SITES)
const ARRIVAL = SITES.map(([lat, lng]) => ORIGIN + travelTimeSec('P', haversineKm(SRC.lat, SRC.lng, lat, lng), SRC.depthKm))
const TABLE = buildDepthPriorTable(Array.from({ length: 20 }, () => ({ lat: SRC.lat, lng: SRC.lng, depthKm: SRC.depthKm })), 2020, 2024)

/** t 秒のフレーム。P 波が着いた点は段 8（計測震度 1.0）、まだの点は段 0 */
function frame(t: number): { ms: number; values: Int8Array } {
  return { ms: T0_MS + t * 1000, values: Int8Array.from(ARRIVAL.map(a => (t >= a ? 8 : 0))) }
}
/** t 秒の束。P 波が着いてから 1 秒たった点が加わる（束ができるのは最初の点が加わった秒） */
function detections(t: number) {
  const members = KEYS.filter((_, i) => t >= ARRIVAL[i] + 1)
  return members.length > 0 ? [{ id: 'e0', memberKeys: members }] : []
}

describe('createHypocenterTracker', () => {
  it('正: 束に加わった点の揺れ始めから、震源の近くの解を出す（答えは渡さない）', () => {
    const tr = createHypocenterTracker(SITES, depthPriorLookup(TABLE))
    const steps: HypoStep[] = []
    for (let t = 0; t <= 90; t++) tr.push(frame(t), detections(t), s => steps.push(s))
    expect(steps.length).toBeGreaterThan(0)
    const last = steps[steps.length - 1].solution
    expect(last.n).toBe(SITES.length)
    expect(haversineKm(last.lat, last.lng, SRC.lat, SRC.lng)).toBeLessThan(15)
    // 揺れ始めは段の上がりを 1 秒の間で補うので、解いた発生時刻はほぼ本当の発生時刻（差し引き前）
    expect(Math.abs((last.originSec - T0_MS / 1000) - ORIGIN)).toBeLessThan(3)
  })

  it('対照: 束が無ければ解かず、何も出さない', () => {
    const tr = createHypocenterTracker(SITES, depthPriorLookup(TABLE))
    const steps: HypoStep[] = []
    for (let t = 0; t <= 90; t++) expect(tr.push(frame(t), [], s => steps.push(s))).toEqual([])
    expect(steps).toEqual([])
  })

  it('安全弁: solve が偽の秒は解かず、揺れ始めは拾い続けて次に解く秒で使う', () => {
    const tr = createHypocenterTracker(SITES, depthPriorLookup(TABLE))
    const steps: HypoStep[] = []
    for (let t = 0; t <= 89; t++) tr.push(frame(t), detections(t), s => steps.push(s), false)
    expect(steps).toEqual([])
    // 束ができてから 40 秒の内に solve が真の秒が来れば、それまでに加わった点を全部使って解く
    const tr2 = createHypocenterTracker(SITES, depthPriorLookup(TABLE))
    const steps2: HypoStep[] = []
    const firstMemberSec = Math.ceil(Math.min(...ARRIVAL) + 1)
    for (let t = 0; t < firstMemberSec + 10; t++) tr2.push(frame(t), detections(t), s => steps2.push(s), false)
    tr2.push(frame(firstMemberSec + 10), detections(firstMemberSec + 10), s => steps2.push(s), true)
    expect(steps2).toHaveLength(1)
    expect(steps2[0].solution.n).toBe(detections(firstMemberSec + 10)[0].memberKeys.length)
  })

  it('点の数がフレームと合わなければ投げる', () => {
    const tr = createHypocenterTracker(SITES, null)
    expect(() => tr.push({ ms: T0_MS, values: new Int8Array(3) }, [])).toThrow()
  })
})

describe('attachHypoWorkerHost', () => {
  function host() {
    const out: HypoWorkerResponse[] = []
    let handler: ((m: HypoWorkerRequest) => void) | null = null
    const queued: (() => void)[] = []
    attachHypoWorkerHost(
      { postMessage: m => out.push(m), setMessageHandler: fn => { handler = fn } },
      { schedule: fn => { queued.push(fn) } },
    )
    const send = (m: HypoWorkerRequest) => handler!(m)
    const flush = () => { while (queued.length) queued.shift()!() }
    return { out, send, flush }
  }
  const frameMsg = (t: number, silent: boolean, withSites: boolean): HypoWorkerRequest => {
    const f = frame(t)
    return { type: 'frame', ms: f.ms, values: f.values, sitesKey: 'cfg', sites: withSites ? SITES : null, detections: detections(t), silent }
  }

  it('正: 溜まったフレームはまとめて進め、最後の 1 秒だけを返す（画面に出さない秒は返さない）', () => {
    const h = host()
    h.send({ type: 'prior', table: TABLE })
    h.send(frameMsg(0, false, true))
    for (let t = 1; t <= 70; t++) h.send(frameMsg(t, t < 70, false))
    h.flush()
    expect(h.out.filter(m => m.type === 'error')).toEqual([])
    expect(h.out).toHaveLength(1)
    expect(h.out[0]).toMatchObject({ type: 'estimates', ms: T0_MS + 70_000 })
  })

  it('対照: 深さの手がかりが届くまでは何も返さない', () => {
    const h = host()
    h.send(frameMsg(0, false, true))
    h.flush()
    expect(h.out).toEqual([])
  })

  it('安全弁: 作り直し（reset）の後は、前に積んだフレームを捨てる', () => {
    const h = host()
    h.send({ type: 'prior', table: TABLE })
    h.send(frameMsg(0, false, true))
    h.send({ type: 'reset' })
    h.flush()
    expect(h.out).toEqual([])
  })
})
