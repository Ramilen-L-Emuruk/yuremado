import 'fake-indexeddb/auto'
import { describe, expect, test } from 'vitest'
import { countImportedEvents, listImportedEventSummaries } from './kyoshinImportDb'

// 版 1（要約の入れ物が無い）で保存した端末が、版 2 で開いたときに要約が作られること。
// モジュールが DB を開く前に版 1 の DB を作っておく必要があるので、ファイルを分ける。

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
          stationSeries: [{ stationCode: 'HKD127', latitude: 42.7, longitude: 141.9, points: [{ epochSec: 1_536_170_880, intensity: 6 }] }],
          peakIntensity: 6,
        },
      })
      t.oncomplete = () => { req.result.close(); resolve() }
      t.onerror = () => reject(t.error)
    }
    req.onerror = () => reject(req.error)
  })
}

describe('kyoshinImportDb の版 2 への移し替え', () => {
  test('正: 版 1 の保存から要約を作り、外した数は「不明」（null）にする', async () => {
    await createV1WithRecord()
    const list = await listImportedEventSummaries('2018-iburi')
    expect(list).toEqual([{
      importId: '2018-iburi:20180906030800',
      archiveId: '2018-iburi',
      originTimeJst: '20180906030800',
      stationCount: 1,
      excludedStations: null,
      startMs: 1_536_170_880_000,
      endMs: 1_536_170_880_000,
    }])
  })

  test('安全弁: 版 1 の波形そのものは残る', async () => {
    expect(await countImportedEvents('2018-iburi')).toBe(1)
  })
})
