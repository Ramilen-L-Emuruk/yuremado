import { describe, expect, test } from 'vitest'
import { zipSync } from 'fflate'
import { contiguousRuns, parseWin32Files, Win32FormatError } from './win32'
import { galPerCount, parseChannelTable } from './channelTable'
import { buildEventResultFromWin32Zip, isWin32Zip } from './buildEventResultFromWin32Zip'
import { maskSeafloorIndices } from './seafloorMask'
import { mergeEvents } from '../knet/kyoshinEventMerge'
import { errorTextOf } from '../keyedError'
import { renderErrorText, screenErrorMessage } from '../localizedError'
import { ja } from '../../i18n/messages/ja'
import { en } from '../../i18n/messages/en'

// 防災科研のデータは再配布できないので、形式どおりの小さな WIN32 を組み立てて確かめる。
// 実データ（2026-12-18 北海道東方沖の S-net・DONET・N-net）との突き合わせは、公式の dewin_32 と代表点の震度で済ませてある。

/** 1 秒ぶんのチャネルの区切りを作る（1 サンプルの大きさの符号 code: 0=4 ビット、1=8、2=16、3=24、4=32） */
function channelBlock(channelId: number, code: number, values: number[]): number[] {
  const n = values.length
  const out = [0x01, 0x20, (channelId >> 8) & 0xff, channelId & 0xff, (code << 4) | ((n >> 8) & 0x0f), n & 0xff]
  const first = values[0]
  out.push((first >>> 24) & 0xff, (first >>> 16) & 0xff, (first >>> 8) & 0xff, first & 0xff)
  if (code === 0) {
    const nibs = values.slice(1).map((v, i) => (v - values[i]) & 0x0f)
    for (let i = 0; i < nibs.length; i += 2) out.push((nibs[i] << 4) | (nibs[i + 1] ?? 0))
  } else {
    for (let i = 1; i < n; i++) {
      const d = values[i] - values[i - 1]
      for (let b = code - 1; b >= 0; b--) out.push((d >> (b * 8)) & 0xff)
    }
  }
  return out
}

/** BCD の日本時間 `YYYYMMDDhhmmss00` */
function bcd(jst: string): number[] {
  const s = jst + '00'
  const out: number[] = []
  for (let i = 0; i < 16; i += 2) out.push((Number(s[i]) << 4) | Number(s[i + 1]))
  return out
}

function secondBlock(jst: string, channels: number[][]): number[] {
  const body = channels.flat()
  const size = body.length
  return [...bcd(jst), 0, 0, 0, 10, (size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff, ...body]
}

function win32(seconds: number[][]): Uint8Array {
  return new Uint8Array([0, 0, 0, 0, ...seconds.flat()])
}

const T0 = Date.UTC(2026, 11, 18, 12, 54, 0)

describe('parseWin32Files', () => {
  test('正: 秒ごとに差分（4・8・16・24・32 ビット）を足し戻す（ファイル内の秒の順は問わない）', () => {
    const a = [10, 12, 9, 15, 15]
    const b = [100000, 100300, 99900, 70000, 2000000]
    const file = win32([
      secondBlock('20261218215401', [channelBlock(0xea00, 0, [1, 2, 3, 2, 1]), channelBlock(0xea01, 4, b)]),
      secondBlock('20261218215400', [channelBlock(0xea00, 1, a), channelBlock(0xea01, 3, [5, -5, 5, -5, 5])]),
    ])
    const ch = parseWin32Files([file])
    const c0 = ch.get(0xea00)!
    expect(c0.samplingHz).toBe(5)
    expect([...c0.seconds.get(T0)!]).toEqual(a)
    expect([...c0.seconds.get(T0 + 1000)!]).toEqual([1, 2, 3, 2, 1])
    expect([...ch.get(0xea01)!.seconds.get(T0)!]).toEqual([5, -5, 5, -5, 5])
    expect([...ch.get(0xea01)!.seconds.get(T0 + 1000)!]).toEqual(b)
  })

  test('対照: 使うチャネルを渡すと、ほかのチャネルは展開しない（区切りの形は確かめる）', () => {
    const file = win32([secondBlock('20261218215400', [channelBlock(0xea00, 1, [1, 2, 3]), channelBlock(0xea06, 2, [4, 5, 6])])])
    const ch = parseWin32Files([file], new Set([0xea00]))
    expect([...ch.keys()]).toEqual([0xea00])
    const cut = win32([secondBlock('20261218215400', [channelBlock(0xea06, 2, [4, 5, 6])])]).slice(0, -2)
    expect(() => parseWin32Files([cut], new Set([0xea00]))).toThrow(Win32FormatError)
  })

  test('正: 1 分ファイルの境目の秒が 2 つのファイルに同じ中身で入っていれば、1 つとして扱う', () => {
    const sec = secondBlock('20261218215400', [channelBlock(0xea00, 1, [1, 2, 3])])
    expect([...parseWin32Files([win32([sec]), win32([sec])]).get(0xea00)!.seconds.keys()]).toEqual([T0])
  })

  test('安全弁: 同じ秒が中身の違う形で 2 度ある・頭が形式 0 でない・時間長が 10 でない・長さが合わない・日付として読めないものは投げる', () => {
    const s1 = secondBlock('20261218215400', [channelBlock(0xea00, 1, [1, 2, 3])])
    const s2 = secondBlock('20261218215400', [channelBlock(0xea00, 1, [1, 2, 4])])
    expect(() => parseWin32Files([win32([s1]), win32([s2])])).toThrow(Win32FormatError)
    expect(() => parseWin32Files([new Uint8Array([1, 0, 0, 0])])).toThrow(Win32FormatError)
    const bad = secondBlock('20261218215400', [channelBlock(0xea00, 1, [1, 2, 3])])
    bad[11] = 9
    expect(() => parseWin32Files([win32([bad])])).toThrow(Win32FormatError)
    const cut = win32([secondBlock('20261218215400', [channelBlock(0xea00, 2, [1, 2, 3])])]).slice(0, -2)
    expect(() => parseWin32Files([cut])).toThrow(Win32FormatError)
    expect(() => parseWin32Files([win32([secondBlock('20261318215400', [channelBlock(0xea00, 1, [1])])])])).toThrow(Win32FormatError)
    expect(() => parseWin32Files([win32([secondBlock('20260231215400', [channelBlock(0xea00, 1, [1])])])])).toThrow(Win32FormatError)
  })
})

describe('contiguousRuns', () => {
  test('正: 抜けた秒の前後で区切る', () => {
    expect(contiguousRuns([T0, T0 + 1000, T0 + 4000, T0 + 5000, T0 + 6000])).toEqual([
      { startMs: T0, seconds: 2 },
      { startMs: T0 + 4000, seconds: 3 },
    ])
  })

  test('対照: 抜けが無ければ 1 つ', () => {
    expect(contiguousRuns([T0, T0 + 1000, T0 + 2000])).toEqual([{ startMs: T0, seconds: 3 }])
  })
})

// 観測点の名前・座標・感度・LSB は形式どおりに作った架空の値（実際の観測点の値は再配布できないので使わない）
const TABLE = [
  '# コメント行',
  'ea00  1  0 N.TST01  A1X    1 24  0.05 m/s/s   1  1  0  4.0E-07  40.5  144.25 -1000  0  0  N.tst01',
  'ea01  1  0 N.TST01  A1Y    1 24  0.051 m/s/s   1  1  0  4.0E-07  40.5  144.25 -1000  0  0  N.tst01',
  'ea02  1  0 N.TST01  A1Z    1 24  0.049 m/s/s   1  1  0  4.0E-07  40.5  144.25 -1000  0  0  N.tst01',
  'ea06  1  0 N.TST01  A2HX   1 24   0.25 m/s/s   1  1  0  2.0E-08  40.5  144.25 -1000  0  0  N.tst01',
  'eb00  1  0 N.TST02  U      1 24  0.5 m/s   1  1  0  1E-07  40.0  144.0 -2000  0  0  N.tst02',
].join('\n')

describe('parseChannelTable・galPerCount', () => {
  test('正: 使う列を読み、防災科研の換算式で gal に直す倍率を出す', () => {
    const { channels: t, skippedLines } = parseChannelTable(new TextEncoder().encode(TABLE))
    expect(t.size).toBe(5)
    expect(skippedLines).toBe(0)
    const a1x = t.get(0xea00)!
    expect(a1x).toMatchObject({ station: 'N.TST01', component: 'A1X', unit: 'm/s/s', latitude: 40.5, longitude: 144.25 })
    expect(galPerCount(a1x)).toBeCloseTo((4.0e-7 / 0.05) * 100, 12)
  })

  test('対照: 列が足りない行・数として読めない行は飛ばして数える（コメントと空行は数えない）', () => {
    const { channels, skippedLines } = parseChannelTable(new TextEncoder().encode(`${TABLE}\n\nea09 1 0 N.X\nzz00  1  0 N.TST01  A1X    1 24  x m/s/s   1  1  0  4.0E-07  40.5  144.25 -1000  0  0  N`))
    expect(channels.size).toBe(5)
    expect(skippedLines).toBe(2)
  })
})

describe('buildEventResultFromWin32Zip', () => {
  /** N.TST01 の加速度計 1 の 3 成分（と使わない加速度計 2 の 1 成分）を 70 秒ぶん並べた ZIP */
  function zip(skip: (s: number) => boolean = () => false): Uint8Array {
    const seconds: number[][] = []
    for (let s = 0; s < 70; s++) {
      if (skip(s)) continue
      const jst = `202612182154${String(s % 60).padStart(2, '0')}`.replace(/54(\d\d)$/, (_, ss) => (s < 60 ? `54${ss}` : `55${ss}`))
      const wave = Array.from({ length: 100 }, (_, i) => Math.round(1000 * Math.sin((2 * Math.PI * (s * 100 + i)) / 50)))
      seconds.push(secondBlock(jst, [
        channelBlock(0xea00, 4, wave), channelBlock(0xea01, 4, wave), channelBlock(0xea02, 4, wave), channelBlock(0xea06, 4, wave),
      ]))
    }
    return zipSync({
      '01_20_20261218.euc.ch': new TextEncoder().encode(TABLE),
      '2026121821540120AM.cnt': win32(seconds.slice(0, 40)),
      '2026121821550120AM.cnt': win32(seconds.slice(40)),
    })
  }

  test('正: 途中で秒が抜けた観測点は、抜けた秒だけを空けて前も後ろも使い、外した数に数えない', () => {
    const r = buildEventResultFromWin32Zip(zip((s) => s >= 30 && s < 35), 1)
    expect(r.excludedStations).toBe(0)
    const epochs = r.event.stationSeries[0].points.map((p) => p.epochSec)
    const t0 = Date.UTC(2026, 11, 18, 12, 54, 0) / 1000
    expect(epochs).toHaveLength(65)
    expect(epochs[0]).toBe(t0 + 1)
    expect(epochs).toContain(t0 + 30)
    expect(epochs).not.toContain(t0 + 31)
    expect(epochs).toContain(t0 + 36)
    expect(epochs[epochs.length - 1]).toBe(t0 + 70)
  })

  test('対照: 3 成分のうち 1 つが波形ファイルに無い観測点は取り込まず、外した数（読めない・計算できない）にも数えない', () => {
    const table = [
      TABLE,
      'ea10  1  0 N.TST03  A1X    1 24  0.05 m/s/s   1  1  0  4.0E-07  41.0  145.0 -2000  0  0  N.tst03',
      'ea11  1  0 N.TST03  A1Y    1 24  0.05 m/s/s   1  1  0  4.0E-07  41.0  145.0 -2000  0  0  N.tst03',
      'ea12  1  0 N.TST03  A1Z    1 24  0.05 m/s/s   1  1  0  4.0E-07  41.0  145.0 -2000  0  0  N.tst03',
    ].join('\n')
    const seconds: number[][] = []
    for (let s = 0; s < 10; s++) {
      const wave = Array.from({ length: 100 }, (_, i) => Math.round(1000 * Math.sin((2 * Math.PI * (s * 100 + i)) / 50)))
      seconds.push(secondBlock(`2026121821540${s}`, [
        channelBlock(0xea00, 4, wave), channelBlock(0xea01, 4, wave), channelBlock(0xea02, 4, wave),
        channelBlock(0xea10, 4, wave), channelBlock(0xea11, 4, wave),
      ]))
    }
    const r = buildEventResultFromWin32Zip(zipSync({
      '01_20_20261218.euc.ch': new TextEncoder().encode(table),
      '2026121821540120AM.cnt': win32(seconds),
    }), 1)
    expect(r.event.stationSeries.map((s) => s.stationCode)).toEqual(['N.TST01'])
    expect(r.excludedStations).toBe(0)
    expect(r.incomplete).toEqual([{ station: 'N.TST03', reason: '波形ファイルに無い成分がある' }])
  })

  test('正: 加速度計 1 の 3 成分が揃った点を海底の点として取り込み、記録の最初の秒を発生時刻の欄に入れる', () => {
    const z = zip()
    expect(isWin32Zip(z)).toBe(true)
    const r = buildEventResultFromWin32Zip(z, 1)
    expect(r.network).toBe('S-net')
    expect(r.event.originTimeJst).toBe('20261218215400')
    expect(r.event.stationSeries).toHaveLength(1)
    const s = r.event.stationSeries[0]
    expect(s).toMatchObject({ stationCode: 'N.TST01', seafloorNetwork: 'S-net', latitude: 40.5 })
    expect(s.points[0].epochSec).toBe(Date.UTC(2026, 11, 18, 12, 54, 1) / 1000)
    expect(s.points).toHaveLength(70)
  })

  test('対照: K-NET の ZIP（.cnt もチャネル表も無い）は WIN32 と見なさない', () => {
    expect(isWin32Zip(zipSync({ 'HKD0032612182155.NS': new Uint8Array([1]) }))).toBe(false)
  })

  test('安全弁: 加速度計 1 の成分が揃わない ZIP（加速度計 2 だけ）は取り込まずに投げる', () => {
    const only2 = zipSync({
      '01_20_20261218.euc.ch': new TextEncoder().encode(TABLE),
      '2026121821540120AM.cnt': win32([secondBlock('20261218215400', [channelBlock(0xea06, 1, [1, 2, 3])])]),
    })
    expect(() => buildEventResultFromWin32Zip(only2, 1)).toThrow()
  })
})

describe('海底の ZIP の取り込みの失敗の文', () => {
  /** 投げたエラーの鍵と引数を返し、日本語の辞書で組んだ文が `message` と同じ字面であることを確かめる */
  function expectKeyed(fn: () => unknown, key: string): Error {
    let err: unknown
    try { fn() } catch (e) { err = e }
    expect(err).toBeInstanceOf(Error)
    const t = errorTextOf(err)
    expect(t?.key).toBe(key)
    expect(renderErrorText(t!, ja.errorText)).toBe((err as Error).message)
    return err as Error
  }

  test('正: チャネルテーブルか波形が無い ZIP は win32NoTableOrWave で、英語の辞書なら英語の文になる', () => {
    const err = expectKeyed(() => buildEventResultFromWin32Zip(zipSync({ 'a.cnt': win32([]) }), 1), 'win32NoTableOrWave')
    expect(screenErrorMessage(err, en.errorText)).toBe('No channels table (.ch) or waveform file (.cnt) was found in the ZIP')
  })

  test('正: 3 成分のそろった観測点が無ければ、網の名前を添えて win32NoCompleteStation', () => {
    const only2 = zipSync({
      '01_20_20261218.euc.ch': new TextEncoder().encode(TABLE),
      '2026121821540120AM.cnt': win32([secondBlock('20261218215400', [channelBlock(0xea06, 1, [1, 2, 3])])]),
    })
    const err = expectKeyed(() => buildEventResultFromWin32Zip(only2, 1), 'win32NoCompleteStation')
    expect(err.message).toBe('S-net: 3成分が揃った観測点が0件です')
  })

  test('正: 形式の崩れた .cnt は、そのファイル名を添えて win32Unreadable（細かい理由は文に出さない）', () => {
    const broken = zipSync({
      '01_20_20261218.euc.ch': new TextEncoder().encode(TABLE),
      'x/2026121821540120AM.cnt': win32([secondBlock('20261218215400', [channelBlock(0xea00, 1, [1, 2, 3])])]),
      'x/2026121821550120AM.cnt': new Uint8Array([1, 0, 0, 0]),
    })
    const err = expectKeyed(() => buildEventResultFromWin32Zip(broken, 1), 'win32Unreadable')
    expect(err.message).toBe('2026121821550120AM.cnt: WIN32形式として読めませんでした')
  })

  test('対照: 形式の崩れは、何番目のファイルかを Win32FormatError に持たせる', () => {
    const good = win32([secondBlock('20261218215400', [channelBlock(0xea00, 1, [1, 2, 3])])])
    let err: unknown
    try { parseWin32Files([good, new Uint8Array([1, 0, 0, 0])]) } catch (e) { err = e }
    expect(err).toBeInstanceOf(Win32FormatError)
    expect((err as Win32FormatError).fileIndex).toBe(1)
  })
})

describe('海底の点の印と、検知へ渡す震度から外すこと', () => {
  test('正: 統合した観測点の並びに、海底の点の印が同じ順で付く', () => {
    const { stationOrder, seafloor } = mergeEvents([
      { originTimeJst: '20261218215500', peakIntensity: 1, stationSeries: [{ stationCode: 'HKD003', latitude: 45, longitude: 141, points: [{ epochSec: 1, intensity: 1 }] }] },
      { originTimeJst: '20261218215400', peakIntensity: 1, stationSeries: [{ stationCode: 'N.TST01', latitude: 40, longitude: 144, points: [{ epochSec: 1, intensity: 1 }], seafloorNetwork: 'S-net' }] },
    ], 1)
    expect(stationOrder).toEqual(['HKD003', 'N.TST01'])
    expect(seafloor).toEqual([false, true])
  })

  test('正: 海底の点だけ -1 にする', () => {
    expect(maskSeafloorIndices([5, 7, 3], [false, true, false])).toEqual([5, -1, 3])
  })

  test('対照: 海底の点が無い・長さが合わないときは同じ配列を返す（描き直しを増やさない）', () => {
    const a = [5, 7]
    expect(maskSeafloorIndices(a, null)).toBe(a)
    expect(maskSeafloorIndices(a, [true])).toBe(a)
    expect(maskSeafloorIndices(a, [false, false])).toBe(a)
  })
})
