// 設定の窓「地震波形データの取り込み」用フック。NIEDから利用者が手動でダウンロードした
// K-NET/KiK-net、または海底観測網（S-net・DONET・N-net。WIN32）の生ZIPを受け取り、震度時系列を算出してIndexedDBへ保存する。
// 収録済みの地震（HistoricalArchiveMeta）に当たるZIPはその地震へ紐づける（ZIPヘッダーのOrigin Timeで判定）。
// 当たらないZIPは「読み込んだ波形」として保存する（地震の一覧には足さないので、電文の取得経路は変わらない。
// 再生で使うかは設定「再生の揺れを読み込んだ波形だけで出す」で選ぶ）。
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { HistoricalArchiveIndex } from '../types/historicalArchive'
import { findCoveringArchiveSync } from '../services/localArchiveReplay'
import { historicalArchiveLabel } from '../utils/historicalArchiveLabel'
import { useMessages } from '../i18n/I18nProvider'
import { buildEventResultFromZip, parseJstTimestamp } from '../utils/knet/buildEventResultFromZip'
import { STEP_SEC_DEFAULT } from '../utils/knet/intensityCommon'
import { buildEventResultFromWin32Zip, isWin32Zip } from '../utils/seafloor/buildEventResultFromWin32Zip'
import {
  countImportedEvents, deleteImportedEvent, deleteImportedEvents, hasImportStorageError, listImportedEventSummaries, onImportsChanged,
  saveImportedEvent, saveImportedWaveforms, UNBOUND_IMPORT_ARCHIVE_ID, type ImportedEventSummary,
} from '../utils/kyoshinImportDb'

export interface KyoshinImportSummary {
  archiveId: string
  label: string
  eventCount: number
  /** 波形を保存していない地震（波形を保存する前の版で読み込んだもの）を含むか */
  missingWaveforms: boolean
}

/**
 * 取り込めなかったファイル。画面の文は理由（`kind`）から辞書で組む。理由の分からない失敗だけ、投げられた文（`message`）をそのまま出す。
 */
export type KyoshinImportFileError =
  /** 端末へ保存できなかった */
  | { fileName: string; kind: 'saveFailed' }
  /** 震度は保存できたが、生の波形を（全部は）保存できなかった（地図の下端の波形に出せない点がある） */
  | { fileName: string; kind: 'waveSaveFailed' }
  /**
   * それ以外の失敗。`message` は日本語の文、`error` は投げられたもの（鍵と引数を持てば、画面は言語の辞書で組み直す。
   * → `utils/localizedError.ts` の `screenErrorMessage`）
   */
  | { fileName: string; kind: 'other'; message: string; error: unknown }

/** 取り込めたが、読めない観測点を外したファイル。 */
export interface KyoshinImportExclusion {
  fileName: string
  /** 外した観測点の数（1 以上） */
  excludedStations: number
}

export interface UseKyoshinImportResult {
  /** インポート済みイベントが1件以上あるアーカイブだけを列挙する。 */
  summaries: KyoshinImportSummary[]
  /** 収録済みの地震に当たらず「読み込んだ波形」として保存したもの（発生時刻の昇順） */
  unbound: ImportedEventSummary[]
  /** 削除中の「読み込んだ波形」の`importId`。削除中でなければnull。 */
  deletingImportId: string | null
  /** 「読み込んだ波形」を 1 件消す */
  deleteUnbound: (importId: string) => Promise<void>
  /** ZIPの取り込み処理中か（削除中はここに含めない。ボタンの表示文言を取り違えないため）。 */
  importing: boolean
  /** 削除処理中のアーカイブID（同時に複数は削除できない前提）。削除中でなければnull。 */
  deletingArchiveId: string | null
  /** 直近の`importFiles`呼び出しで失敗したファイル（成功したファイルはここに含めない）。 */
  errors: KyoshinImportFileError[]
  /** 直近の`importFiles`呼び出しで、観測点を外して取り込んだファイル。外さずに済んだファイルは含めない。 */
  exclusions: KyoshinImportExclusion[]
  /** 直近の`deleteArchive`呼び出しが失敗したか。成功時・未実行時はfalse。 */
  deleteFailed: boolean
  /**
   * 保存先に一度でも異常があったか。`summaries`は読み取り失敗時に0件へ丸めるため、
   * 「インポート済みデータが本当に無い」のか「保存先を読めていないだけ」なのかを、これで見分ける。
   */
  storageError: boolean
  importFiles: (files: FileList) => Promise<void>
  deleteArchive: (archiveId: string) => Promise<void>
}

export function useKyoshinImport(historicalArchives: HistoricalArchiveIndex): UseKyoshinImportResult {
  const [counts, setCounts] = useState<Record<string, { count: number; missingWaveforms: boolean }>>({})
  const [importing, setImporting] = useState(false)
  const [deletingArchiveId, setDeletingArchiveId] = useState<string | null>(null)
  const [errors, setErrors] = useState<KyoshinImportFileError[]>([])
  const [exclusions, setExclusions] = useState<KyoshinImportExclusion[]>([])
  const [deleteFailed, setDeleteFailed] = useState(false)
  const [storageError, setStorageError] = useState(false)
  const [unbound, setUnbound] = useState<ImportedEventSummary[]>([])
  const [deletingImportId, setDeletingImportId] = useState<string | null>(null)

  const refresh = useCallback(() => {
    void Promise.all([
      // 件数のほかに、波形を保存していない地震があるかを見る（一覧で「波形なし」を知らせる）。要約だけを読み、波形は読まない
      Promise.all(historicalArchives.map(async (a) => {
        const count = await countImportedEvents(a.id)
        const list = count > 0 ? await listImportedEventSummaries(a.id) : []
        return [a.id, { count, missingWaveforms: list.some((s) => !((s.waveformCount ?? 0) > 0)) }] as const
      })),
      listImportedEventSummaries(UNBOUND_IMPORT_ARCHIVE_ID),
    ])
      .then(([pairs, unboundList]) => {
        setCounts(Object.fromEntries(pairs))
        setUnbound(unboundList)
        setStorageError(hasImportStorageError())
      })
  }, [historicalArchives])

  // 設定の窓は常時マウントされたまま非表示になるだけなので、一定間隔で問い合わせる作りにすると
  // 開いていない間もIndexedDBを叩き続ける（DiagnosticLogRowと同じ理由でpub/subにする）。
  useEffect(() => {
    refresh()
    return onImportsChanged(refresh)
  }, [refresh])

  // 地震の名前は画面の言語で出す（→ `utils/historicalArchiveLabel.ts`）
  const archiveWords = useMessages().settings.replay.archives
  const summaries = useMemo<KyoshinImportSummary[]>(
    () => historicalArchives
      .map((a) => ({
        archiveId: a.id, label: historicalArchiveLabel(a, archiveWords),
        eventCount: counts[a.id]?.count ?? 0, missingWaveforms: counts[a.id]?.missingWaveforms ?? false,
      }))
      .filter((s) => s.eventCount > 0),
    [historicalArchives, counts, archiveWords],
  )

  const importFiles = useCallback(async (files: FileList) => {
    setImporting(true)
    try {
      // ファイルごとに独立してtry/catchする: 複数ファイルを一括選択した場合、1件の失敗
      // （対応するアーカイブが無い・破損したZIP等）で残りの取り込みを無駄にしないため
      // （capture-kyoshin-waveform.tsのイベント単位try/catchと同じ考え方）。
      const fileErrors: KyoshinImportFileError[] = []
      const fileExclusions: KyoshinImportExclusion[] = []
      for (const file of Array.from(files)) {
        try {
          const zip = new Uint8Array(await file.arrayBuffer())
          // 海底観測網（S-net・DONET・N-net）の WIN32 の ZIP か、K-NET/KiK-net の ASCII の ZIP かを中身の名前で見分ける
          const { event, excludedStations, waveforms } = isWin32Zip(zip)
            ? buildEventResultFromWin32Zip(zip, STEP_SEC_DEFAULT)
            : buildEventResultFromZip(zip, STEP_SEC_DEFAULT)
          const originTime = parseJstTimestamp(event.originTimeJst)
          const meta = findCoveringArchiveSync(historicalArchives, originTime, new Date(originTime.getTime() + 1))
          const archiveId = meta?.id ?? UNBOUND_IMPORT_ARCHIVE_ID
          if (!(await saveImportedEvent(archiveId, event, excludedStations, file.name))) {
            fileErrors.push({ fileName: file.name, kind: 'saveFailed' })
            continue
          }
          // 震度を保存してから、生の波形を別に保存する。入らなくても震度は残し、波形が無いことを知らせる
          if (!(await saveImportedWaveforms(archiveId, event.originTimeJst, waveforms))) {
            fileErrors.push({ fileName: file.name, kind: 'waveSaveFailed' })
          }
          // 保存まで済んだものだけ知らせる（失敗したファイルはエラーの側に出る）
          if (excludedStations > 0) fileExclusions.push({ fileName: file.name, excludedStations })
        } catch (err) {
          fileErrors.push({ fileName: file.name, kind: 'other', message: err instanceof Error ? err.message : String(err), error: err })
        }
      }
      setErrors(fileErrors)
      setExclusions(fileExclusions)
    } finally {
      setImporting(false)
    }
  }, [historicalArchives])

  const deleteArchive = useCallback(async (archiveId: string) => {
    setDeletingArchiveId(archiveId)
    setDeleteFailed(false)
    try {
      if (!(await deleteImportedEvents(archiveId))) {
        setDeleteFailed(true)
      }
    } finally {
      setDeletingArchiveId(null)
    }
  }, [])

  const deleteUnbound = useCallback(async (importId: string) => {
    setDeletingImportId(importId)
    setDeleteFailed(false)
    try {
      if (!(await deleteImportedEvent(importId))) setDeleteFailed(true)
    } finally {
      setDeletingImportId(null)
    }
  }, [])

  return {
    summaries, unbound, importing, deletingArchiveId, deletingImportId, errors, exclusions, deleteFailed, storageError,
    importFiles, deleteArchive, deleteUnbound,
  }
}
