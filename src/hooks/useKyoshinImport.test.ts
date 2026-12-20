// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, waitFor, cleanup, act } from '@testing-library/react'
import type { HistoricalArchiveIndex, HistoricalArchiveMeta } from '../types/historicalArchive'
import type { EventResult } from '../utils/knet/kyoshinEventMerge'

vi.mock('../services/localArchiveReplay', () => ({ findCoveringArchiveSync: vi.fn() }))
vi.mock('../utils/knet/buildEventResultFromZip', () => ({
  buildEventResultFromZip: vi.fn(),
  parseJstTimestamp: vi.fn(),
}))
// 中身を見分ける isWin32Zip は本物だと ZIP を開くので、偽のバイトを渡すこのテストでは K-NET の側へ回す形に置き換える
vi.mock('../utils/seafloor/buildEventResultFromWin32Zip', () => ({
  isWin32Zip: vi.fn(() => false),
  buildEventResultFromWin32Zip: vi.fn(),
}))
vi.mock('../utils/kyoshinImportDb', () => ({
  UNBOUND_IMPORT_ARCHIVE_ID: 'imported-waveforms',
  countImportedEvents: vi.fn(),
  deleteImportedEvent: vi.fn(),
  deleteImportedEvents: vi.fn(),
  listImportedEventSummaries: vi.fn(),
  saveImportedEvent: vi.fn(),
  saveImportedWaveforms: vi.fn(),
  onImportsChanged: vi.fn(() => () => {}),
  hasImportStorageError: vi.fn(() => false),
}))

import { findCoveringArchiveSync } from '../services/localArchiveReplay'
import { buildEventResultFromZip, parseJstTimestamp } from '../utils/knet/buildEventResultFromZip'
import {
  countImportedEvents, deleteImportedEvent, deleteImportedEvents, listImportedEventSummaries, saveImportedEvent, saveImportedWaveforms, hasImportStorageError,
  type ImportedEventSummary,
} from '../utils/kyoshinImportDb'
import { buildEventResultFromWin32Zip, isWin32Zip } from '../utils/seafloor/buildEventResultFromWin32Zip'
import { useKyoshinImport } from './useKyoshinImport'

const mockIsWin32 = vi.mocked(isWin32Zip)
const mockBuildWin32 = vi.mocked(buildEventResultFromWin32Zip)

const mockListUnbound = vi.mocked(listImportedEventSummaries)
const mockDeleteOne = vi.mocked(deleteImportedEvent)

const mockFindCovering = vi.mocked(findCoveringArchiveSync)
const mockBuildEvent = vi.mocked(buildEventResultFromZip)
const mockParseJst = vi.mocked(parseJstTimestamp)
const mockCount = vi.mocked(countImportedEvents)
const mockDelete = vi.mocked(deleteImportedEvents)
const mockSave = vi.mocked(saveImportedEvent)
const mockSaveWaves = vi.mocked(saveImportedWaveforms)
const mockHasStorageError = vi.mocked(hasImportStorageError)

const archives: HistoricalArchiveIndex = [
  { id: '2018-osaka', label: '2018年大阪府北部地震', description: 'test', from: '2018-06-17T15:00:00Z', to: '2018-06-19T15:00:00Z', coveredRanges: [{ from: '2018-06-17T15:00:00Z', to: '2018-06-19T15:00:00Z' }], firstEventTime: '2018-06-17T22:58:00Z' },
]

function makeEvent(originTimeJst: string): EventResult {
  return { originTimeJst, stationSeries: [{ stationCode: 'AAA', latitude: 1, longitude: 1, points: [] }], peakIntensity: 5.0 }
}

function makeBuild(originTimeJst: string, excludedStations = 0) {
  return { event: makeEvent(originTimeJst), excludedStations, excluded: Array.from({ length: excludedStations }, (_, i) => ({ station: `S${i}`, reason: 'テスト', reasonText: { key: 'knetExcludedUnreadable', args: ['テスト'] } })), waveforms: [] }
}

/** Array.from(files)で回せれば十分なため、実際のFileListは作らずFile配列で代用する。 */
function fakeFileList(files: File[]): FileList {
  return files as unknown as FileList
}

afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  mockCount.mockResolvedValue(0)
  mockListUnbound.mockResolvedValue([])
  mockHasStorageError.mockReturnValue(false)
  mockIsWin32.mockReturnValue(false)
  mockSaveWaves.mockResolvedValue(true)
})

describe('useKyoshinImport', () => {
  it('正: 対応するアーカイブが見つかれば保存し、errorsは空になる', async () => {
    mockBuildEvent.mockReturnValue(makeBuild('20180618075834'))
    mockParseJst.mockReturnValue(new Date('2018-06-18T07:58:34+09:00'))
    mockFindCovering.mockReturnValue(archives[0] as HistoricalArchiveMeta)
    mockSave.mockResolvedValue(true)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([new File([new Uint8Array([1, 2, 3])], 'osaka.zip')]))
    })

    expect(result.current.errors).toEqual([])
    expect(mockSave).toHaveBeenCalledWith('2018-osaka', expect.objectContaining({ originTimeJst: '20180618075834' }), 0, 'osaka.zip')
  })

  // 覆した: 以前は収録済みの地震に当たらない ZIP を `noArchive` で断っていた。任意の日時の再生に波形を重ねるため、
  // 地震の一覧へは足さずに「読み込んだ波形」として保存する（2026-12-19 ユーザー選択「端末に保存する切り替え (Recommended)」）
  it('対照: 対応するアーカイブが見つからなければ「読み込んだ波形」として保存し、外した数も渡す', async () => {
    mockBuildEvent.mockReturnValue(makeBuild('20261218215500', 2))
    mockParseJst.mockReturnValue(new Date('2026-12-18T21:55:00+09:00'))
    mockFindCovering.mockReturnValue(null)
    mockSave.mockResolvedValue(true)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([new File([new Uint8Array([1])], 'hokkaido.zip')]))
    })

    expect(result.current.errors).toEqual([])
    expect(mockSave).toHaveBeenCalledWith('imported-waveforms', expect.objectContaining({ originTimeJst: '20261218215500' }), 2, 'hokkaido.zip')
  })

  it('正: 「読み込んだ波形」を一覧に出し、1 件ずつ消せる', async () => {
    const item: ImportedEventSummary = {
      importId: 'imported-waveforms:20261218215500', archiveId: 'imported-waveforms', originTimeJst: '20261218215500',
      stationCount: 607, excludedStations: 3, startMs: 1, endMs: 2,
    }
    mockListUnbound.mockResolvedValue([item])
    mockDeleteOne.mockResolvedValue(true)
    const { result } = renderHook(() => useKyoshinImport(archives))
    await waitFor(() => expect(result.current.unbound).toEqual([item]))
    await act(async () => {
      await result.current.deleteUnbound(item.importId)
    })
    expect(mockDeleteOne).toHaveBeenCalledWith(item.importId)
    expect(result.current.deleteFailed).toBe(false)
  })

  it('安全弁: 「読み込んだ波形」を消せなければ deleteFailed が立つ', async () => {
    mockDeleteOne.mockResolvedValue(false)
    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.deleteUnbound('imported-waveforms:20261218215500')
    })
    expect(result.current.deleteFailed).toBe(true)
  })

  it('安全弁: 複数ファイル中の1件が失敗しても、他のファイルは正常に処理される', async () => {
    mockParseJst.mockReturnValue(new Date('2018-06-18T07:58:34+09:00'))
    mockBuildEvent.mockImplementation((zip) => {
      const marker = new Uint8Array(zip)[0]
      if (marker === 0) throw new Error('パースに失敗しました')
      return makeBuild('20180618075834')
    })
    mockFindCovering.mockReturnValue(archives[0] as HistoricalArchiveMeta)
    mockSave.mockResolvedValue(true)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([
        new File([new Uint8Array([0])], 'broken.zip'),
        new File([new Uint8Array([1])], 'ok.zip'),
      ]))
    })

    expect(result.current.errors).toHaveLength(1)
    expect(result.current.errors[0].fileName).toBe('broken.zip')
    expect(mockSave).toHaveBeenCalledTimes(1)
  })

  it('正: 海底観測網の WIN32 の ZIP は WIN32 の読み取りへ回し、K-NET の読み取りは呼ばない', async () => {
    mockIsWin32.mockReturnValue(true)
    mockBuildWin32.mockReturnValue({ ...makeBuild('20261218215454', 1), network: 'S-net', incomplete: [] })
    mockParseJst.mockReturnValue(new Date('2026-12-18T21:54:54+09:00'))
    mockFindCovering.mockReturnValue(null)
    mockSave.mockResolvedValue(true)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([new File([new Uint8Array([1])], 'snet.zip')]))
    })

    expect(result.current.errors).toEqual([])
    expect(mockBuildEvent).not.toHaveBeenCalled()
    expect(mockSave).toHaveBeenCalledWith('imported-waveforms', expect.objectContaining({ originTimeJst: '20261218215454' }), 1, 'snet.zip')
  })

  it('正: 観測点を外して取り込んだファイルは exclusions に積まれ、保存もされる', async () => {
    mockBuildEvent.mockReturnValue(makeBuild('20180618075834', 3))
    mockParseJst.mockReturnValue(new Date('2018-06-18T07:58:34+09:00'))
    mockFindCovering.mockReturnValue(archives[0] as HistoricalArchiveMeta)
    mockSave.mockResolvedValue(true)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([new File([new Uint8Array([1])], 'osaka.zip')]))
    })

    expect(result.current.exclusions).toEqual([{ fileName: 'osaka.zip', excludedStations: 3 }])
    expect(result.current.errors).toEqual([])
    expect(mockSave).toHaveBeenCalledTimes(1)
  })

  it('対照: 外さずに済んだファイルは exclusions に積まれない', async () => {
    mockBuildEvent.mockReturnValue(makeBuild('20180618075834', 0))
    mockParseJst.mockReturnValue(new Date('2018-06-18T07:58:34+09:00'))
    mockFindCovering.mockReturnValue(archives[0] as HistoricalArchiveMeta)
    mockSave.mockResolvedValue(true)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([new File([new Uint8Array([1])], 'osaka.zip')]))
    })

    expect(result.current.exclusions).toEqual([])
  })

  it('安全弁: 保存に失敗したファイルは、観測点を外していても exclusions には積まずエラーへ回す', async () => {
    mockBuildEvent.mockReturnValue(makeBuild('20180618075834', 2))
    mockParseJst.mockReturnValue(new Date('2018-06-18T07:58:34+09:00'))
    mockFindCovering.mockReturnValue(archives[0] as HistoricalArchiveMeta)
    mockSave.mockResolvedValue(false)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([new File([new Uint8Array([1])], 'osaka.zip')]))
    })

    expect(result.current.exclusions).toEqual([])
    expect(result.current.errors).toHaveLength(1)
    // 震度を保存できなければ、波形は保存しに行かない
    expect(mockSaveWaves).not.toHaveBeenCalled()
  })

  it('正: 震度を保存してから、生の波形をその地震へ別に保存する', async () => {
    mockBuildEvent.mockReturnValue(makeBuild('20180618075834', 0))
    mockParseJst.mockReturnValue(new Date('2018-06-18T07:58:34+09:00'))
    mockFindCovering.mockReturnValue(archives[0] as HistoricalArchiveMeta)
    mockSave.mockResolvedValue(true)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([new File([new Uint8Array([1])], 'osaka.zip')]))
    })

    expect(mockSaveWaves).toHaveBeenCalledWith('2018-osaka', '20180618075834', [])
    expect(result.current.errors).toEqual([])
  })

  it('安全弁: 波形だけ保存できなければ、震度は残して「波形を保存できなかった」を出す', async () => {
    mockBuildEvent.mockReturnValue(makeBuild('20180618075834', 0))
    mockParseJst.mockReturnValue(new Date('2018-06-18T07:58:34+09:00'))
    mockFindCovering.mockReturnValue(archives[0] as HistoricalArchiveMeta)
    mockSave.mockResolvedValue(true)
    mockSaveWaves.mockResolvedValue(false)

    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.importFiles(fakeFileList([new File([new Uint8Array([1])], 'osaka.zip')]))
    })

    expect(mockSave).toHaveBeenCalledTimes(1)
    expect(result.current.errors).toEqual([{ fileName: 'osaka.zip', kind: 'waveSaveFailed' }])
  })

  it('正: deleteArchiveが成功すればdeleteFailedはfalseのまま', async () => {
    mockDelete.mockResolvedValue(true)
    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.deleteArchive('2018-osaka')
    })
    expect(result.current.deleteFailed).toBe(false)
  })

  it('安全弁: deleteArchiveが失敗したらdeleteFailedが立つ', async () => {
    mockDelete.mockResolvedValue(false)
    const { result } = renderHook(() => useKyoshinImport(archives))
    await act(async () => {
      await result.current.deleteArchive('2018-osaka')
    })
    expect(result.current.deleteFailed).toBe(true)
  })

  it('安全弁: 保存先の読み取りに問題があれば、summariesが0件でもstorageErrorで見分けられる', async () => {
    mockCount.mockResolvedValue(0)
    mockHasStorageError.mockReturnValue(true)
    const { result } = renderHook(() => useKyoshinImport(archives))
    await waitFor(() => expect(result.current.storageError).toBe(true))
    expect(result.current.summaries).toEqual([])
  })
})
