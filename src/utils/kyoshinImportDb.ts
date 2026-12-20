/**
 * ブラウザで直接インポートしたK-NET/KiK-netイベント（生の`EventResult`）の保存先（IndexedDB）。
 *
 * 構造・失敗時の扱いは `detectionDiagnosticsDb.ts` と同じ方針（接続の使い回し・`onversionchange`
 * での失効・`tx()`ヘルパー・pub/sub）だが、以下の点が異なる:
 *   - ユーザーが手動でダウンロード・インポートしたデータであり、再取得の手間が大きい
 *     （診断ログと違い、失っても実害が無いものではない）ため、失敗はより積極的に可視化する。
 *   - 保存単位はマージ前の生の`EventResult`（1地震ぶん）。`mergeEvents`（`kyoshinEventMerge.ts`）は
 *     安価な純関数なので、複数イベントの統合は読み出すたびにやり直す設計にし、保存側は
 *     イベントの追加・削除だけを扱う単純な形にする。
 *   - 一覧に出す要約（観測点数・記録の期間・外した数）は別の入れ物（`summaries`）に持つ。一覧のたびに
 *     波形をまるごと読み出さないため（設定の窓の中身は起動の後の手空きに置かれ、そのときにも一覧を読む）。
 */
import { mergeEvents, type EventResult } from './knet/kyoshinEventMerge'
import { KNET_PRETRIGGER_SEC } from './knet/knetAscii'
import type { StationWaveform } from './knet/stationWaveform'
import type { LocalKyoshinArchive } from '../types/localKyoshinArchive'
import { log } from './logger'

const DB_NAME = 'kyoshin-imports'
/**
 * 版 2 で要約の入れ物（`summaries`）を足した。版 3 で、記録の先頭を `Record Time` の 15 秒前に直す前に保存した波形の
 * 時刻を 15 秒早めた（`recordStartCorrected` の無い記録だけ。→ `knet/knetAscii.ts` の `KNET_PRETRIGGER_SEC`）。
 * どちらも開いたときに、版を上げる同じトランザクションの中で直す。版 4 で観測点ごとの生の波形の入れ物（`waveforms`）を足した
 * （それより前に読み込んだ記録には波形が無い。地図の下端に出すには ZIP を読み込み直す）
 */
const DB_VERSION = 4
const STORE = 'events'
const SUMMARY_STORE = 'summaries'
/**
 * 観測点ごとの生の波形（地図の下端の波形に出す。→ `knet/stationWaveform.ts`）。1 地震で 100 MB 前後になるので、震度の記録とは
 * 別の行に置き、出す観測点の分だけを読む。鍵は `${importId}\u0000${stationCode}`（地震ごとにまとめて消せる）
 */
const WAVE_STORE = 'waveforms'
const INDEX_BY_ARCHIVE = 'by_archiveId'

interface StoredWaveform extends StationWaveform {
  key: string
  importId: string
}

const waveKey = (importId: string, stationCode: string) => `${importId}\u0000${stationCode}`
/** その地震の波形の行すべて */
const waveRangeOf = (importId: string) => IDBKeyRange.bound(`${importId}\u0000`, `${importId}\u0001`, false, true)

/**
 * 収録済みの地震（`public/data/historical-archives/index.json`）のどれにも当たらない波形を保存するときの `archiveId`。
 * **地震の一覧へは足さない** —— 足すと電文の取得まで同梱の控えへ切り替わる（`App.tsx` の `fetchReplayEvents`）。
 * 波形は電文と別に索引し、再生で使うかは設定の `replayImportedKyoshinOnly` で選ぶ。
 * 目録の id は `YYYY-名前` の形なので、この値とは重ならない。
 */
export const UNBOUND_IMPORT_ARCHIVE_ID = 'imported-waveforms'

interface StoredKyoshinEvent {
  /**
   * `${archiveId}:${originTimeJst}`。同じ地震の ZIP は 1 件にまとめる（K-NET と KiK-net の ZIP を別々に
   * 読み込んでも、観測点を足し合わせる。同じ ZIP の読み込み直しは同じ観測点を置き換えるだけ＝冪等）。
   */
  importId: string
  archiveId: string
  originTimeJst: string
  /** 設定の窓での表示用（インポート日時順の並び替え等には使わない）。 */
  importedAtMs: number
  /**
   * ファイル名ごとの、読めない・震度を計算できないので外した観測点の数。同じ名前のファイルを読み込み直すと置き換わる。
   * この欄を足す前に保存したものには無い（0 と読まず「不明」として扱う）
   */
  excludedByFile?: Record<string, number>
  /**
   * 記録の先頭を `Record Time` の 15 秒前として計算した時刻か。直す前の版で保存した記録には無く、版 3 へ上げるときに
   * 15 秒早めてから `true` にする。二重に早めないための印
   */
  recordStartCorrected?: true
  event: EventResult
}

/** 直す前の版で保存した記録の時刻を、記録の先頭の 15 秒ぶん早める（印の無いものだけ）。 */
function correctRecordStart(r: StoredKyoshinEvent): StoredKyoshinEvent {
  if (r.recordStartCorrected) return r
  return {
    ...r,
    recordStartCorrected: true,
    event: {
      ...r.event,
      stationSeries: r.event.stationSeries.map((s) => ({
        ...s,
        points: s.points.map((p) => ({ ...p, epochSec: p.epochSec - KNET_PRETRIGGER_SEC })),
      })),
    },
  }
}

/** 読み込んだ波形 1 件の中身の要約（設定の窓の一覧と、録画の道具が読む状態に出す）。 */
export interface ImportedEventSummary {
  importId: string
  archiveId: string
  /** 発生時刻（日本時間、`YYYYMMDDHHMMSS`） */
  originTimeJst: string
  /** 観測点の数（外した点は含まない） */
  stationCount: number
  /** 外した観測点の数。保存した時点で数えていなければ null */
  excludedStations: number | null
  /** 記録の最初と最後の点の時刻（epoch ms）。点が 1 つも無ければ null */
  startMs: number | null
  endMs: number | null
  /**
   * 海底観測網（WIN32）の観測点を含むとき、その網の名前（現れた順）。陸だけなら空。
   * 網の名前を数え始める前に保存した要約には無い（陸の記録として扱う）
   */
  seafloorNetworks?: readonly string[]
  /**
   * 生の波形を保存した観測点の数（地図の下端の波形に出せる点）。波形を保存する前の版で読み込んだ記録には無い（0 と同じ扱い。
   * 設定の窓の一覧で「波形なし」と知らせる）
   */
  waveformCount?: number
}

function summarize(r: StoredKyoshinEvent): ImportedEventSummary {
  let min = Infinity
  let max = -Infinity
  const networks = new Set<string>()
  for (const s of r.event.stationSeries) {
    if (s.seafloorNetwork != null) networks.add(s.seafloorNetwork)
    for (const p of s.points) {
      if (p.epochSec < min) min = p.epochSec
      if (p.epochSec > max) max = p.epochSec
    }
  }
  const excluded = r.excludedByFile == null ? null : Object.values(r.excludedByFile).reduce((a, b) => a + b, 0)
  return {
    importId: r.importId,
    archiveId: r.archiveId,
    originTimeJst: r.originTimeJst,
    stationCount: r.event.stationSeries.length,
    excludedStations: excluded,
    startMs: Number.isFinite(min) ? min * 1000 : null,
    endMs: Number.isFinite(max) ? max * 1000 : null,
    seafloorNetworks: [...networks],
  }
}

/**
 * 同じ地震の 2 つの記録を合わせる。観測点は `stationCode` で名寄せし、同じ観測点は後から来た方で置き換える。
 * 発生時刻は同じ前提（同じ `importId` のものだけを合わせる）。
 */
function mergeSameEvent(prev: StoredKyoshinEvent, next: StoredKyoshinEvent): StoredKyoshinEvent {
  const byCode = new Map(prev.event.stationSeries.map((s) => [s.stationCode, s]))
  for (const s of next.event.stationSeries) byCode.set(s.stationCode, s)
  const stationSeries = [...byCode.values()]
  return {
    ...next,
    excludedByFile: prev.excludedByFile == null ? next.excludedByFile : { ...prev.excludedByFile, ...next.excludedByFile },
    event: {
      originTimeJst: next.event.originTimeJst,
      stationSeries,
      peakIntensity: Math.max(prev.event.peakIntensity, next.event.peakIntensity),
    },
  }
}

/** 保存に失敗したか。設定の窓が「0件」と「記録できていない」を見分けるために使う。 */
let failed = false
export function hasImportStorageError(): boolean {
  return failed
}

let warned = false
function warnOnce(message: string, e: unknown): void {
  failed = true
  notifyChanged()
  if (warned) return
  warned = true
  log.warn(`[kyoshin-import] ${message}`, e)
}

/** 操作が実際に成功したときに呼ぶ。一度失敗した後でも回復したことをUIへ反映する。 */
function markRecovered(): void {
  if (!failed) return
  failed = false
  notifyChanged()
}

const listeners = new Set<() => void>()
/** インポート内容の増減を購読する。戻り値を呼ぶと解除。 */
export function onImportsChanged(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
function notifyChanged(): void {
  for (const cb of listeners) cb()
}

let dbPromise: Promise<IDBDatabase | null> | null = null

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = (ev) => {
        const db = req.result
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'importId' })
          store.createIndex(INDEX_BY_ARCHIVE, 'archiveId')
        }
        if (!db.objectStoreNames.contains(SUMMARY_STORE)) {
          const summaries = db.createObjectStore(SUMMARY_STORE, { keyPath: 'importId' })
          summaries.createIndex(INDEX_BY_ARCHIVE, 'archiveId')
        }
        if (!db.objectStoreNames.contains(WAVE_STORE)) {
          db.createObjectStore(WAVE_STORE, { keyPath: 'key' })
        }
        // 版 3 より前の保存は、時刻を直して要約を作り直す（版を上げる同じトランザクションの中で行う）。
        // 版 2 の要約は直す前の時刻で作られているので、要約も全部書き直す
        const upgrade = req.transaction
        if (upgrade && ev.oldVersion > 0 && ev.oldVersion < 3) {
          const cursorReq = upgrade.objectStore(STORE).openCursor()
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result
            if (!cursor) return
            const fixed = correctRecordStart(cursor.value as StoredKyoshinEvent)
            cursor.update(fixed)
            upgrade.objectStore(SUMMARY_STORE).put(summarize(fixed))
            cursor.continue()
          }
        }
      }
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => {
          db.close()
          dbPromise = null
        }
        resolve(db)
      }
      req.onerror = () => {
        warnOnce('IndexedDBを開けませんでした（インポートしたデータは保存されません）', req.error)
        resolve(null)
      }
      req.onblocked = () => {
        // 古い版を開いた別のタブが閉じるまで、版を上げられない。ここでは諦めずに待つ（閉じれば版上げと移し替えが走り、
        // onsuccess で解決する）。諦めて null を返すと、移し替えは誰も待たないまま走り、その間の読み書きは「0 件」に見える。
        // 今の版の別のタブは onversionchange で自分から閉じるので、待つのは更新前のアプリを開いたままのタブがあるときだけ
        log.warn('[kyoshin-import] IndexedDBの版を上げるのを待っています（古い版のタブが開いています）')
      }
    } catch (e) {
      warnOnce('IndexedDBを開けませんでした（インポートしたデータは保存されません）', e)
      resolve(null)
    }
  })
  return dbPromise
}

/**
 * トランザクションを実行する。**失敗時はreject**する（`detectionDiagnosticsDb.ts`の`tx()`とは
 * ここが異なる）。診断ログと違い、ここで扱うのはユーザーが手動取得した再取得コストの高い
 * データなので、「本当に0件だった」と「読み書きに失敗した」を呼び出し側が区別できる必要がある
 * （区別せずnullへ丸めると、IndexedDB障害時に`getMergedKyoshinArchive`が常に「未インポート」を
 * 返し、`kyoshinLocalArchiveSource.ts`の障害可視化＝`setStalled(true)`が永久に発火しなくなる）。
 * UI表示用に「0件扱いでよい」呼び出し側（`countImportedEvents`等）は自分でcatchして丸める。
 *
 * `run` は複数の入れ物を触ってよい。結果はトランザクションが完了したとき（書き込みが確定したとき）に返す。
 */
function txMulti<T>(
  stores: string[],
  mode: IDBTransactionMode,
  run: (t: IDBTransaction, done: (value: T) => void) => void,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        if (!db) {
          // openDb()自身が失敗時にwarnOnceを呼び済みのため、ここでは二重に記録しない。
          reject(new Error('IndexedDBを開けませんでした'))
          return
        }
        try {
          const t = db.transaction(stores, mode)
          let value: T | undefined
          let hasValue = false
          t.oncomplete = () => {
            markRecovered()
            if (hasValue) resolve(value as T)
            else reject(new Error('IndexedDBのトランザクションが値を返しませんでした'))
          }
          const fail = () => {
            warnOnce('インポートデータの読み書きに失敗しました', t.error)
            reject(t.error ?? new Error('IndexedDBの読み書きに失敗しました'))
          }
          t.onerror = fail
          t.onabort = fail
          run(t, (v) => { value = v; hasValue = true })
        } catch (e) {
          warnOnce('インポートデータの読み書きに失敗しました', e)
          reject(e instanceof Error ? e : new Error(String(e)))
        }
      }),
  )
}

/** 1 つの要求の結果を返す、入れ物 1 つの読み書き。 */
function tx<T>(storeName: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return txMulti<T>([storeName], mode, (t, done) => {
    const req = run(t.objectStore(storeName))
    req.onsuccess = () => done(req.result)
  })
}

/** 保存する地震の `importId`（同じ地震の ZIP は 1 件にまとめる） */
export function importIdOf(archiveId: string, originTimeJst: string): string {
  return `${archiveId}:${originTimeJst}`
}

/**
 * 1イベント（震度の時系列）を保存する。同じ`importId`（同じ地震）が既にあれば観測点を足し合わせる。保存できたかを返す。
 * `excludedStations` はこのファイルで外した観測点の数、`fileName` は同じファイルの読み込み直しを見分けるための名前。
 * 生の波形は {@link saveImportedWaveforms} で、この後に別に保存する（波形が入らなくても震度は残す。
 * 2026-12-20 ユーザー選択「震度を先に保存する (Recommended)」）。
 */
export async function saveImportedEvent(archiveId: string, event: EventResult, excludedStations: number, fileName: string): Promise<boolean> {
  const incoming: StoredKyoshinEvent = {
    importId: importIdOf(archiveId, event.originTimeJst),
    archiveId,
    originTimeJst: event.originTimeJst,
    importedAtMs: Date.now(),
    excludedByFile: { [fileName]: excludedStations },
    recordStartCorrected: true,
    event,
  }
  try {
    await txMulti<true>([STORE, SUMMARY_STORE], 'readwrite', (t, done) => {
      const events = t.objectStore(STORE)
      const summaries = t.objectStore(SUMMARY_STORE)
      const getReq = events.get(incoming.importId)
      const prevSummaryReq = summaries.get(incoming.importId)
      getReq.onsuccess = () => {
        prevSummaryReq.onsuccess = () => {
          const prev = getReq.result as StoredKyoshinEvent | undefined
          const record = prev ? mergeSameEvent(prev, incoming) : incoming
          events.put(record)
          // 波形の数は波形を保存した後に数え直す。それまでは前の数を残す（同じ地震に別の ZIP を足したとき、前の波形は残っている）
          const prevSummary = prevSummaryReq.result as ImportedEventSummary | undefined
          summaries.put({ ...summarize(record), ...(prevSummary?.waveformCount != null ? { waveformCount: prevSummary.waveformCount } : {}) })
          done(true)
        }
      }
    })
  } catch (e) {
    log.error(`[kyoshin-import] 震度の記録を保存できなかった（${incoming.importId}・${fileName}）`, e)
    return false
  }
  notifyChanged()
  return true
}

/** 波形を 1 回のトランザクションで書く観測点の数（同時に複製して抱える量を抑える。1 点は 5 分の記録で約 360 KB） */
const WAVE_SAVE_CHUNK = 50

/**
 * 観測点ごとの生の波形を保存する（同じ地震・同じ観測点の波形は置き換える）。{@link saveImportedEvent} の後に呼ぶ。
 * {@link WAVE_SAVE_CHUNK} 点ずつ別のトランザクションで書き、最後に地震の要約へ保存した波形の数を書く。
 * すべて保存できたかを返す（途中で失敗したら、そこまでに書いた分は残る。要約の数はそのとき保存できていた分）。
 */
export async function saveImportedWaveforms(archiveId: string, originTimeJst: string, waveforms: readonly StationWaveform[]): Promise<boolean> {
  const importId = importIdOf(archiveId, originTimeJst)
  let ok = true
  for (let i = 0; i < waveforms.length && ok; i += WAVE_SAVE_CHUNK) {
    const chunk = waveforms.slice(i, i + WAVE_SAVE_CHUNK)
    try {
      await txMulti<true>([WAVE_STORE], 'readwrite', (t, done) => {
        const waves = t.objectStore(WAVE_STORE)
        for (const w of chunk) {
          const row: StoredWaveform = { ...w, key: waveKey(importId, w.stationCode), importId }
          waves.put(row)
        }
        done(true)
      })
    } catch (e) {
      log.error(`[kyoshin-import] 波形を保存できなかった（${importId}・${i + 1}〜${i + chunk.length} 点目 / ${waveforms.length} 点）`, e)
      ok = false
    }
  }
  try {
    await txMulti<true>([WAVE_STORE, SUMMARY_STORE], 'readwrite', (t, done) => {
      const countReq = t.objectStore(WAVE_STORE).count(waveRangeOf(importId))
      const summaries = t.objectStore(SUMMARY_STORE)
      const summaryReq = summaries.get(importId)
      countReq.onsuccess = () => {
        summaryReq.onsuccess = () => {
          const summary = summaryReq.result as ImportedEventSummary | undefined
          if (summary) summaries.put({ ...summary, waveformCount: countReq.result })
          done(true)
        }
      }
    })
  } catch (e) {
    log.error(`[kyoshin-import] 保存した波形の数を要約へ書けなかった（${importId}）`, e)
    ok = false
  }
  notifyChanged()
  return ok
}

/**
 * 指定アーカイブに紐づく生イベントを、Origin Time昇順で返す。読み書きに失敗した場合はreject
 * する（`getMergedKyoshinArchive`が「0件」と区別して呼び出し元へ伝播できるようにするため。
 * 「0件扱いでよい」呼び出し側は自分でcatchすること）。
 */
export async function listImportedEvents(archiveId: string): Promise<EventResult[]> {
  const records = await tx<StoredKyoshinEvent[]>(STORE, 'readonly', (s) =>
    s.index(INDEX_BY_ARCHIVE).getAll(IDBKeyRange.only(archiveId)) as IDBRequest<StoredKyoshinEvent[]>,
  )
  return records
    .sort((a, b) => a.originTimeJst.localeCompare(b.originTimeJst))
    .map((r) => r.event)
}

/** 指定アーカイブに紐づく件数。設定の窓の表示用のため、読み取りに失敗した場合は0件扱いにする
 * （失敗自体は`hasImportStorageError()`で別途可視化する）。 */
export async function countImportedEvents(archiveId: string): Promise<number> {
  try {
    return await tx<number>(STORE, 'readonly', (s) => s.index(INDEX_BY_ARCHIVE).count(IDBKeyRange.only(archiveId)))
  } catch {
    return 0
  }
}

/** 指定アーカイブに紐づくインポート済みイベントをすべて削除する。消せたかどうかを返す。 */
export async function deleteImportedEvents(archiveId: string): Promise<boolean> {
  let keys: IDBValidKey[]
  try {
    keys = await tx<IDBValidKey[]>(STORE, 'readonly', (s) => s.index(INDEX_BY_ARCHIVE).getAllKeys(IDBKeyRange.only(archiveId)))
  } catch {
    // 削除対象を確認できていないため、実際には0件でも「削除できた」と偽らない。
    return false
  }
  let ok = true
  for (const key of keys) {
    if (!(await deleteByKey(key))) ok = false
  }
  notifyChanged()
  return ok
}

/** 1 件を震度の記録・要約・生の波形のすべてから消す。 */
async function deleteByKey(key: IDBValidKey): Promise<boolean> {
  try {
    await txMulti<true>([STORE, SUMMARY_STORE, WAVE_STORE], 'readwrite', (t, done) => {
      t.objectStore(STORE).delete(key)
      t.objectStore(SUMMARY_STORE).delete(key)
      t.objectStore(WAVE_STORE).delete(waveRangeOf(String(key)))
      done(true)
    })
    return true
  } catch {
    return false
  }
}

/**
 * 指定アーカイブに紐づく読み込んだ波形の要約を、発生時刻の昇順で返す。設定の窓の一覧の表示用なので、
 * 読み取りに失敗したら空にする（失敗自体は`hasImportStorageError()`で別途可視化する）。波形そのものは読まない。
 */
export async function listImportedEventSummaries(archiveId: string): Promise<ImportedEventSummary[]> {
  try {
    const list = await tx<ImportedEventSummary[]>(SUMMARY_STORE, 'readonly', (s) =>
      s.index(INDEX_BY_ARCHIVE).getAll(IDBKeyRange.only(archiveId)) as IDBRequest<ImportedEventSummary[]>,
    )
    return list.sort((a, b) => a.originTimeJst.localeCompare(b.originTimeJst))
  } catch {
    return []
  }
}

/** 読み込んだ波形を 1 件だけ消す。消せたかを返す。 */
export async function deleteImportedEvent(importId: string): Promise<boolean> {
  const ok = await deleteByKey(importId)
  if (ok) notifyChanged()
  return ok
}

/** 合わせた地震 1 件ぶんの要約と、観測点ごとのいちばん大きいリアルタイム震度（読み出すたびに数える。保存はしない）。 */
export interface ImportedEventDetail extends ImportedEventSummary {
  /**
   * 観測点コード → その地震の記録でいちばん大きいリアルタイム震度（計算できた秒が無い点は入れない）。
   * 地図の下端の波形が観測点を選ぶのに使う（段に丸めると同じ値が並ぶので、丸める前の値で比べる）
   */
  peakIntensities: Record<string, number>
}

function detailOf(r: StoredKyoshinEvent): ImportedEventDetail {
  const peakIntensities: Record<string, number> = {}
  for (const s of r.event.stationSeries) {
    let peak = -Infinity
    for (const p of s.points) if (p.intensity !== null && p.intensity > peak) peak = p.intensity
    if (Number.isFinite(peak)) peakIntensities[s.stationCode] = peak
  }
  return { ...summarize(r), peakIntensities }
}

/** 読み込んだ波形を合わせたもの。 */
export interface MergedImportedArchive {
  archive: LocalKyoshinArchive
  /** 合わせた波形ごとの要約（発生時刻の昇順） */
  events: ImportedEventDetail[]
}

/**
 * 読み込んだ波形を**すべて**読み、`mergeEvents`で 1 つのアーカイブへ組み立てる。
 * 設定「再生の揺れを読み込んだ波形だけで出す」を入れた再生が使う（再生の時刻がどの地震の範囲かを問わない）。
 * 1 件も無ければ null。**読み取り自体に失敗した場合はreject**する（`getMergedKyoshinArchive`と同じ理由）。
 * `id` は組み立てたアーカイブに付ける名前（観測点集合の識別子になる）。
 */
export async function getMergedAllImportedArchive(id: string, stepSec: number): Promise<MergedImportedArchive | null> {
  const records = await tx<StoredKyoshinEvent[]>(STORE, 'readonly', (s) => s.getAll() as IDBRequest<StoredKyoshinEvent[]>)
  if (records.length === 0) return null
  records.sort((a, b) => a.originTimeJst.localeCompare(b.originTimeJst))
  const { stationOrder, siteCoords, seafloor, frames } = mergeEvents(records.map((r) => r.event), stepSec)
  return {
    archive: { id, sites: siteCoords, stationCodes: stationOrder, frames, ...(seafloor.some((v) => v) ? { seafloor } : {}) },
    events: records.map(detailOf),
  }
}

/**
 * IndexedDBの生イベント一覧を読み、`mergeEvents`で統合済みアーカイブへ組み立てる。
 * インポート済みイベントが1件も無ければnull（呼び出し側は静的ファイルへフォールバックする）。
 * **読み取り自体に失敗した場合はrejectする**（呼び出し側 `kyoshinLocalArchiveSource.ts` の
 * `loadFromImportDb` が「未インポート」と区別して`setStalled(true)`を発火できるようにするため）。
 */
export async function getMergedKyoshinArchive(archiveId: string, stepSec: number): Promise<MergedImportedArchive | null> {
  const records = (await tx<StoredKyoshinEvent[]>(STORE, 'readonly', (s) =>
    s.index(INDEX_BY_ARCHIVE).getAll(IDBKeyRange.only(archiveId)) as IDBRequest<StoredKyoshinEvent[]>,
  )).sort((a, b) => a.originTimeJst.localeCompare(b.originTimeJst))
  if (records.length === 0) return null
  const { stationOrder, siteCoords, seafloor, frames } = mergeEvents(records.map((r) => r.event), stepSec)
  return {
    archive: { id: archiveId, sites: siteCoords, stationCodes: stationOrder, frames, ...(seafloor.some((v) => v) ? { seafloor } : {}) },
    events: records.map(detailOf),
  }
}

/**
 * 1 つの地震（`importId`）の 1 観測点の生の波形。地図の下端の波形が、再生している地震の、出す観測点の分だけを読む。
 * 保存していなければ `null`（版 4 より前に読み込んだ記録など）。**読み取りに失敗したら reject**（「波形が無い」と区別する）。
 */
export async function readImportedWaveform(importId: string, stationCode: string): Promise<StationWaveform | null> {
  const row = await tx<StoredWaveform | undefined>(WAVE_STORE, 'readonly', (s) =>
    s.get(waveKey(importId, stationCode)) as IDBRequest<StoredWaveform | undefined>,
  )
  if (row === undefined) return null
  const { stationCode: code, startMs, samplingHz, gal } = row
  return { stationCode: code, startMs, samplingHz, gal }
}

/**
 * 1 つの地震（`importId`）について保存した波形の観測点数。0 なら、その地震は波形を保存していない（版 4 より前に読み込んだ記録）。
 * **読み取りに失敗したら reject**。
 */
export async function countImportedWaveforms(importId: string): Promise<number> {
  return tx<number>(WAVE_STORE, 'readonly', (s) => s.count(waveRangeOf(importId)))
}
