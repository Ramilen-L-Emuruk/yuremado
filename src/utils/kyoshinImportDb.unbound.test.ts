import 'fake-indexeddb/auto'
import { describe, expect, test } from 'vitest'
import {
  deleteImportedEvent,
  getMergedAllImportedArchive,
  listImportedEventSummaries,
  listImportedEvents,
  saveImportedEvent,
  UNBOUND_IMPORT_ARCHIVE_ID,
} from './kyoshinImportDb'
import type { EventResult } from './knet/kyoshinEventMerge'

// 収録済みの地震に当たらない「読み込んだ波形」と、すべてを合わせる読み出し。
// 全件を読む関数を見るので、kyoshinImportDb.test.ts（同じ DB を archiveId で分けて使う）とはファイルを分ける。
// テストは上から順に同じ DB を積み増していく。

function makeEvent(originTimeJst: string, startSec: number, stations: { code: string; intensity: number }[]): EventResult {
  return {
    originTimeJst,
    stationSeries: stations.map((s, i) => ({
      stationCode: s.code,
      latitude: 40 + i,
      longitude: 140 + i,
      points: [
        { epochSec: startSec, intensity: s.intensity },
        { epochSec: startSec + 1, intensity: s.intensity },
      ],
    })),
    peakIntensity: Math.max(...stations.map((s) => s.intensity)),
  }
}

describe('読み込んだ波形（収録済みの地震に当たらないもの）', () => {
  test('正: 要約に観測点数・記録の期間・外した観測点の数が出る', async () => {
    expect(await saveImportedEvent(UNBOUND_IMPORT_ARCHIVE_ID, makeEvent('20261218215500', 1_797_000_000, [
      { code: 'HKD003', intensity: 1.6 }, { code: 'HKD100', intensity: 3.0 },
    ]), 3, 'all.zip')).toBe(true)
    const list = await listImportedEventSummaries(UNBOUND_IMPORT_ARCHIVE_ID)
    expect(list).toEqual([{
      importId: `${UNBOUND_IMPORT_ARCHIVE_ID}:20261218215500`,
      archiveId: UNBOUND_IMPORT_ARCHIVE_ID,
      originTimeJst: '20261218215500',
      stationCount: 2,
      excludedStations: 3,
      startMs: 1_797_000_000_000,
      endMs: 1_797_000_001_000,
      seafloorNetworks: [],
    }])
  })

  test('正: すべてを合わせると、収録済みの地震に紐づく波形も一緒に入る', async () => {
    await saveImportedEvent('2018-iburi', makeEvent('20180906030800', 1_536_170_880, [{ code: 'HKD127', intensity: 6.0 }]), 0, 'iburi.zip')
    const merged = await getMergedAllImportedArchive('imported-all', 1)
    expect(merged).not.toBeNull()
    expect(merged!.archive.id).toBe('imported-all')
    expect(merged!.archive.stationCodes).toEqual(['HKD127', 'HKD003', 'HKD100'])
    expect(merged!.events.map((e) => e.originTimeJst)).toEqual(['20180906030800', '20261218215500'])
    // 2 つの地震は離れているので、間を埋めずにそれぞれの記録の秒だけフレームになる
    expect(merged!.archive.frames).toHaveLength(4)
  })

  test('対照: 収録済みの地震に紐づく波形は「読み込んだ波形」の一覧に出ない', async () => {
    const list = await listImportedEventSummaries(UNBOUND_IMPORT_ARCHIVE_ID)
    expect(list.map((e) => e.originTimeJst)).toEqual(['20261218215500'])
  })

  test('安全弁: 1 件だけ消すと、ほかは残る', async () => {
    expect(await deleteImportedEvent(`${UNBOUND_IMPORT_ARCHIVE_ID}:20261218215500`)).toBe(true)
    expect(await listImportedEventSummaries(UNBOUND_IMPORT_ARCHIVE_ID)).toEqual([])
    expect(await listImportedEvents('2018-iburi')).toHaveLength(1)
  })

  test('正: 同じファイルを読み込み直すと外した数は置き換わり、別のファイルの分は足される', async () => {
    const ev = (code: string) => makeEvent('20261219010000', 1_797_100_000, [{ code, intensity: 1 }])
    await saveImportedEvent(UNBOUND_IMPORT_ARCHIVE_ID, ev('AAA'), 2, 'knet.zip')
    await saveImportedEvent(UNBOUND_IMPORT_ARCHIVE_ID, ev('AAA'), 2, 'knet.zip')
    await saveImportedEvent(UNBOUND_IMPORT_ARCHIVE_ID, ev('BBB'), 5, 'kik.zip')
    const item = (await listImportedEventSummaries(UNBOUND_IMPORT_ARCHIVE_ID)).find((e) => e.originTimeJst === '20261219010000')
    expect(item).toMatchObject({ stationCount: 2, excludedStations: 7 })
  })

  test('正: 海底観測網の観測点を含む記録は、要約に網の名前を現れた順で持つ（陸だけの記録は空）', async () => {
    const pt = [{ epochSec: 1_797_200_000, intensity: 1 }]
    expect(await saveImportedEvent(UNBOUND_IMPORT_ARCHIVE_ID, {
      originTimeJst: '20261219040000',
      peakIntensity: 5,
      stationSeries: [
        { stationCode: 'N.TST01', latitude: 40, longitude: 144, points: pt, seafloorNetwork: 'S-net' },
        { stationCode: 'M.TST05', latitude: 33, longitude: 136, points: pt, seafloorNetwork: 'DONET1' },
        { stationCode: 'N.TST02', latitude: 40, longitude: 145, points: pt, seafloorNetwork: 'S-net' },
      ],
    }, 0, 'snet.zip')).toBe(true)
    const list = await listImportedEventSummaries(UNBOUND_IMPORT_ARCHIVE_ID)
    expect(list.find((e) => e.originTimeJst === '20261219040000')?.seafloorNetworks).toEqual(['S-net', 'DONET1'])
    expect(list.find((e) => e.originTimeJst === '20261219010000')?.seafloorNetworks).toEqual([])
  })
})
