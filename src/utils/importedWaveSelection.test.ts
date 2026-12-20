import { describe, expect, it } from 'vitest'
import { distanceKm, selectImportedStations, type ImportedWaveCandidate } from './importedWaveSelection'

// 座標・震度は架空の値。緯度 1 度 ≒ 111 km なので、北へずらして起点からの距離を作る
const at = (code: string, dLat: number, peak: number): ImportedWaveCandidate => ({ code, lat: 40 + dLat, lon: 140, peak })
const all = () => true

describe('selectImportedStations（距離の帯ごとに 1 点）', () => {
  const candidates = [
    at('A0', 0, 5.0), // 起点（いちばん強い）
    at('A1', 0.2, 4.9), // 22 km: 起点と同じ帯で、起点より弱い
    at('B0', 1.3, 4.0), // 144 km
    at('B1', 1.5, 4.2), // 167 km: 同じ帯で B0 より強い
    at('C0', 3.0, 3.0), // 333 km
    at('D0', 6.0, 2.0), // 666 km
    at('E0', 9.0, 1.0), // 999 km
  ]

  it('正: 帯ごとにいちばん強い点を、近い帯から番号を振って選ぶ', () => {
    expect(selectImportedStations(candidates, all, [])).toEqual([
      { code: 'A0', number: 1 },
      { code: 'B1', number: 2 },
      { code: 'C0', number: 3 },
      { code: 'D0', number: 4 },
      { code: 'E0', number: 5 },
    ])
  })

  it('対照: 帯の間（50〜100 km など）に落ちる点は選ばず、点の無い帯は飛ばして番号を詰める', () => {
    const gap = [at('A0', 0, 5.0), at('G0', 0.7, 4.8), at('E0', 9.0, 1.0)] // G0 は 78 km
    expect(selectImportedStations(gap, all, [])).toEqual([
      { code: 'A0', number: 1 },
      { code: 'E0', number: 2 },
    ])
  })

  it('安全弁: 波形の無い点・その地震の記録が無い点は選ばない（起点も次に強い点へ移る）', () => {
    const noWave = new Set(['A0'])
    const withMissing = [...candidates, at('Z0', 1.4, -Infinity)]
    const picked = selectImportedStations(withMissing, (code) => !noWave.has(code), [])
    expect(picked[0]).toEqual({ code: 'A1', number: 1 })
    expect(picked.map((p) => p.code)).not.toContain('Z0')
  })

  it('正: 手で指定した点を指定の順に出し、候補に無いコードと重複は飛ばす', () => {
    expect(selectImportedStations(candidates, all, ['E0', 'NOPE', 'A0', 'E0'])).toEqual([
      { code: 'E0', number: 1 },
      { code: 'A0', number: 2 },
    ])
  })

  it('対照: 同じ震度なら観測点コードの順で選ぶ（並びを毎回同じにする）', () => {
    const tie = [at('X2', 0, 5.0), at('X1', 0.1, 5.0)]
    expect(selectImportedStations(tie, all, [])[0].code).toBe('X1')
  })
})

describe('distanceKm', () => {
  it('緯度 1 度は約 111 km', () => {
    expect(distanceKm({ lat: 40, lon: 140 }, { lat: 41, lon: 140 })).toBeCloseTo(111.2, 0)
  })
})
