import 'fake-indexeddb/auto'
import { describe, expect, test } from 'vitest'
import { countImportedEvents, listImportedEventSummaries, listImportedEvents, saveImportedEvent } from './kyoshinImportDb'

// 版 1（要約の入れ物が無く、記録の先頭を Record Time のまま計算した）で保存した端末が、今の版で開いたときに
// 時刻が 15 秒早まり、要約が作られること。モジュールが DB を開く前に版 1 の DB を作っておく必要があるので、ファイルを分ける。

const RECORD_EPOCH = 1_536_170_884 // 2018-09-05T18:08:04Z（Record Time のまま計算した時刻）

function createV1WithRecord(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('kyoshin-imports', 1)
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore('events', { keyPath: 'importId' })
      store.createIndex('by_archiveId', 'archiveId')
    }
    req.onsuccess = () => {
      const t = req.result.transaction('events', 'readwrite')
      t.objectStore('events').put({
        importId: '2018-iburi:20180906030800',
        archiveId: '2018-iburi',
        originTimeJst: '20180906030800',
        importedAtMs: 0,
        event: {
          originTimeJst: '20180906030800',
          stationSeries: [{ stationCode: 'HKD127', latitude: 42.7, longitude: 141.9, points: [{ epochSec: RECORD_EPOCH, intensity: 6 }] }],
          peakIntensity: 6,
        },
      })
      t.oncomplete = () => { req.result.close(); resolve() }
      t.onerror = () => reject(t.error)
    }
    req.onerror = () => reject(req.error)
  })
}

describe('kyoshinImportDb の版の移し替え', () => {
  test('正: 版 1 の保存は時刻を 15 秒早め、要約を作る（外した数は「不明」＝ null）', async () => {
    await createV1WithRecord()
    const list = await listImportedEventSummaries('2018-iburi')
    expect(list).toEqual([{
      importId: '2018-iburi:20180906030800',
      archiveId: '2018-iburi',
      originTimeJst: '20180906030800',
      stationCount: 1,
      excludedStations: null,
      startMs: (RECORD_EPOCH - 15) * 1000,
      endMs: (RECORD_EPOCH - 15) * 1000,
      seafloorNetworks: [],
    }])
    const [event] = await listImportedEvents('2018-iburi')
    expect(event.stationSeries[0].points[0].epochSec).toBe(RECORD_EPOCH - 15)
  })

  test('安全弁: 版 1 の波形そのものは残る', async () => {
    expect(await countImportedEvents('2018-iburi')).toBe(1)
  })

  test('安全弁: 直した後に同じ地震を読み込み直しても、二重に早めない', async () => {
    await saveImportedEvent('2018-iburi', {
      originTimeJst: '20180906030800',
      stationSeries: [{ stationCode: 'HKD127', latitude: 42.7, longitude: 141.9, points: [{ epochSec: RECORD_EPOCH - 15, intensity: 6 }] }],
      peakIntensity: 6,
    }, 0, 'iburi.zip')
    const [event] = await listImportedEvents('2018-iburi')
    expect(event.stationSeries[0].points[0].epochSec).toBe(RECORD_EPOCH - 15)
  })
})
