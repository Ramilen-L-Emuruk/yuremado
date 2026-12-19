// K-NET/KiK-net ASCII形式（防災科研 強震観測網）の波形ファイルのパーサー。
//
// 読めないファイルの失敗は、日本語の文に辞書の鍵と引数を添えて投げる（`keyedError`。画面は設定の窓の取り込みの失敗の欄で
// 言語の辞書から組む）。生成スクリプトも読むので、辞書は読まない。
// 仕様: https://www.kyoshin.bosai.go.jp/ja/knetascii/
//
// ヘッダーは17行の「キー・値」形式で、18行目以降に1行8列の符号付き整数（生カウント値）が
// 並ぶ。キーと値の区切りはタブではなく**固定幅の列位置**（実データで確認済み）: キーは短くても
// 長くても値の開始列が揃うよう空白でパディングされるため、短いキー（"Lat."等）の後には空白が
// 何個も並ぶ一方、長いキー（"Sampling Freq(Hz)"等）は列幅に迫るため空白1個だけのこともある。
// 「2文字以上の連続空白を区切りとみなす」という判定は後者で壊れるため使わず、既知のキー文字列を
// 行頭から直接照合し、それより後ろを値として切り出す（`matchField`）。
//
// 2018年北海道胆振東部地震の実ファイル（本震、観測点FKS007）で以下を確認済み:
//   "Sampling Freq(Hz) 100Hz"（"(Hz)"と"100Hz"の間は空白1個のみ）
//   "Origin Time       2018/09/06 03:08:00"（短いキーなので空白多数）

import { keyedError } from '../keyedError'

export type KnetComponent = 'NS' | 'EW' | 'UD'
/** KiK-netは地表(surface)・地中(borehole)の2深度を持つ。K-NETはsurfaceのみ。 */
export type KnetDepthKind = 'surface' | 'borehole'

export interface KnetAsciiFile {
  stationCode: string
  /** 観測点の緯度・経度（度）。 */
  latitude: number
  longitude: number
  samplingHz: number
  /** 生カウント値 → gal 換算の倍率（numerator/denominator）。 */
  scaleFactor: { numerator: number; denominator: number }
  /**
   * データの先頭の時刻（UTC）。ヘッダーの `Record Time`（JST）から {@link KNET_PRETRIGGER_SEC} 秒を引いたもの。
   * `Record Time` はトリガーで収録を始めた時刻で、公開データはその 15 秒前から入っている。
   */
  recordStartTime: Date
  /** 地震の発生時刻（UTC）。ヘッダーの `Origin Time` はJSTのため変換済み。 */
  originTime: Date
  component: KnetComponent
  depthKind: KnetDepthKind
  /** 生のカウント値（gal換算前）。 */
  rawCounts: number[]
}

/** ヘッダーの行数（Memo.行を含む。実データで確認済み）。 */
const HEADER_LINE_COUNT = 17

/**
 * ヘッダーの `Record Time` からデータの先頭までの秒数。防災科研の仕様（https://www.kyoshin.bosai.go.jp/ja/knetascii/）:
 * 「この時刻はトリガー収録を開始した時刻を表しており、公開データはトリガーの15秒前からのデータを含んでいます。
 * そのため、データ先頭の時刻はこの時刻から15秒を引いてください。」
 */
export const KNET_PRETRIGGER_SEC = 15

/**
 * 行が既知のキー文字列（候補を複数指定可）で始まっていれば、それに続く部分を値として返す。
 * 表記ゆれ（"Long."か"Lon."か等）に備えて候補を複数持てるようにしている。
 */
function matchField(line: string, ...keys: string[]): string | null {
  for (const key of keys) {
    if (line.startsWith(key)) return line.slice(key.length).trim()
  }
  return null
}

/** ファイル名の拡張子から成分・深度を判定する（K-NET: .NS/.EW/.UD、KiK-net: .NS1/.EW1/.UD1=地中、.NS2/.EW2/.UD2=地表）。 */
export function resolveComponentFromFileName(fileName: string): { component: KnetComponent; depthKind: KnetDepthKind } {
  const m = /\.(NS|EW|UD)([12])?$/i.exec(fileName)
  if (!m) throw keyedError(`ファイル名から成分(NS/EW/UD)を判定できません: "${fileName}"`, 'knetComponentFromName', fileName)
  const component = m[1].toUpperCase() as KnetComponent
  const depthKind: KnetDepthKind = m[2] === '1' ? 'borehole' : 'surface'
  return { component, depthKind }
}

/** "3920(gal)/8388608" 形式のスケールファクタを分数に分解する。`fileName` は失敗の文に添えるファイル名（ヘッダーの欄の失敗として言う） */
function parseScaleFactor(value: string, fileName: string): { numerator: number; denominator: number } {
  const m = /^([\d.]+)\s*\([^)]*\)\s*\/\s*([\d.]+)$/.exec(value)
  if (!m) throw keyedError(`${fileName} ヘッダー: Scale Factor の形式が不明です "${value}"`, 'knetScaleFactorFormat', fileName, value)
  const numerator = parseFloat(m[1])
  const denominator = parseFloat(m[2])
  if (!(denominator > 0)) throw keyedError(`${fileName} ヘッダー: Scale Factor の分母が不正です "${value}"`, 'knetScaleFactorDenominator', fileName, value)
  return { numerator, denominator }
}

/** "100Hz" のような値から数値だけを取り出す。 */
function parseSamplingHz(value: string, fileName: string): number {
  const n = parseFloat(value)
  if (!Number.isFinite(n) || n <= 0) throw keyedError(`${fileName} ヘッダー: Sampling Freq を解釈できません "${value}"`, 'knetSamplingFreq', fileName, value)
  return n
}

/** "2018/09/06 03:08:04"（JST）をUTCのDateへ変換する。 */
function parseJstDateTime(value: string, fileName: string): Date {
  const m = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(value)
  if (!m) throw keyedError(`${fileName} ヘッダー: 日時の形式が不明です "${value}"`, 'knetDateFormat', fileName, value)
  const [, y, mo, d, h, mi, s] = m.map(Number) as unknown as number[]
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s) - 9 * 3600_000)
}

/**
 * K-NET/KiK-net ASCII形式のファイル本文を解析する。
 * @param fileName グループ化（成分・深度判定）に使う。パス区切りは含まない拡張子付きファイル名。
 */
export function parseKnetAsciiFile(text: string, fileName: string): KnetAsciiFile {
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length <= HEADER_LINE_COUNT) {
    throw keyedError(`${fileName}: ヘッダー行数(${HEADER_LINE_COUNT}行)に満たないデータです`, 'knetTooShort', fileName, HEADER_LINE_COUNT)
  }
  if (!lines[HEADER_LINE_COUNT - 1].startsWith('Memo.')) {
    throw keyedError(
      `${fileName}: ${HEADER_LINE_COUNT}行目が"Memo."で始まっていません`
      + '（ヘッダー行数の前提が実ファイルと食い違っている可能性があります）',
      'knetNoMemo', fileName, HEADER_LINE_COUNT,
    )
  }

  let stationCode: string | null = null
  let latitude: number | null = null
  let longitude: number | null = null
  let samplingHz: number | null = null
  let scaleFactor: { numerator: number; denominator: number } | null = null
  let recordStartTime: Date | null = null
  let originTime: Date | null = null

  for (let i = 0; i < HEADER_LINE_COUNT; i++) {
    const line = lines[i]
    let v: string | null
    if ((v = matchField(line, 'Station Code')) !== null) stationCode = v
    else if ((v = matchField(line, 'Station Lat.', 'Station Lat')) !== null) latitude = parseFloat(v)
    else if ((v = matchField(line, 'Station Long.', 'Station Lon.')) !== null) longitude = parseFloat(v)
    else if ((v = matchField(line, 'Sampling Freq(Hz)', 'Sampling Freq (Hz)')) !== null) samplingHz = parseSamplingHz(v, fileName)
    else if ((v = matchField(line, 'Scale Factor')) !== null) scaleFactor = parseScaleFactor(v, fileName)
    else if ((v = matchField(line, 'Record Time')) !== null) recordStartTime = parseJstDateTime(v, fileName)
    else if ((v = matchField(line, 'Origin Time')) !== null) originTime = parseJstDateTime(v, fileName)
    // 他の行（Lat.・Long.・Depth.・Mag.・Station Height・Duration Time・Dir.・
    // Max. Acc.・Last Correction・Memo.）はこの用途では使わないため素通しする。
  }

  const missing = (field: string) => keyedError(`${fileName}: ${field} が見つかりません`, 'knetFieldMissing', fileName, field)
  if (stationCode === null) throw missing('Station Code')
  if (latitude === null || !Number.isFinite(latitude)) throw missing('Station Lat.')
  if (longitude === null || !Number.isFinite(longitude)) throw missing('Station Long.')
  if (samplingHz === null) throw missing('Sampling Freq(Hz)')
  if (scaleFactor === null) throw missing('Scale Factor')
  if (recordStartTime === null) throw missing('Record Time')
  if (originTime === null) throw missing('Origin Time')

  const rawCounts: number[] = []
  for (let i = HEADER_LINE_COUNT; i < lines.length; i++) {
    const line = lines[i].trim()
    if (line === '') continue
    for (const token of line.split(/\s+/)) {
      const n = Number(token)
      if (!Number.isFinite(n)) {
        throw keyedError(`${fileName}: データ行に数値でないトークンがあります ("${token}", 行${i + 1})`, 'knetNonNumericToken', fileName, token, i + 1)
      }
      rawCounts.push(n)
    }
  }
  if (rawCounts.length === 0) throw keyedError(`${fileName}: データが0件です`, 'knetNoData', fileName)

  const { component, depthKind } = resolveComponentFromFileName(fileName)

  return {
    stationCode,
    latitude,
    longitude,
    samplingHz,
    scaleFactor,
    recordStartTime: new Date(recordStartTime.getTime() - KNET_PRETRIGGER_SEC * 1000),
    originTime,
    component,
    depthKind,
    rawCounts,
  }
}

/** 生カウント値をgal（cm/s²）へ換算する。 */
export function countsToGal(file: KnetAsciiFile): number[] {
  const { numerator, denominator } = file.scaleFactor
  const factor = numerator / denominator
  return file.rawCounts.map((c) => c * factor)
}

export interface KnetStation {
  stationCode: string
  latitude: number
  longitude: number
  samplingHz: number
  recordStartTime: Date
  originTime: Date
  /** gal換算済みの3成分波形（地表）。 */
  components: { NS: number[]; EW: number[]; UD: number[] }
}

/**
 * 複数のK-NET/KiK-netファイルを観測点ごとにグループ化し、3成分（NS/EW/UD）を揃える。
 * KiK-netの地中(borehole)成分は無視し、地表(surface)のみを採用する
 * （体感・気象庁の震度観測に対応するのは地表のため）。
 * 3成分が揃わない観測点（記録の欠落・故障等でNIED側が非公開にしている等）は結果から除外し、
 * 除外件数を呼び出し側へ返す。
 *
 * `KnetStation.originTime`はNS成分のみを採用し、EW/UDとの一致は検証しない。呼び出し側
 * （`buildEventResultFromZip`）が本関数を呼ぶ前に全ファイルのOrigin Time一致を検証している
 * 前提に依存しているため、この前提を経由しない新しい呼び出し元を追加する場合は要注意。
 */
export function groupIntoStations(files: KnetAsciiFile[]): { stations: KnetStation[]; skippedIncomplete: number } {
  // 地中の記録を使わないことは承認済み（2026-10-22 ユーザー選択「今のまま記録する (Recommended)」）。気象庁の震度に対応するのは地表の記録。
  // 3 成分の揃わない観測点を取り込まないこと（下）も承認済み（同日・同じ選択）
  const surface = files.filter((f) => f.depthKind === 'surface')
  const byStation = new Map<string, Partial<Record<KnetComponent, KnetAsciiFile>>>()
  for (const f of surface) {
    const entry = byStation.get(f.stationCode) ?? {}
    entry[f.component] = f
    byStation.set(f.stationCode, entry)
  }

  const stations: KnetStation[] = []
  let skippedIncomplete = 0
  for (const [stationCode, entry] of byStation) {
    if (!entry.NS || !entry.EW || !entry.UD) {
      skippedIncomplete += 1
      continue
    }
    stations.push({
      stationCode,
      latitude: entry.NS.latitude,
      longitude: entry.NS.longitude,
      samplingHz: entry.NS.samplingHz,
      recordStartTime: entry.NS.recordStartTime,
      originTime: entry.NS.originTime,
      components: {
        NS: countsToGal(entry.NS),
        EW: countsToGal(entry.EW),
        UD: countsToGal(entry.UD),
      },
    })
  }
  return { stations, skippedIncomplete }
}
