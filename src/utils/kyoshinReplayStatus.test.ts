import { describe, expect, test } from 'vitest'
import { kyoshinReplayStatus, pickStatusRange } from './kyoshinReplayStatus'
import type { LocalKyoshinLoadReport } from '../services/kyoshinLocalArchiveSource'
import { formatJstHms, formatJstYmdHm, jstTimestampToMs } from './jstClock'

const ALL = 'imported-all'
const ranges = [{ startMs: 1000, endMs: 5000 }, { startMs: 20_000, endMs: 30_000 }]
const found: Extract<LocalKyoshinLoadReport, { kind: 'found' }> = {
  kind: 'found',
  stationCount: 607,
  frameCount: 20,
  ranges,
  seafloor: null,
  quietFill: [],
  stationCodes: [],
  events: [
    { importId: 'a', archiveId: 'imported-waveforms', originTimeJst: '20261218215500', stationCount: 600, excludedStations: 3, startMs: 1000, endMs: 5000, peakIntensities: {} },
    { importId: 'b', archiveId: 'imported-waveforms', originTimeJst: '20261218220000', stationCount: 7, excludedStations: 0, startMs: 20_000, endMs: 30_000, peakIntensities: {} },
  ],
}

describe('pickStatusRange', () => {
  test('正: いまを含む区間を選び、範囲内とする', () => {
    expect(pickStatusRange(ranges, 25_000)).toEqual({ range: ranges[1], inRange: true })
  })
  test('対照: 区間の間なら次に来る区間を選び、範囲外とする', () => {
    expect(pickStatusRange(ranges, 10_000)).toEqual({ range: ranges[1], inRange: false })
  })
  test('安全弁: 最後の区間より後なら最後の区間を範囲外として選ぶ。区間が無ければ null', () => {
    expect(pickStatusRange(ranges, 40_000)).toEqual({ range: ranges[1], inRange: false })
    expect(pickStatusRange([], 0)).toBeNull()
  })
})

describe('kyoshinReplayStatus', () => {
  const base = { allImportedId: ALL, releaseLagMs: 1000 }

  test('正: 読み込んだ波形を使っているとき、観測点数・区間・外した数・範囲内かを返す', () => {
    const s = kyoshinReplayStatus({ ...base, importedOnly: true, replaying: true, localArchiveId: ALL, load: found, nowMs: 3000 })
    expect(s).toMatchObject({
      source: 'imported', replaying: true, supply: 'imported', archiveId: null, load: 'found',
      stationCount: 607, frameCount: 20, excludedStations: 3, inRange: true,
    })
    expect(s.ranges).toEqual([
      { start: new Date(1000).toISOString(), end: new Date(5000).toISOString() },
      { start: new Date(20_000).toISOString(), end: new Date(30_000).toISOString() },
    ])
    expect(s.events).toHaveLength(2)
  })

  test('正: 範囲内かは、放出の遅れを引いた画面の震度の時刻で見る', () => {
    // 再生の時刻は 5500 だが、画面に出ているのは 4500 の震度なので範囲内
    expect(kyoshinReplayStatus({ ...base, importedOnly: true, replaying: true, localArchiveId: ALL, load: found, nowMs: 5500 }).inRange).toBe(true)
    expect(kyoshinReplayStatus({ ...base, importedOnly: true, replaying: true, localArchiveId: ALL, load: found, nowMs: 6500 }).inRange).toBe(false)
  })

  test('対照: 手元の波形を使っていなければ、読み込みの欄は null', () => {
    const s = kyoshinReplayStatus({ ...base, importedOnly: false, replaying: true, localArchiveId: null, load: null, nowMs: 0 })
    expect(s).toMatchObject({ source: 'default', supply: 'default', load: null, stationCount: null, inRange: null })
  })

  test('安全弁: 読み終える前は loading、外した数を数えていない波形が混じれば合計は null', () => {
    expect(kyoshinReplayStatus({ ...base, importedOnly: true, replaying: true, localArchiveId: ALL, load: null, nowMs: 0 }).load).toBe('loading')
    const unknown: LocalKyoshinLoadReport = { ...found, events: [{ ...found.events[0], excludedStations: null }] }
    expect(kyoshinReplayStatus({ ...base, importedOnly: true, replaying: true, localArchiveId: ALL, load: unknown, nowMs: 0 }).excludedStations).toBeNull()
  })

  test('正: 収録済みの地震に紐づく波形は archive として返す', () => {
    const s = kyoshinReplayStatus({ ...base, importedOnly: false, replaying: true, localArchiveId: '2018-iburi', load: { kind: 'none' }, nowMs: 0 })
    expect(s).toMatchObject({ supply: 'archive', archiveId: '2018-iburi', load: 'none' })
  })
})

describe('jstClock', () => {
  test('正: 端末のタイムゾーンによらず日本時間で書く', () => {
    const ms = Date.UTC(2026, 11, 18, 12, 55, 59)
    expect(formatJstHms(ms)).toBe('21:55:59')
    expect(formatJstYmdHm(ms)).toBe('2026/12/18 21:55')
  })
  test('正: 発生時刻の数字の並びを読む。形が違えば null', () => {
    expect(jstTimestampToMs('20261218215500')).toBe(Date.UTC(2026, 11, 18, 12, 55, 0))
    expect(jstTimestampToMs('2026121821550')).toBeNull()
  })
})
