// 海底観測網（S-net・DONET・N-net）の WIN32 の ZIP（防災科研のダウンロードそのまま）から、観測点ごとのリアルタイム震度の
// 時系列を作る。K-NET の `buildEventResultFromZip` と同じ形（`EventResult`）を返すので、保存・統合・再生はそのまま通る。
//
// 使う系列（2026-12-19 ユーザー選択）:
//   - S-net・N-net は加速度計 1（成分 A1X・A1Y・A1Z）。S-net の加速度計 2（A2L*・A2H*）は使わない
//     （「加速度 1 (Recommended)」。高い増幅の 2HG は強い揺れで振り切れる）
//   - DONET は強震計（成分 XL・YL・ZL）。同じ表に載る速度計（入力の単位が m/s）は使わない
// 成分の向き（X・Y・Z）は南北・東西・上下と揃っていない。リアルタイム震度は 3 成分を同じフィルタに通してから大きさを合わせるので、
// 向きの違いは値に効かない。重力が乗った成分の止まった値は、計算の初めに平均を引いて落とす（`RealtimeIntensityCalculator`）。
//
// 途中で秒が抜けた観測点は、抜けた秒だけを空けて前も後ろも使う（2026-12-19 ユーザー選択「前も後ろも使う」）。3 成分がそろって
// 続いている秒のまとまりごとに震度を出す。リアルタイム震度は直近 60 秒の揺れから出すので、抜けの後は抜けの前の揺れを覚えておらず、
// 抜けの後の揺れが弱いと、つないで計算できたときより最大 60 秒低く出る。

import { unzipSync } from 'fflate'
import { computeRealtimeIntensityTimeSeries } from '../knet/realtimeIntensity'
import type { EventResult, StationSeries } from '../knet/kyoshinEventMerge'
import type { StationWaveform } from '../knet/stationWaveform'
import { keyedError } from '../keyedError'
import { log } from '../logger'
import { contiguousRuns, parseWin32Files, Win32FormatError, type Win32Channel } from './win32'
import { galPerCount, parseChannelTable, type ChannelInfo } from './channelTable'

/** 使う成分の組（観測網ごと）。3 つが揃った観測点だけを取り込む */
const COMPONENT_SETS: readonly (readonly [string, string, string])[] = [
  ['A1X', 'A1Y', 'A1Z'],
  ['XL', 'YL', 'ZL'],
]

/** チャネル表のファイル名の頭（組織 ID_網 ID）から観測網の名前を引く（防災科研の readme の対応表） */
const NETWORK_BY_PREFIX: Record<string, string> = {
  '01_20': 'S-net',
  '01_50': 'N-net',
  '04_02': 'DONET1',
  '04_03': 'DONET2',
}

/** 外した・取り込まなかった観測点と、その理由（記録に残す） */
export interface Win32StationNote {
  station: string
  reason: string
}

export interface Win32ZipEventBuild {
  event: EventResult
  /** 観測網の名前（チャネル表のファイル名から） */
  network: string
  /**
   * 読めない・震度を計算できないので外した観測点の数。K-NET と同じく、3 成分がそろわない観測点はここに数えない
   * （設定欄の「読めない、または震度を計算できない観測点 N 点」に出る数）
   */
  excludedStations: number
  /** 外した観測点（`excludedStations` の中身）と理由 */
  excluded: Win32StationNote[]
  /** 3 成分がそろわないので取り込まなかった観測点と理由（数には入れず、記録だけに残す） */
  incomplete: Win32StationNote[]
  /** 取り込んだ観測点（`event.stationSeries` と同じ顔ぶれ）の生の波形（加速度計の 3 成分・抜けた秒は NaN） */
  waveforms: StationWaveform[]
}

/**
 * ZIP の中身が WIN32 の海底観測網のものか（`.cnt` とチャネル表を持つか）。K-NET の ZIP と見分けるのに使う。
 * 中身は展開せずに名前だけを見る（K-NET の一括 ZIP は 85 MB を超えるので、見分けるためだけに展開しない）
 */
export function isWin32Zip(zip: Uint8Array): boolean {
  const names: string[] = []
  unzipSync(zip, { filter: (f) => { names.push(f.name); return false } })
  return names.some((n) => /\.cnt$/i.test(n)) && names.some((n) => /\.ch$/i.test(n))
}

function toJstTimestamp(ms: number): string {
  const d = new Date(ms + 9 * 3600_000)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

const baseNameOf = (path: string) => path.split('/').pop() ?? path

/** 記録に出す件数（K-NET の取り込みと同じ） */
const NOTE_LOG_LIMIT = 10

function logNotes(title: string, network: string, notes: readonly Win32StationNote[]): void {
  if (notes.length === 0) return
  log.warn(`[seafloor] ${network}: ${title} ${notes.length} 点（先頭 ${NOTE_LOG_LIMIT} 件）`, notes.slice(0, NOTE_LOG_LIMIT))
}

/**
 * 海底観測網の WIN32 の ZIP から 1 件ぶんの `EventResult` を作る。`originTimeJst` には、取り込んだ観測点の記録の最初の秒
 * （日本時間）を入れる（WIN32 は地震の発生時刻を持たない。保存の鍵と一覧の表示に使う）。
 */
export function buildEventResultFromWin32Zip(zip: Uint8Array, stepSec: number): Win32ZipEventBuild {
  const entries = unzipSync(zip)
  const names = Object.keys(entries)
  const tableNames = names.filter((n) => /\.ch$/i.test(n))
  // チャネル表は EUC-JP 版と Shift_JIS 版の 2 つが付く。使う列は ASCII なので、どちらか 1 つで足りる
  const tableName = tableNames.find((n) => /\.euc\.ch$/i.test(n)) ?? tableNames[0]
  const cntNames = names.filter((n) => /\.cnt$/i.test(n)).sort()
  if (!tableName || cntNames.length === 0) {
    throw keyedError('ZIP内にチャネルテーブル(.ch)か波形ファイル(.cnt)が見つかりませんでした', 'win32NoTableOrWave')
  }
  const prefix = baseNameOf(tableName).slice(0, 5)
  const network = NETWORK_BY_PREFIX[prefix] ?? prefix
  if (!(prefix in NETWORK_BY_PREFIX)) log.warn('[seafloor] 対応表に無い観測網のチャネルテーブル', { file: baseNameOf(tableName), name: network })
  // 防災科研のダウンロードは 1 つの ZIP に 1 つの網（文字コード違いのチャネルテーブル 2 つ）。違う網の表が混ざっていたら記録に残す
  const otherPrefixes = [...new Set(tableNames.map((n) => baseNameOf(n).slice(0, 5)))].filter((p) => p !== prefix)
  if (otherPrefixes.length > 0) log.warn('[seafloor] ZIP に別の網のチャネルテーブルがあるが、読むのは 1 つ目の網だけ', { used: prefix, others: otherPrefixes })

  const { channels: table, skippedLines } = parseChannelTable(entries[tableName])
  if (skippedLines > 0) log.warn('[seafloor] チャネルテーブルの読めない行を飛ばした', { file: baseNameOf(tableName), lines: skippedLines })

  // 観測点 → 成分 → チャネルの情報（加速度の入力のチャネルだけ）
  const byStation = new Map<string, Map<string, ChannelInfo>>()
  for (const info of table.values()) {
    if (info.unit !== 'm/s/s') continue
    let m = byStation.get(info.station)
    if (!m) { m = new Map(); byStation.set(info.station, m) }
    m.set(info.component, info)
  }
  // 観測点ごとに使う成分の組を決め、そのチャネルだけを WIN32 から展開する
  const chosen = new Map<string, ChannelInfo[]>()
  for (const [station, comps] of byStation) {
    const set = COMPONENT_SETS.find((s) => s.every((c) => comps.has(c)))
    if (set) chosen.set(station, set.map((c) => comps.get(c)!))
  }
  const wanted = new Set([...chosen.values()].flatMap((infos) => infos.map((i) => i.channelId)))

  let channels: Map<number, Win32Channel>
  try {
    channels = parseWin32Files(cntNames.map((n) => entries[n]), wanted)
  } catch (e) {
    if (!(e instanceof Win32FormatError)) throw e
    const file = baseNameOf(cntNames[e.fileIndex] ?? '')
    // 何バイト目で何が合わないかは利用者の文に出さず、記録に残す
    log.warn('[seafloor] WIN32 の読み取りに失敗', { file, offset: e.offset, reason: e.message })
    throw keyedError(`${file}: WIN32形式として読めませんでした`, 'win32Unreadable', file)
  }

  const stationSeries: StationSeries[] = []
  const waveforms: StationWaveform[] = []
  const excluded: Win32StationNote[] = []
  const incomplete: Win32StationNote[] = []
  const gapped: Win32StationNote[] = []
  /** 取り込んだ観測点の記録の最初の秒の頭（epoch ms） */
  let firstStartMs = Infinity
  for (const [station, comps] of byStation) {
    const infos = chosen.get(station)
    if (!infos) {
      // 使う成分の組が無い観測点（S-net の加速度計 2 だけの ZIP など）は、そもそも取り込む対象でないので記録にも出さない
      if (COMPONENT_SETS.some((s) => s.some((c) => comps.has(c)))) incomplete.push({ station, reason: '使う成分の組がそろわない' })
      continue
    }
    const waves = infos.map((info) => channels.get(info.channelId))
    if (waves.some((w) => w === undefined)) {
      incomplete.push({ station, reason: '波形ファイルに無い成分がある' })
      continue
    }
    const [w0, w1, w2] = waves as Win32Channel[]
    const hz = w0.samplingHz
    if (w1.samplingHz !== hz || w2.samplingHz !== hz) {
      excluded.push({ station, reason: `成分ごとに毎秒のサンプル数が違う（${w0.samplingHz}・${w1.samplingHz}・${w2.samplingHz}）` })
      continue
    }
    // 3 成分がそろっている秒だけを、続いているまとまりに分ける
    const times = [...w0.seconds.keys()].filter((t) => w1.seconds.has(t) && w2.seconds.has(t)).sort((a, b) => a - b)
    if (times.length === 0) {
      incomplete.push({ station, reason: '3 成分がそろう秒が無い' })
      continue
    }
    const runs = contiguousRuns(times)
    if (runs.length > 1) gapped.push({ station, reason: `${runs.length - 1} か所で秒が抜けている（前後とも使う）` })
    const k = infos.map(galPerCount)
    const points: StationSeries['points'] = []
    let stationStartMs = Infinity
    let failure: string | null = null
    // 地図の下端に出す波形は、最初のまとまりの頭から最後のまとまりの終わりまでを 1 本にし、抜けた秒は NaN で空ける
    const spanStartMs = runs[0].startMs
    const lastRun = runs[runs.length - 1]
    const spanSamples = ((lastRun.startMs - spanStartMs) / 1000 + lastRun.seconds) * hz
    const wave = [0, 1, 2].map(() => new Float32Array(spanSamples).fill(NaN)) as unknown as [Float32Array, Float32Array, Float32Array]
    for (const run of runs) {
      const offset = ((run.startMs - spanStartMs) / 1000) * hz
      const gal = [w0, w1, w2].map((w, ci) => {
        const out = new Array<number>(run.seconds * hz)
        for (let s = 0; s < run.seconds; s++) {
          const values = w.seconds.get(run.startMs + s * 1000)!
          for (let j = 0; j < hz; j++) out[s * hz + j] = values[j] * k[ci]
        }
        wave[ci].set(out, offset)
        return out
      })
      try {
        const series = computeRealtimeIntensityTimeSeries(gal[0], gal[1], gal[2], hz, stepSec)
        const startEpochSec = Math.round(run.startMs / 1000)
        for (const p of series) points.push({ epochSec: startEpochSec + Math.round(p.tSec), intensity: p.intensity })
        if (series.length > 0) stationStartMs = Math.min(stationStartMs, run.startMs)
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e)
      }
    }
    if (points.length === 0) {
      excluded.push({ station, reason: `震度を計算できない（${failure ?? '点が出ない'}）` })
      continue
    }
    firstStartMs = Math.min(firstStartMs, stationStartMs)
    stationSeries.push({
      stationCode: station,
      latitude: infos[0].latitude,
      longitude: infos[0].longitude,
      points,
      seafloorNetwork: network,
    })
    waveforms.push({ stationCode: station, startMs: spanStartMs, samplingHz: hz, gal: wave })
  }
  logNotes('外した観測点', network, excluded)
  logNotes('3 成分がそろわないので取り込まなかった観測点', network, incomplete)
  logNotes('途中で秒が抜けている観測点', network, gapped)
  if (stationSeries.length === 0) throw keyedError(`${network}: 3成分が揃った観測点が0件です`, 'win32NoCompleteStation', network)

  let peakIntensity = -Infinity
  for (const s of stationSeries) {
    for (const p of s.points) if (p.intensity !== null && p.intensity > peakIntensity) peakIntensity = p.intensity
  }
  return {
    event: { originTimeJst: toJstTimestamp(firstStartMs), stationSeries, peakIntensity },
    network,
    excludedStations: excluded.length,
    excluded,
    incomplete,
    waveforms,
  }
}
