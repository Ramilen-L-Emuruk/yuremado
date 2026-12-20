// ローカル限定生成の強震モニタ風リプレイデータ（scripts/capture-kyoshin-waveform.ts の出力）から
// フレームを供給する KyoshinSource。
//
// 出力ファイル（public/data/historical-archives-kyoshin/*.json）はNIED K-NET/KiK-netの再配布禁止
// 規約のためリポジトリに含めない（.gitignore対象）。したがって通常の配信環境では対象ファイルが
// 常に存在せず、この供給元は「何も供給しない」に静かに倒れる（従来どおり「リアルタイム震度」タブが
// 空のまま。regression ではない）。実行者本人がローカルで生成した場合にのみ実データを供給する。
//
// フレームは全件を一度に enqueue する。時刻ペースは呼び出し側の frame queue
// （useKyoshinRealtime の drainLatest(serverDate())）が担い、serverDate() はリプレイ中
// Date.now() + replayOffset を返す（clock.ts）ため、実際の地震発生当時のUTC時刻をそのまま
// frame.time に使えば、通常のリプレイ速度で自然に1件ずつ放出される
// （kyoshinSource.ts の「フレーム列が一度に手に入る供給元」という設計意図どおり）。

import type { SiteCoords } from './kyoshin'
import type { KyoshinFrame, KyoshinSource } from './kyoshinSource'
import type { LocalKyoshinArchive } from '../types/localKyoshinArchive'
import { serverDate } from '../utils/clock'
import { getMergedAllImportedArchive, getMergedKyoshinArchive, onImportsChanged, type ImportedEventDetail } from '../utils/kyoshinImportDb'
import { STEP_SEC_DEFAULT } from '../utils/knet/intensityCommon'
import { KNET_PRETRIGGER_SEC } from '../utils/knet/knetAscii'
import { computeQuietFill } from '../utils/knet/recordGapFill'
import {
  WARMUP_BLOCK_SEC,
  WARMUP_MAX_BLOCKS,
  mayStopWarmup,
  firstContinuousIndex,
} from '../utils/kyoshinWarmup'
import { log } from '../utils/logger'
import { fetchJsonOutcome, outcomeJson, type JsonOutcome } from '../utils/fetchWithTimeout'
import { DATA_FETCH_TIMEOUT_MS } from '../utils/fetchJson'

/**
 * 収録ぶんのフレームから、検知エンジンの助走に使う区間を切り出す。
 *
 * 再生開始時刻より前のフレームを末尾から遡り、静穏なフレームに行き当たったらそこを始点にする
 * （規則と根拠は `utils/kyoshinWarmup`）。Yahoo 経由と違って取得が要らないぶん、遡りは
 * ブロック単位ではなく 1 フレーム単位で見る。上限だけは同じ長さを掛ける。
 */
export function selectWarmupFrames(frames: readonly KyoshinFrame[], startMs: number): KyoshinFrame[] {
  const limitMs = startMs - WARMUP_MAX_BLOCKS * WARMUP_BLOCK_SEC * 1000
  const past = frames.filter((f) => {
    const t = f.time.getTime()
    return t < startMs && t >= limitMs
  })
  let from = 0
  for (let i = past.length - 1; i >= 0; i--) {
    if (mayStopWarmup((startMs - past[i].time.getTime()) / 1000, past[i].indices)) { from = i; break }
  }
  const picked = past.slice(from)
  return picked.slice(firstContinuousIndex(picked.map((f) => f.time.getTime())))
}

const fileUrl = (id: string): string => `${import.meta.env.BASE_URL}data/historical-archives-kyoshin/${id}.json`

/**
 * 「読み込んだ波形をすべて合わせたもの」を指す供給の id（設定「再生の揺れを読み込んだ波形だけで出す」）。
 * 収録済みの地震の id とは別で、静的ファイルは探さない（端末に読み込んだ波形だけが元）。
 */
export const ALL_IMPORTED_KYOSHIN_ID = 'imported-all'

/** 記録が続いている区間（epoch ms、両端を含む）。 */
export interface LocalKyoshinRange {
  startMs: number
  endMs: number
}

/**
 * 読み込みの結果（画面の状態の行と、録画の道具が読む `window.__replay.kyoshin()` に出す）。
 * `none` は元が無い（読み込んだ波形が 0 件・静的ファイルが未生成）、`failed` は読めなかった。
 */
export type LocalKyoshinLoadReport =
  | {
      kind: 'found'
      stationCount: number
      frameCount: number
      /** フレームが続いている区間（時刻順）。間の空いた地震は別の区間になる */
      ranges: LocalKyoshinRange[]
      /**
       * 合わせた波形ごとの要約と、観測点ごとのいちばん大きいリアルタイム震度（地図の下端の波形が観測点を選ぶのに使う）。
       * 静的ファイル（取得スクリプトの出力）から読んだときは空
       */
      events: ImportedEventDetail[]
      /**
       * 観測点ごとに海底の観測網の点か（観測点の並びと同じ順。供給の観測点集合 `sitesKey` に属する）。海底の点が無ければ null。
       * 海底の点は地図に出すだけで、揺れ検知には渡さない
       */
      seafloor: boolean[] | null
      /**
       * 観測点ごとの静かな段（記録の頭のいちばん低い段。記録の無い点は -1。並びは `seafloor` と同じ）。
       * 揺れ検知に渡すときだけ、記録の外の時間をこれで埋める（→ `utils/knet/recordGapFill.ts`）
       */
      quietFill: number[]
      /** 観測点コード（並びは `seafloor` と同じ）。地図の下端の波形が、震度の並びから観測点を引くのに使う */
      stationCodes: readonly string[]
    }
  | { kind: 'none' }
  | { kind: 'failed' }

/** フレームの時刻から、続いている区間を組む（刻みより広く空いたら区間を分ける）。 */
export function frameRanges(timesMs: readonly number[], stepMs: number): LocalKyoshinRange[] {
  const ranges: LocalKyoshinRange[] = []
  for (const t of timesMs) {
    const last = ranges[ranges.length - 1]
    if (last && t - last.endMs <= stepMs) last.endMs = Math.max(last.endMs, t)
    else ranges.push({ startMs: t, endMs: t })
  }
  return ranges
}

/**
 * 区間の終わりの 1 刻み後ろに、全観測点を欠測（-1）にしたフレームを足す。
 *
 * **記録の終わった後も最後の震度を出し続けない**ため。足さないと、キューは次のフレームまで最後のフレームを
 * 画面に残すので、記録の範囲外の時刻に「揺れが続いている」ように見える。欠測は震度 0 ではないので、
 * 地図は点を消し、検知は数えない。再生の始まりより前の地震の記録が「いまの値」として出るのもこれで防ぐ
 * （キューは始まりの時刻までのフレームのうち最後のものを出すので、それが前の地震の欠測の印になる）。
 */
export function withEndMarkers(
  frames: readonly KyoshinFrame[], ranges: readonly LocalKyoshinRange[], siteCount: number, sitesKey: string,
): KyoshinFrame[] {
  const stepMs = STEP_SEC_DEFAULT * 1000
  const markers: KyoshinFrame[] = ranges.map((r) => {
    const time = new Date(r.endMs + stepMs)
    return { time, dataTime: time.toISOString(), sitesKey, indices: new Array<number>(siteCount).fill(-1) }
  })
  return [...frames, ...markers].sort((a, b) => a.time.getTime() - b.time.getTime())
}

/**
 * 取得結果。「未生成」（正常系・無警告）と「取得できたが壊れている／通信が失敗した」
 * （異常系・`setStalled(true)`で可視化する）を呼び出し側が区別できるようにする。
 */
type LoadResult =
  | {
      kind: 'found'; archive: LocalKyoshinArchive; events: ImportedEventDetail[]; prepared?: PreparedFrames
      /** フレームの観測点集合の名前（`KyoshinFrame.sitesKey`）。読み込んだ波形から組んだものは中身の版ごとに変わる（{@link importedSitesKey}） */
      sitesKey: string
    }
  /** 404、または開発サーバーのSPAフォールバック。通常の配信環境で常に起きる正常系。 */
  | { kind: 'not-generated' }
  /** ネットワーク層の失敗・5xx等・JSON解析失敗・構造不正。ファイルが存在するのに壊れている場合を含む。 */
  | { kind: 'failed'; retryable: boolean }

// id ごとにキャッシュ（同一アーカイブへの再生ジャンプで毎回 fetch し直さない）。
// 'not-generated'・'found'・retryable=false の'failed'（JSON解析失敗・構造不正。ファイルの
// 中身が変わらない限り再取得しても同じ結果になる）はキャッシュする。retryable=trueの'failed'
// （ネットワーク層の失敗・5xx等、一過性の可能性がある）はキャッシュしない
// （kyoshin.ts の fetchSiteList と同じ方針: 失敗したPromiseを残すと一時的な障害が
// セッション終了まで固定されてしまう）。
const cache = new Map<string, Promise<LoadResult>>()

/** テスト用。テスト間で確実に状態を切り離す。 */
export function clearLocalKyoshinArchiveCache(): void {
  cache.clear()
}

function isLocalKyoshinArchive(raw: unknown): raw is LocalKyoshinArchive {
  if (typeof raw !== 'object' || raw === null) return false
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string') return false
  if (!Array.isArray(r.sites) || !r.sites.every((s) => Array.isArray(s) && s.length === 2 && s.every((n) => typeof n === 'number'))) return false
  if (!Array.isArray(r.stationCodes) || r.stationCodes.length !== r.sites.length) return false
  if (!Array.isArray(r.frames) || r.frames.length === 0) return false
  return r.frames.every((f) => {
    if (typeof f !== 'object' || f === null) return false
    const frame = f as Record<string, unknown>
    return typeof frame.time === 'string'
      && Array.isArray(frame.indices)
      && frame.indices.length === (r.sites as unknown[]).length
      && frame.indices.every((n) => typeof n === 'number')
  })
}

// ブラウザ内インポート（IndexedDB）で新規保存・削除が起きたら、静的ファイルとの優先順位判定
// （下記loadLocalKyoshinArchive）をやり直す必要があるため、キャッシュ全体を破棄する。
// アーカイブは高々数件なので、id単位で追跡せず一律クリアで十分（detectionDiagnosticsDbと違い
// このキャッシュは「取得結果」のキャッシュであり、インポート内容の変化は取得結果に直結する）。
//
// 注意: 再生中のKyoshinSourceが既にenqueue済みのフレームを持っている場合、この破棄は
// 「次にstart()されたとき（再生位置のジャンプ等）」に新しいデータを反映させるだけで、
// 稼働中のソースへ即座に反映（ホットリロード）はしない。稼働中のフレームキューへ過去分を
// 再投入すると、時刻順キュー（kyoshinFrameQueue）が「到来済みのフレーム」として即座に
// 消費してしまい、表示が巻き戻る恐れがあるため、意図的に見送っている。
//
// 読み込みが変わるたびに版を進め、読み込んだ波形から組んだフレームの観測点集合の名前に付ける。
// 観測点の並びを取り直すのは名前が変わったときだけ（useKyoshinRealtime の applyFrame）なので、
// 名前を id のまま固定すると、読み足した後の始め直しで古い並びが残り、件数が合わずに検知が止まる。
let importVersion = 0
onImportsChanged(() => {
  importVersion += 1
  cache.clear()
})

/** 読んでいる間に読み込みが変わったときに読み直す回数の上限 */
const IMPORT_RELOAD_MAX_ATTEMPTS = 3

/** 読み込んだ波形から組んだフレームの観測点集合の名前（読み込みの版ごとに変わる） */
function importedSitesKey(id: string, version: number): string {
  return `${id}#${version}`
}

/** IndexedDBにインポート済みのイベントを統合したアーカイブを試す。未インポートならnull。 */
async function loadFromImportDb(id: string, sitesKey: string): Promise<LoadResult | null> {
  let merged: Awaited<ReturnType<typeof getMergedKyoshinArchive>>
  try {
    merged = await getMergedKyoshinArchive(id, STEP_SEC_DEFAULT)
  } catch (err) {
    log.warn(`[kyoshinLocalArchive] ${id} のインポート済みデータ取得に失敗しました（IndexedDB）`, err)
    return { kind: 'failed', retryable: true }
  }
  if (merged === null) return null
  if (!isLocalKyoshinArchive(merged.archive)) {
    // mergeEventsの出力なので通常はここに来ないが、念のため静的ファイルと同じ構造検証を通す。
    log.warn(`[kyoshinLocalArchive] ${id} のインポート済みデータの統合結果が不正です`)
    return { kind: 'failed', retryable: false }
  }
  return { kind: 'found', archive: merged.archive, events: merged.events, sitesKey }
}

/** 読み込んだ波形をすべて合わせる（{@link ALL_IMPORTED_KYOSHIN_ID}）。1 件も無ければ「未生成」。静的ファイルは探さない。 */
async function loadAllImported(sitesKey: string): Promise<LoadResult> {
  let merged
  try {
    merged = await getMergedAllImportedArchive(ALL_IMPORTED_KYOSHIN_ID, STEP_SEC_DEFAULT)
  } catch (err) {
    log.warn('[kyoshinLocalArchive] 読み込んだ波形の取得に失敗しました（IndexedDB）', err)
    return { kind: 'failed', retryable: true }
  }
  if (merged === null) return { kind: 'not-generated' }
  if (!isLocalKyoshinArchive(merged.archive)) {
    log.warn('[kyoshinLocalArchive] 読み込んだ波形の統合結果が不正です')
    return { kind: 'failed', retryable: false }
  }
  return { kind: 'found', archive: merged.archive, events: merged.events, sitesKey }
}

/** 供給へ流す形に組んだフレーム。読み込みの控えと一緒に持ち、再生の始め直しのたびに組み直さない */
interface PreparedFrames {
  /** 流すフレーム（時刻順。読み込んだ波形すべての供給では終わりの欠測の印を含む） */
  frames: KyoshinFrame[]
  /** 記録が続いている区間 */
  ranges: LocalKyoshinRange[]
  /** 記録のフレーム数（欠測の印を含まない） */
  recordedCount: number
  /** 観測点ごとの静かな段（{@link LocalKyoshinLoadReport} の `quietFill`） */
  quietFill: number[]
}

function prepareFrames(id: string, sitesKey: string, archive: LocalKyoshinArchive): PreparedFrames {
  const recorded: KyoshinFrame[] = archive.frames.map((frame) => ({
    time: new Date(frame.time),
    dataTime: frame.time,
    sitesKey,
    indices: frame.indices,
  }))
  const ranges = frameRanges(recorded.map((f) => f.time.getTime()), STEP_SEC_DEFAULT * 1000)
  const frames = id === ALL_IMPORTED_KYOSHIN_ID ? withEndMarkers(recorded, ranges, archive.sites.length, sitesKey) : recorded
  return { frames, ranges, recordedCount: recorded.length, quietFill: computeQuietFill(archive.frames, archive.sites.length) }
}

/**
 * 流し始める位置。再生の始まりより十分前（`ENQUEUE_LOOKBACK_MS`）の最後のフレームから後ろだけを積む。
 * 始まりより前のフレームはキューが最後の 1 枚しか出さないので、全部積んでも捨てられるだけ（助走は別に切り出す）。
 * 前を積まないぶん、読み込んだ波形が多くてもキューに積む数が始まりより後ろの分で済む。
 */
const ENQUEUE_LOOKBACK_MS = 10_000
export function firstFrameToEnqueue(frames: readonly KyoshinFrame[], startMs: number): number {
  const limit = startMs - ENQUEUE_LOOKBACK_MS
  let lo = 0
  let hi = frames.length
  // time <= limit の最後の位置を二分探索で探す（frames は時刻順）
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (frames[mid].time.getTime() <= limit) lo = mid + 1
    else hi = mid
  }
  return Math.max(0, lo - 1)
}

function loadLocalKyoshinArchive(id: string): Promise<LoadResult> {
  const cached = cache.get(id)
  if (cached) return cached

  const promise = (async (): Promise<LoadResult> => {
    // 版は読み始めに取り、読み終えたときに進んでいたら読み直す。読んでいる間に読み込みが変わると、
    // 新しい中身に古い版の名前が付き、前の再生の古い観測点の並びが使い回される（件数が食い違って検知が止まる）
    for (let attempt = 0; ; attempt++) {
      const version = importVersion
      const importedKey = importedSitesKey(id, version)
      const loaded = id === ALL_IMPORTED_KYOSHIN_ID
        ? await loadAllImported(importedKey)
        : (await loadFromImportDb(id, importedKey)) ?? (await loadStaticFile(id))
      // 読み直すのは読み込んだ波形から組んだときだけ（静的ファイルは版に依らないので取り直さない）。
      // 読み込みが続けて変わり続ける間は追いかけ続けない（上限の後は、読み終えた中身を版の進んだ後の名前で返す）
      const fromImports = id === ALL_IMPORTED_KYOSHIN_ID || (loaded.kind === 'found' && loaded.sitesKey === importedKey)
      if (fromImports && version !== importVersion && attempt < IMPORT_RELOAD_MAX_ATTEMPTS) continue
      const result: LoadResult = loaded.kind === 'found' && loaded.sitesKey === importedKey && version !== importVersion
        ? { ...loaded, sitesKey: importedSitesKey(id, importVersion) }
        : loaded
      return result.kind === 'found' ? { ...result, prepared: prepareFrames(id, result.sitesKey, result.archive) } : result
    }
  })()

  cache.set(id, promise)
  promise.then((result) => {
    if (result.kind === 'failed' && result.retryable) cache.delete(id)
  })
  return promise
}

/**
 * 記録の先頭を直す前の取得スクリプトが書いたファイル（`recordStartCorrected` の無いもの）は、フレームの時刻を
 * 15 秒早める（`knet/knetAscii.ts` の `KNET_PRETRIGGER_SEC`）。印のあるものはそのまま返す（二重に早めない）。
 */
export function correctStaticRecordStart(archive: LocalKyoshinArchive): LocalKyoshinArchive {
  if (archive.recordStartCorrected) return archive
  return {
    ...archive,
    recordStartCorrected: true,
    frames: archive.frames.map((f) => ({
      ...f,
      time: new Date(new Date(f.time).getTime() - KNET_PRETRIGGER_SEC * 1000).toISOString(),
    })),
  }
}

/** 静的ファイル（capture-kyoshin-waveform.tsの出力）から取得する（従来からの経路）。 */
function loadStaticFile(id: string): Promise<LoadResult> {
  return (async (): Promise<LoadResult> => {
    let res: JsonOutcome
    try {
      // 同じ配信元の静的ファイルなので、生成データと同じ上限（遅い回線の見積もり）を使う。
      // 上限に当たったものも、通信の失敗と同じく取り直しの余地があるものとして扱う。
      // **読むのは下の判定を全部通る応答だけ**（404・SPA フォールバックの HTML・5xx は読まない）。
      res = await fetchJsonOutcome(
        fileUrl(id),
        { timeoutMs: DATA_FETCH_TIMEOUT_MS, signal: null },
        (r) => r.ok && (r.headers?.get('content-type') ?? '').includes('application/json'),
      )
    } catch (err) {
      // ネットワーク層の失敗（オフライン・一過性の接続断等）。再試行の余地があるためキャッシュしない。
      log.warn(`[kyoshinLocalArchive] ${id}.json の取得に失敗しました（ネットワーク層）`, err)
      return { kind: 'failed', retryable: true }
    }
    // 404 = 未生成。通常の配信環境で常に起きる正常系のため、ログを出さない。
    if (res.status === 404) return { kind: 'not-generated' }
    // 開発サーバー（vite）は静的ファイルが無いGETをSPAフォールバックでindex.html（200・text/html）を
    // 返す。本番の静的配信では同じ状況は404になるため、これも「未生成」と同じ静かな扱いにする
    // （実機確認で判明: この判定が無いと、他の3件のアーカイブを再生するたびに毎回
    // 「JSON解析に失敗しました」という誤った警告が出る）。
    const contentType = res.headers?.get('content-type') ?? ''
    if (!contentType.includes('application/json')) return { kind: 'not-generated' }
    if (!res.ok) {
      // 404以外の失敗（5xx等）。未生成とは異なり本来なら取得できるはずのファイルが取れていない
      // ため、無警告で諦めず記録し、再試行の余地を残す。
      log.warn(`[kyoshinLocalArchive] ${id}.json の取得に失敗しました (status=${res.status})`)
      return { kind: 'failed', retryable: true }
    }
    let raw: unknown
    try {
      raw = outcomeJson<unknown>(res)
    } catch (err) {
      log.warn(`[kyoshinLocalArchive] ${id}.json のJSON解析に失敗しました`, err)
      return { kind: 'failed', retryable: false }
    }
    if (!isLocalKyoshinArchive(raw)) {
      log.warn(`[kyoshinLocalArchive] ${id}.json の構造が不正です（capture-kyoshin-waveform.ts のバージョン不一致等）`)
      return { kind: 'failed', retryable: false }
    }
    // 静的ファイルは中身が変わらないので、名前は id のまま
    return { kind: 'found', archive: correctStaticRecordStart(raw), events: [], sitesKey: id }
  })()
}

/**
 * ローカル限定の強震モニタ風リプレイデータを供給する KyoshinSource。
 * ファイルが存在しない場合（通常の配信環境では常にこちら）は何も enqueue しない。
 * ファイルが存在するのに壊れている・取得に失敗した場合は `setStalled(true)` で可視化する
 * （「地震活動が無い」のか「このソースが壊れている」のかを利用者が見分けられるようにするため）。
 */
export function createLocalKyoshinArchiveSource(
  archiveId: string,
  /** 読み込みの結果を 1 度だけ知らせる（停止の後は呼ばない）。知らせる先が無い呼び出しは `() => {}` を渡す */
  onLoaded: (report: LocalKyoshinLoadReport) => void,
): KyoshinSource {
  let active = false
  let sites: SiteCoords | null = null
  /** 流しているフレームの観測点集合の名前（`resolveSites` はこの名前にだけ答える） */
  let sitesKeyLoaded: string | null = null

  const source: KyoshinSource = {
    start(sink) {
      if (active) return
      active = true
      // **`prefill` を必ず 1 度だけ呼ぶための包み。** 呼ばないと検知エンジンが上限まで待ち、
      // そのあいだ検知が沈黙する（`KyoshinSourceSink.prefill` の契約）。分岐ごとに書くと
      // 「この経路だけ呼んでいない」を見落とすので、下の `.catch()` からも同じ口を使う。
      let prefilled = false
      const prefillOnce = (frames: KyoshinFrame[]): void => {
        if (prefilled) return
        prefilled = true
        sink.prefill(frames)
      }
      loadLocalKyoshinArchive(archiveId).then((result) => {
        if (!active) return
        if (result.kind === 'not-generated') { onLoaded({ kind: 'none' }); prefillOnce([]); return }
        if (result.kind === 'failed') {
          onLoaded({ kind: 'failed' })
          sink.setStalled(true)
          prefillOnce([])
          return
        }
        sites = result.archive.sites
        sitesKeyLoaded = result.sitesKey
        sink.setStalled(false)
        const { frames, ranges, recordedCount, quietFill } = result.prepared ?? prepareFrames(archiveId, result.sitesKey, result.archive)
        onLoaded(ranges.length === 0
          ? { kind: 'none' }
          : {
              kind: 'found', stationCount: result.archive.sites.length, frameCount: recordedCount, ranges, events: result.events,
              seafloor: result.archive.seafloor ?? null,
              quietFill,
              stationCodes: result.archive.stationCodes,
            })
        // 助走は「再生開始時刻より前のフレーム」から切り出す。こちらは収録ぶんが手元に
        // そろっているので取得は要らず、どこまで遡るかだけを決めればよい。
        const startMs = serverDate().getTime()
        prefillOnce(selectWarmupFrames(frames, startMs))
        // 読み込んだ波形すべての供給は地震の数だけフレームが増えるので、始まりより前は積まない。
        // 収録済みの地震の供給は 1 地震ぶんなので今までどおり全部積む
        const from = archiveId === ALL_IMPORTED_KYOSHIN_ID ? firstFrameToEnqueue(frames, startMs) : 0
        for (let i = from; i < frames.length; i++) sink.enqueue(frames[i])
      }).catch((err) => {
        // 読み込み（loadLocalKyoshinArchive）は失敗を戻り値へ収めるので、ここが受けるのは上の `then` の中の
        // 処理（`sink.setStalled`・`prefillOnce`・`sink.enqueue` など）が投げた例外。記録して、助走の待ちを空で解く。
        log.error('[kyoshinLocalArchiveSource] ローカルアーカイブの反映中に例外', err)
        // ここへ落ちても助走の待ちは解く（上の `prefillOnce` を通っていれば二度目は無視される）。
        if (active) prefillOnce([])
      })
    },

    stop() {
      active = false
    },

    resolveSites(sitesKey) {
      if (sites === null || sitesKey !== sitesKeyLoaded) {
        return Promise.reject(new Error(`[kyoshinLocalArchiveSource] 観測点リストが未取得です (sitesKey=${sitesKey})`))
      }
      return Promise.resolve(sites)
    },
  }

  return source
}
