import { describe, expect, it } from 'vitest'
import { estimateHypocenter, passesHypoGate, HYPO_GATE, NEG_WEIGHT, type HypoOnset, type HypoSolution } from './kyoshinHypocenter'
import { buildDepthPriorTable, depthPriorLookup } from './kyoshinDepthPrior'
import { travelTimeSec } from './travelTime'
import { haversineKm } from './geo'

const SRC = { lat: 36.1, lng: 140.2, depthKm: 40 }
const ORIGIN = 100

/** 震源の周りに格子状に並べた観測点（0.3 度おき） */
function gridSites(n: number): [number, number][] {
  const out: [number, number][] = []
  const side = Math.ceil(Math.sqrt(n))
  for (let i = 0; i < side; i++) for (let j = 0; j < side; j++) {
    if (out.length >= n) break
    out.push([SRC.lat - 0.75 + i * 0.3, SRC.lng - 0.75 + j * 0.3])
  }
  return out
}

/** 震源から P 波が届いた時刻に、揺れ始めの遅れ `lag` を足した揺れ始め（早い順） */
function onsetsFrom(sites: [number, number][], lag = 0.5): HypoOnset[] {
  return sites
    .map(([lat, lng]) => ({ lat, lng, tSec: ORIGIN + travelTimeSec('P', haversineKm(SRC.lat, SRC.lng, lat, lng), SRC.depthKm) + lag }))
    .sort((a, b) => a.tSec - b.tSec)
}

function sol(over: Partial<HypoSolution> = {}): HypoSolution {
  return { lat: 36, lng: 140, depthKm: 30, originSec: 0, rmsSec: 0.1, n: 25, neg: 0, uncSec: 1, ...over }
}

describe('estimateHypocenter', () => {
  it('正: 揺れ始めがそろっていれば、震央を 10 km 以内・発生時刻を 2 秒以内で解く', () => {
    const on = onsetsFrom(gridSites(30))
    const e = estimateHypocenter(on, [], on[on.length - 1].tSec, null)
    expect(e).not.toBeNull()
    expect(haversineKm(e!.lat, e!.lng, SRC.lat, SRC.lng)).toBeLessThan(10)
    expect(Math.abs(e!.originSec - ORIGIN)).toBeLessThan(2)
    expect(e!.n).toBe(30)
    expect(e!.rmsSec).toBeLessThanOrEqual(HYPO_GATE.maxRmsSec)
  })

  it('対照: 揺れ始めが 3 つ未満なら解かない', () => {
    const on = onsetsFrom(gridSites(2))
    expect(estimateHypocenter(on, [], 200, null)).toBeNull()
  })

  it('安全弁: 震源の近くに揺れていない点が並んでいれば、門を通る解にならない', () => {
    const on = onsetsFrom(gridSites(30))
    const quiet = { lat: SRC.lat, lng: SRC.lng }
    const silent = [quiet, ...Array.from({ length: 12 }, (_, k) => {
      const a = (k * Math.PI) / 6
      return { lat: SRC.lat + 0.12 * Math.cos(a), lng: SRC.lng + 0.15 * Math.sin(a) }
    })]
    // 深さの手がかりが無いと、深さと発生時刻の取り違えでぶれが門を超えるので、手がかりを渡す
    const prior = depthPriorLookup(buildDepthPriorTable(Array.from({ length: 20 }, () => ({ lat: SRC.lat, lng: SRC.lng, depthKm: SRC.depthKm })), 2020, 2024))
    // 60 秒後なら P 波はとうに着いている。黙った点を避けた解は、ずれが大きくなるか矛盾を抱える
    const e = estimateHypocenter(on, silent, ORIGIN + 60, prior)!
    const cost = (s: HypoSolution) => s.rmsSec + s.neg * NEG_WEIGHT
    // 対照: 黙った点が無ければ、同じ揺れ始めはずれ・矛盾なしで当てはまる
    const ok = estimateHypocenter(on, [], ORIGIN + 60, prior)!
    expect(cost(ok)).toBe(0)
    expect(cost(e)).toBeGreaterThan(HYPO_GATE.maxRmsSec)
    expect(e.rmsSec > HYPO_GATE.maxRmsSec || e.neg > HYPO_GATE.maxNeg).toBe(true)
  })

  it('深さの手がかりが無いと、深さと発生時刻を取り違えうるので、S 波のぶれが門を超える', () => {
    const on = onsetsFrom(gridSites(30))
    expect(estimateHypocenter(on, [], 200, null)!.uncSec).toBeGreaterThan(HYPO_GATE.maxUncSec)
  })

  it('深さの手がかりがあれば、その深さだけを候補にする', () => {
    const on = onsetsFrom(gridSites(30))
    const table = buildDepthPriorTable(Array.from({ length: 20 }, () => ({ lat: SRC.lat, lng: SRC.lng, depthKm: 40 })), 2020, 2024)
    const e = estimateHypocenter(on, [], 200, depthPriorLookup(table))
    expect(e!.depthKm).toBe(40)
  })
})

describe('passesHypoGate', () => {
  const ok = [sol(), sol({ lat: 36.01 }), sol({ lat: 36.02 })]
  it('正: 点数・ずれ・矛盾・ぶれが門の中で、3 回続けて 8 km 以内なら通る', () => {
    expect(passesHypoGate(ok)).toBe(true)
  })
  it('対照: 3 回そろうまでは通さない', () => {
    expect(passesHypoGate(ok.slice(0, 2))).toBe(false)
  })
  it('対照: 点数が門の 1 つ手前なら通さない', () => {
    expect(passesHypoGate([...ok.slice(0, 2), sol({ n: HYPO_GATE.minOnsets - 1 })])).toBe(false)
    expect(passesHypoGate([...ok.slice(0, 2), sol({ n: HYPO_GATE.minOnsets })])).toBe(true)
  })
  it('安全弁: ずれ・矛盾・ぶれ・落ち着きのどれか 1 つでも外れれば通さない', () => {
    const head = ok.slice(0, 2)
    expect(passesHypoGate([...head, sol({ rmsSec: HYPO_GATE.maxRmsSec + 0.01 })])).toBe(false)
    expect(passesHypoGate([...head, sol({ neg: 1 })])).toBe(false)
    expect(passesHypoGate([...head, sol({ uncSec: HYPO_GATE.maxUncSec + 0.01 })])).toBe(false)
    expect(passesHypoGate([...head, sol({ lat: 36.2 })])).toBe(false)
  })
})

describe('buildDepthPriorTable', () => {
  it('周りの 3×3 の箱を合わせて 10 件に届いた箱だけ持ち、分位点を浅い順に重なりなく持つ', () => {
    const ev = [
      ...Array.from({ length: 6 }, (_, k) => ({ lat: 36.05, lng: 140.05, depthKm: 10 + k })),
      ...Array.from({ length: 4 }, () => ({ lat: 36.25, lng: 140.05, depthKm: 80 })),
    ]
    const t = buildDepthPriorTable(ev, 2020, 2024)
    const look = depthPriorLookup(t)
    // 36.05 の箱は隣の 36.25 の箱と合わせて 10 件
    expect(look(36.05, 140.05)).toEqual([11, 13, 15, 80])
    // 2 つ離れた箱は 4 件しか届かない
    expect(look(36.45, 140.05)).toBeNull()
  })
  it('箱の大きさが違う表は引く前に投げる', () => {
    const t = buildDepthPriorTable([], 2020, 2024)
    expect(() => depthPriorLookup({ ...t, binDeg: 0.5 })).toThrow()
  })
})
