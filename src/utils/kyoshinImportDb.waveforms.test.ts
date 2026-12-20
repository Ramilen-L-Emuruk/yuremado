import 'fake-indexeddb/auto'
import { describe, expect, test } from 'vitest'
import {
  countImportedWaveforms, deleteImportedEvent, listImportedEventSummaries, readImportedWaveform, saveImportedEvent, saveImportedWaveforms,
} from './kyoshinImportDb'
import { toStationWaveform, type StationWaveform } from './knet/stationWaveform'
import type { EventResult } from './knet/kyoshinEventMerge'

// 地図の下端の波形に出す、観測点ごとの生の波形の保存（版 4 の `waveforms`）。値は架空
const ARCHIVE = 'imported-waveforms'
const event = (originTimeJst: string, codes: string[]): EventResult => ({
  originTimeJst,
  stationSeries: codes.map((code) => ({ stationCode: code, latitude: 40, longitude: 140, points: [{ epochSec: 1_797_000_000, intensity: 3 }] })),
  peakIntensity: 3,
})
const wave = (code: string, startMs: number, v: number) => toStationWaveform(code, startMs, 100, [[v, v], [v, v], [v, v]])
const id = (originTimeJst: string) => `${ARCHIVE}:${originTimeJst}`
async function save(originTimeJst: string, codes: string[], waves: StationWaveform[]): Promise<boolean> {
  expect(await saveImportedEvent(ARCHIVE, event(originTimeJst, codes), 0, 'a.zip')).toBe(true)
  return saveImportedWaveforms(ARCHIVE, originTimeJst, waves)
}
const summaryOf = async (originTimeJst: string) => (await listImportedEventSummaries(ARCHIVE)).find((s) => s.originTimeJst === originTimeJst)

describe('読み込んだ波形の保存', () => {
  test('正: 震度の後に保存した波形を、地震と観測点で読める。要約に保存した点の数が入る', async () => {
    expect(await save('20261218215500', ['WAV001', 'WAV009'], [wave('WAV001', 2000, 1), wave('WAV009', 2000, 3)])).toBe(true)
    expect(await save('20261218200000', ['WAV001'], [wave('WAV001', 1000, 2)])).toBe(true)
    const w = await readImportedWaveform(id('20261218215500'), 'WAV001')
    expect(w?.startMs).toBe(2000)
    expect(Array.from(w!.gal[0])).toEqual([1, 1])
    expect(await countImportedWaveforms(id('20261218215500'))).toBe(2)
    expect((await summaryOf('20261218215500'))?.waveformCount).toBe(2)
    expect((await summaryOf('20261218200000'))?.waveformCount).toBe(1)
  })

  test('正: 50 点を超える波形も分けて全部保存する', async () => {
    const codes = Array.from({ length: 120 }, (_, i) => `MNY${String(i).padStart(3, '0')}`)
    expect(await save('20261218230000', codes, codes.map((c) => wave(c, 0, 1)))).toBe(true)
    expect(await countImportedWaveforms(id('20261218230000'))).toBe(120)
    expect((await summaryOf('20261218230000'))?.waveformCount).toBe(120)
  })

  test('対照: 同じ地震・同じ観測点を読み込み直すと置き換わり、増えない。震度の保存し直しでも保存した点の数は残る', async () => {
    await save('20261219000000', ['WAV002'], [wave('WAV002', 5000, 1)])
    await save('20261219000000', ['WAV002'], [wave('WAV002', 5000, 9)])
    expect(await countImportedWaveforms(id('20261219000000'))).toBe(1)
    expect((await readImportedWaveform(id('20261219000000'), 'WAV002'))!.gal[0][0]).toBe(9)
    // 震度だけ保存し直しても（同じ地震に別の ZIP を足したとき）、前の波形の数を消さない
    await saveImportedEvent(ARCHIVE, event('20261219000000', ['WAV002', 'WAV005']), 0, 'b.zip')
    expect((await summaryOf('20261219000000'))?.waveformCount).toBe(1)
  })

  test('安全弁: 波形を渡さない保存（波形を保存する前の版の記録と同じ形）は 0 件で、要約の数も 0。地震を消すとその地震の波形だけが消える', async () => {
    expect(await saveImportedEvent(ARCHIVE, event('20261219050000', ['WAV004']), 0, 'old.zip')).toBe(true)
    expect((await summaryOf('20261219050000'))?.waveformCount).toBeUndefined()
    expect(await readImportedWaveform(id('20261219050000'), 'WAV004')).toBeNull()

    await save('20261220000000', ['WAV003'], [wave('WAV003', 7000, 1)])
    await save('20261220010000', ['WAV003'], [wave('WAV003', 8000, 2)])
    expect(await deleteImportedEvent(id('20261220000000'))).toBe(true)
    expect(await readImportedWaveform(id('20261220000000'), 'WAV003')).toBeNull()
    expect((await readImportedWaveform(id('20261220010000'), 'WAV003'))?.startMs).toBe(8000)
  })
})
