import { describe, expect, it } from 'vitest'
import { componentMeans, prepareStationWaveform, sliceStationWaveform, toStationWaveform } from './stationWaveform'

// 値は架空。毎秒 10 回・1 秒（10 サンプル）の記録を 1000 ms から置く
const wave = toStationWaveform('TST001', 1000, 10, [
  [1, 1, 1, 1, 1, 1, 1, 1, 1, 11],
  [2, 2, 2, 2, 2, 2, 2, 2, 2, 2],
  [NaN, 0, 0, 0, 0, 0, 0, 0, 0, 0],
])

describe('componentMeans', () => {
  it('正: 成分ごとの平均。NaN は数えない', () => {
    const [a, b, c] = componentMeans(wave)
    expect(a).toBeCloseTo(2)
    expect(b).toBeCloseTo(2)
    expect(c).toBe(0)
  })
})

describe('sliceStationWaveform', () => {
  const prepared = prepareStationWaveform(wave)

  it('正: 範囲のサンプルだけを、平均を引いて切り出す', () => {
    const win = sliceStationWaveform(prepared, 1200, 1400)!
    expect(win.firstSampleMs).toBe(1200)
    expect(win.msPerSample).toBe(100)
    expect(Array.from(win.gal[0])).toEqual([-1, -1, -1])
    expect(Array.from(win.memberCount)).toEqual([1, 1, 1])
  })

  it('対照: 再生の時刻（untilMs）より先は写さない。記録の終わりは最後のサンプルの次', () => {
    expect(sliceStationWaveform(prepared, 0, 1050)!.gal[0].length).toBe(1)
    expect(prepared.endMs).toBe(2000)
  })

  it('安全弁: 記録の前・後の範囲は null。NaN のサンプルは数に入れない', () => {
    expect(sliceStationWaveform(prepared, 0, 900)).toBeNull()
    expect(sliceStationWaveform(prepared, 2100, 3000)).toBeNull()
    expect(sliceStationWaveform(prepared, 1000, 1000)!.memberCount[0]).toBe(0)
  })

  it('安全弁: 切り出しは整えた波形を指すだけで、元の記録（平均を引く前）は変えない', () => {
    sliceStationWaveform(prepared, 1000, 2000)
    expect(wave.gal[0][0]).toBe(1)
  })
})
