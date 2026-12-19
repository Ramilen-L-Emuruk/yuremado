import 'fake-indexeddb/auto'
import { describe, expect, test } from 'vitest'
import { listImportedEventSummaries, listImportedEvents } from './kyoshinImportDb'

// 版 2（要約の入れ物はあるが、記録の先頭を Record Time のまま計算した）で保存した端末が、版 3 で開いたときに
// 印の無い記録だけ 15 秒早まり、要約も直った時刻で作り直されること。版 1 からの移し替えは kyoshinImportDb.migration.test.ts。

const RECORD_EPOCH = 1_797_598_559 // 2026-12-18T12:55:59Z（Record Time のまま計算した時刻）

function record(importId: string, epochSec: number, corrected: boolean) {
  return {
    importId,
    archiveId: 'imported-waveforms',
    originTimeJst: importId.split(':')[1],
    importedAtMs: 0,
    excludedByFile: { 'a.zip': 0 },
    ...(corrected ? { recordStartCorrected: true } : {}),
    event: {
      originTimeJst: importId.split(':')[1],
      stationSeries: [{ stationCode: 'HKD003', latitude: 45.1, longitude: 141.77, points: [{ epochSec, intensity: 1 }] }],
      peakIntensity: 1,
    },
  }
}

function createV2(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('kyoshin-imports', 2)
    req.onupgradeneeded = () => {
      const db = req.result
      db.createObjectStore('events', { keyPath: 'importId' }).createIndex('by_archiveId', 'archiveId')
      db.createObjectStore('summaries', { keyPath: 'importId' }).createIndex('by_archiveId', 'archiveId')
    }
    req.onsuccess = () => {
      const t = req.result.transaction(['events', 'summaries'], 'readwrite')
      const old = record('imported-waveforms:20261218215500', RECORD_EPOCH, false)
      const done = record('imported-waveforms:20261219010000', 1_797_620_000, true)
      t.objectStore('events').put(old)
      t.objectStore('events').put(done)
      // 版 2 の要約は直す前の時刻で作られている
      t.objectStore('summaries').put({
        importId: old.importId, archiveId: old.archiveId, originTimeJst: old.originTimeJst,
        stationCount: 1, excludedStations: 0, startMs: RECORD_EPOCH * 1000, endMs: RECORD_EPOCH * 1000,
      })
      t.oncomplete = () => { req.result.close(); resolve() }
      t.onerror = () => reject(t.error)
    }
    req.onerror = () => reject(req.error)
  })
}

describe('kyoshinImportDb の版 2 → 3 の移し替え', () => {
  test('正: 印の無い記録は 15 秒早まり、要約も直った時刻で作り直される', async () => {
    await createV2()
    const list = await listImportedEventSummaries('imported-waveforms')
    const old = list.find((s) => s.originTimeJst === '20261218215500')
    expect(old?.startMs).toBe((RECORD_EPOCH - 15) * 1000)
    const events = await listImportedEvents('imported-waveforms')
    expect(events.find((e) => e.originTimeJst === '20261218215500')?.stationSeries[0].points[0].epochSec).toBe(RECORD_EPOCH - 15)
  })

  test('対照: 印の付いた記録は早めない', async () => {
    const events = await listImportedEvents('imported-waveforms')
    expect(events.find((e) => e.originTimeJst === '20261219010000')?.stationSeries[0].points[0].epochSec).toBe(1_797_620_000)
  })
})
