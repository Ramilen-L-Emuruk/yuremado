import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// 「読み込んだ波形をすべて合わせた供給」（設定「再生の揺れを読み込んだ波形だけで出す」）の振る舞い。
// 静的ファイルの経路は kyoshinLocalArchiveSource.test.ts が見る。
vi.mock('../utils/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/logger')>()),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
// 読み込みが変わった知らせを、テストから起こせるように控える
const importsChanged = vi.hoisted(() => ({ listeners: [] as (() => void)[] }))
vi.mock('../utils/kyoshinImportDb', () => ({
  getMergedKyoshinArchive: vi.fn().mockResolvedValue(null),
  getMergedAllImportedArchive: vi.fn(),
  onImportsChanged: vi.fn((cb: () => void) => { importsChanged.listeners.push(cb); return () => {} }),
}))

import { getMergedAllImportedArchive, getMergedKyoshinArchive, type ImportedEventDetail } from '../utils/kyoshinImportDb'
import {
  ALL_IMPORTED_KYOSHIN_ID, clearLocalKyoshinArchiveCache, correctStaticRecordStart, createLocalKyoshinArchiveSource, firstFrameToEnqueue, frameRanges, withEndMarkers,
  type LocalKyoshinLoadReport,
} from './kyoshinLocalArchiveSource'
import type { KyoshinFrame } from './kyoshinSource'

const t = (iso: string): number => new Date(iso).getTime()

const summary: ImportedEventDetail = {
  importId: 'imported-waveforms:20261218215500',
  archiveId: 'imported-waveforms',
  originTimeJst: '20261218215500',
  stationCount: 2,
  excludedStations: 1,
  startMs: t('2026-12-18T12:55:59.000Z'),
  endMs: t('2026-12-18T12:56:01.000Z'),
  peakIntensities: {},
}

function sink() {
  return { enqueue: vi.fn(), setStalled: vi.fn(), prefill: vi.fn(), backfill: vi.fn() }
}

describe('frameRanges', () => {
  it('正: 刻みより広く空いたところで区間を分ける', () => {
    expect(frameRanges([0, 1000, 2000, 10_000, 11_000], 1000)).toEqual([
      { startMs: 0, endMs: 2000 },
      { startMs: 10_000, endMs: 11_000 },
    ])
  })
  it('対照: 刻みちょうどの間は 1 つの区間', () => {
    expect(frameRanges([0, 1000], 1000)).toEqual([{ startMs: 0, endMs: 1000 }])
  })
  it('安全弁: フレームが無ければ区間も無い', () => {
    expect(frameRanges([], 1000)).toEqual([])
  })
})

describe('withEndMarkers', () => {
  const frame = (ms: number, indices: number[]): KyoshinFrame =>
    ({ time: new Date(ms), dataTime: new Date(ms).toISOString(), sitesKey: 'k', indices })

  it('正: 区間ごとに、終わりの 1 刻み後ろへ全観測点が欠測のフレームを足す', () => {
    const frames = [frame(0, [5, 6]), frame(1000, [7, 8]), frame(10_000, [3, 3])]
    const out = withEndMarkers(frames, frameRanges([0, 1000, 10_000], 1000), 2, 'k')
    expect(out.map((f) => [f.time.getTime(), f.indices])).toEqual([
      [0, [5, 6]], [1000, [7, 8]], [2000, [-1, -1]], [10_000, [3, 3]], [11_000, [-1, -1]],
    ])
  })
  it('対照: 足した印は次の区間の記録と重ならない（区間は刻みより広く空いているので）', () => {
    const out = withEndMarkers([frame(0, [1]), frame(2001, [2])], frameRanges([0, 2001], 1000), 1, 'k')
    expect(out.map((f) => f.time.getTime())).toEqual([0, 1000, 2001, 3001])
  })
})

describe('correctStaticRecordStart（取得スクリプトの古い出力の 15 秒のずれ）', () => {
  const archive = {
    id: '2018-iburi',
    sites: [[42.9, 141.9]] as [number, number][],
    stationCodes: ['HKD127'],
    frames: [{ time: '2018-09-05T18:08:04.000Z', indices: [6] }],
  }
  it('正: 印の無い出力は、フレームの時刻を 15 秒早めて印を付ける', () => {
    const fixed = correctStaticRecordStart(archive)
    expect(fixed.frames[0].time).toBe('2018-09-05T18:07:49.000Z')
    expect(fixed.recordStartCorrected).toBe(true)
  })
  it('安全弁: 印のある出力はそのまま（二重に早めない）', () => {
    const once = correctStaticRecordStart(archive)
    expect(correctStaticRecordStart(once)).toBe(once)
  })
})

describe('firstFrameToEnqueue', () => {
  const frame = (ms: number): KyoshinFrame => ({ time: new Date(ms), dataTime: '', sitesKey: 'k', indices: [] })
  const frames = [0, 1000, 2000, 50_000, 51_000, 90_000].map(frame)

  it('正: 始まりの 10 秒前より前は、最後の 1 枚だけ残して積まない', () => {
    // 始まり 61_000 → 境は 51_000。51_000 以下の最後（51_000）から後ろを積む
    expect(firstFrameToEnqueue(frames, 61_000)).toBe(4)
  })
  it('対照: 始まりがすべてのフレームより前なら、先頭から積む', () => {
    expect(firstFrameToEnqueue(frames, -100_000)).toBe(0)
  })
  it('安全弁: 始まりがすべてのフレームより後でも、最後の 1 枚（欠測の印になる）は積む', () => {
    expect(firstFrameToEnqueue(frames, 1_000_000)).toBe(5)
  })
})

describe('読み込んだ波形をすべて合わせた供給', () => {
  beforeEach(() => {
    clearLocalKyoshinArchiveCache()
    vi.stubGlobal('fetch', vi.fn())
    vi.mocked(getMergedAllImportedArchive).mockReset()
    // 地震ごとの読み込みは既定で「無い」に戻す（途中で落ちたテストの既定値を次へ残さない）
    vi.mocked(getMergedKyoshinArchive).mockReset().mockResolvedValue(null)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('正: 読み込んだ波形を流し、終わりに欠測の印を足して、結果を知らせる', async () => {
    // 再生の始まりを記録の前に置く（始まりより前のフレームは積まないので）
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-18T12:55:00.000Z'))
    vi.mocked(getMergedAllImportedArchive).mockResolvedValue({
      archive: {
        id: ALL_IMPORTED_KYOSHIN_ID,
        sites: [[45.1, 141.7], [43.0, 144.0]],
        stationCodes: ['HKD003', 'HKD100'],
        frames: [
          { time: '2026-12-18T12:55:59.000Z', indices: [6, -1] },
          { time: '2026-12-18T12:56:00.000Z', indices: [7, 5] },
          { time: '2026-12-18T12:56:01.000Z', indices: [6, 5] },
        ],
      },
      events: [summary],
    })
    const reports: LocalKyoshinLoadReport[] = []
    const s = sink()
    createLocalKyoshinArchiveSource(ALL_IMPORTED_KYOSHIN_ID, (r) => reports.push(r)).start(s)

    await vi.waitFor(() => expect(s.enqueue).toHaveBeenCalledTimes(4))
    const last = s.enqueue.mock.calls[3][0] as KyoshinFrame
    expect(last.time.toISOString()).toBe('2026-12-18T12:56:02.000Z')
    expect(last.indices).toEqual([-1, -1])
    expect(reports).toEqual([{
      kind: 'found',
      stationCount: 2,
      frameCount: 3,
      ranges: [{ startMs: t('2026-12-18T12:55:59.000Z'), endMs: t('2026-12-18T12:56:01.000Z') }],
      events: [summary],
      seafloor: null,
      // 点ごとの記録の頭のいちばん低い段（揺れ検知に渡すときだけ記録の外を埋める値）
      quietFill: [6, 5],
      stationCodes: ['HKD003', 'HKD100'],
    }])
    expect(s.setStalled).toHaveBeenCalledWith(false)
  })

  it('対照: 1 件も無ければ何も流さず「無い」と知らせる。静的ファイルは取りに行かない', async () => {
    vi.mocked(getMergedAllImportedArchive).mockResolvedValue(null)
    const reports: LocalKyoshinLoadReport[] = []
    const s = sink()
    createLocalKyoshinArchiveSource(ALL_IMPORTED_KYOSHIN_ID, (r) => reports.push(r)).start(s)

    await vi.waitFor(() => expect(reports).toEqual([{ kind: 'none' }]))
    expect(s.enqueue).not.toHaveBeenCalled()
    expect(s.prefill).toHaveBeenCalledWith([])
    expect(fetch).not.toHaveBeenCalled()
    expect(getMergedKyoshinArchive).not.toHaveBeenCalled()
  })

  it('安全弁: 読み出しに失敗したら更新停止を出し「失敗」と知らせる', async () => {
    vi.mocked(getMergedAllImportedArchive).mockRejectedValue(new Error('壊れた'))
    const reports: LocalKyoshinLoadReport[] = []
    const s = sink()
    createLocalKyoshinArchiveSource(ALL_IMPORTED_KYOSHIN_ID, (r) => reports.push(r)).start(s)

    await vi.waitFor(() => expect(reports).toEqual([{ kind: 'failed' }]))
    expect(s.setStalled).toHaveBeenCalledWith(true)
    expect(fetch).not.toHaveBeenCalled()
  })

  describe('読み足した後の始め直し（観測点集合の名前）', () => {
    const merged = (sites: [number, number][]) => ({
      archive: {
        id: ALL_IMPORTED_KYOSHIN_ID,
        sites,
        stationCodes: sites.map((_, i) => `S${i}`),
        frames: [{ time: '2026-12-18T12:56:00.000Z', indices: sites.map(() => 5) }],
      },
      events: [summary],
    })
    const ONE: [number, number][] = [[43.0, 144.0]]
    const TWO: [number, number][] = [[43.0, 144.0], [41.0, 143.0]]
    /** 供給を始め、最初に積まれたフレームと供給を返す */
    async function startSupply() {
      const s = sink()
      const source = createLocalKyoshinArchiveSource(ALL_IMPORTED_KYOSHIN_ID, () => {})
      source.start(s)
      await vi.waitFor(() => expect(s.enqueue).toHaveBeenCalled())
      return { source, frame: s.enqueue.mock.calls[0][0] as KyoshinFrame }
    }
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-18T12:55:00.000Z'))
    })

    it('正: 読み込みが変わった後に始め直すと、別の名前で新しい観測点の並びを返す（古い並びを使い回させない）', async () => {
      vi.mocked(getMergedAllImportedArchive).mockResolvedValue(merged(ONE))
      const before = await startSupply()
      vi.mocked(getMergedAllImportedArchive).mockResolvedValue(merged(TWO))
      for (const cb of importsChanged.listeners) cb()
      const after = await startSupply()

      expect(after.frame.sitesKey).not.toBe(before.frame.sitesKey)
      expect(after.frame.indices).toHaveLength(2)
      await expect(after.source.resolveSites(after.frame.sitesKey)).resolves.toEqual(TWO)
    })

    it('対照: 読み込みが変わらなければ、始め直しても同じ名前（観測点の並びを取り直さない）', async () => {
      vi.mocked(getMergedAllImportedArchive).mockResolvedValue(merged(ONE))
      const first = await startSupply()
      const second = await startSupply()
      expect(second.frame.sitesKey).toBe(first.frame.sitesKey)
      expect(getMergedAllImportedArchive).toHaveBeenCalledTimes(1)
    })

    it('正: 読んでいる間に読み込みが変わったら読み直し、新しい版の名前と中身で流す', async () => {
      vi.mocked(getMergedAllImportedArchive).mockResolvedValue(merged(ONE))
      const before = await startSupply()
      for (const cb of importsChanged.listeners) cb()
      // 1 回目の読み込みの途中で、読み込みがもう一度変わる
      vi.mocked(getMergedAllImportedArchive).mockReset()
      vi.mocked(getMergedAllImportedArchive)
        .mockImplementationOnce(async () => { for (const cb of importsChanged.listeners) cb(); return merged(ONE) })
        .mockResolvedValue(merged(TWO))
      const after = await startSupply()

      expect(getMergedAllImportedArchive).toHaveBeenCalledTimes(2)
      expect(after.frame.sitesKey).not.toBe(before.frame.sitesKey)
      expect(after.frame.indices).toHaveLength(2)
      await expect(after.source.resolveSites(after.frame.sitesKey)).resolves.toEqual(TWO)
    })

    it('正: 地震ごとの読み込んだ波形も、読み込みが変わると別の名前になる', async () => {
      const event = {
        id: '2018-iburi',
        sites: ONE,
        stationCodes: ['S0'],
        frames: [{ time: '2026-12-18T12:56:00.000Z', indices: [5] }],
      }
      vi.mocked(getMergedKyoshinArchive).mockResolvedValue({ archive: event, events: [] })
      const run = async () => {
        const s = sink()
        createLocalKyoshinArchiveSource('2018-iburi', () => {}).start(s)
        await vi.waitFor(() => expect(s.enqueue).toHaveBeenCalled())
        return (s.enqueue.mock.calls[0][0] as KyoshinFrame).sitesKey
      }
      const first = await run()
      for (const cb of importsChanged.listeners) cb()
      const second = await run()
      expect(second).not.toBe(first)
    })

    it('安全弁: 終わりの欠測の印も、記録のフレームと同じ名前を持つ', async () => {
      vi.mocked(getMergedAllImportedArchive).mockResolvedValue(merged(ONE))
      const s = sink()
      createLocalKyoshinArchiveSource(ALL_IMPORTED_KYOSHIN_ID, () => {}).start(s)
      await vi.waitFor(() => expect(s.enqueue).toHaveBeenCalledTimes(2))
      const keys = s.enqueue.mock.calls.map((c) => (c[0] as KyoshinFrame).sitesKey)
      expect(new Set(keys).size).toBe(1)
    })

    it('安全弁: 新しい供給は前の版の名前には答えない（件数の違う並びを返さない）', async () => {
      vi.mocked(getMergedAllImportedArchive).mockResolvedValue(merged(ONE))
      const before = await startSupply()
      vi.mocked(getMergedAllImportedArchive).mockResolvedValue(merged(TWO))
      for (const cb of importsChanged.listeners) cb()
      const after = await startSupply()
      await expect(after.source.resolveSites(before.frame.sitesKey)).rejects.toThrow()
    })
  })

  it('安全弁: 止めた後に読み終えても知らせない（前の供給の結果を残さない）', async () => {
    let resolve: (v: null) => void = () => {}
    vi.mocked(getMergedAllImportedArchive).mockReturnValue(new Promise((r) => { resolve = r }))
    const onLoaded = vi.fn()
    const source = createLocalKyoshinArchiveSource(ALL_IMPORTED_KYOSHIN_ID, onLoaded)
    source.start(sink())
    source.stop()
    resolve(null)
    await new Promise((r) => setTimeout(r, 0))
    expect(onLoaded).not.toHaveBeenCalled()
  })
})
