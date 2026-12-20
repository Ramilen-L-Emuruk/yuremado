// 読み込んだ ZIP の観測点ごとの生の波形（地図の下端の波形に出す）。
//
// **毎秒の回数は記録のまま持つ**（2026-12-20 ユーザー選択「毎秒100回のまま (Recommended)」）。間引くと揺れの山が削れ、
// 元の記録と違う絵になる。値は gal に換算した 32 ビットの浮動小数（K-NET の生の値は 16 ビットに収まらない）。

import { log } from '../logger'
import type { SeismoWaveWindow } from '../seismoWaveBuffer'

/** 1 観測点ぶんの波形。 */
export interface StationWaveform {
  readonly stationCode: string
  /** 最初のサンプルの時刻（epoch ms）。K-NET は `Record Time` の 15 秒前（震度の時系列と同じ起点）。 */
  readonly startMs: number
  /** 毎秒のサンプル数。 */
  readonly samplingHz: number
  /**
   * 3 成分の加速度（gal）。K-NET・KiK-net は南北・東西・上下、海底観測網は X・Y・Z（向きは揃っていない）。
   * **記録の抜けた秒は `NaN`**（海底観測網は途中で秒が抜けることがある）。平均は引いていない（重力の乗った成分もそのまま）。
   */
  readonly gal: readonly [Float32Array, Float32Array, Float32Array]
}

/** 数の配列 3 本を波形にする（長さは短い成分に合わせ、違えば記録に残す）。 */
export function toStationWaveform(stationCode: string, startMs: number, samplingHz: number, components: readonly [ArrayLike<number>, ArrayLike<number>, ArrayLike<number>]): StationWaveform {
  const lengths = components.map((c) => c.length)
  const n = Math.min(...lengths)
  if (lengths.some((len) => len !== n)) log.warn(`[imported-wave] ${stationCode} の 3 成分の長さが違うので短い方に合わせる`, lengths)
  const gal = components.map((c) => {
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) out[i] = c[i]
    return out
  }) as unknown as [Float32Array, Float32Array, Float32Array]
  return { stationCode, startMs, samplingHz, gal }
}

/**
 * 成分ごとの平均（`NaN` は除く）。地図の下端に出すときに引く（海底の上下には重力が乗っている・K-NET にも零点のずれがある）。
 * 値が 1 つも無い成分は 0。
 */
export function componentMeans(w: StationWaveform): [number, number, number] {
  return w.gal.map((c) => {
    let sum = 0
    let count = 0
    for (let i = 0; i < c.length; i++) {
      const v = c[i]
      if (Number.isFinite(v)) {
        sum += v
        count++
      }
    }
    return count === 0 ? 0 : sum / count
  }) as [number, number, number]
}

/** 画面に出す形に整えた波形（平均を引いた値と、そのサンプルが揃っているか）。読むたびに作り直さないために 1 度だけ組む。 */
export interface PreparedStationWaveform {
  readonly startMs: number
  readonly msPerSample: number
  /** 平均を引いた 3 成分（gal）。抜けは `NaN` */
  readonly gal: readonly [Float32Array, Float32Array, Float32Array]
  /** 3 成分が揃っていれば 1、どれかが抜けていれば 0 */
  readonly memberCount: Float32Array
  /** 最後のサンプルの次の時刻（epoch ms） */
  readonly endMs: number
}

/** 平均を引き、揃っているかを数えた形にする。 */
export function prepareStationWaveform(w: StationWaveform): PreparedStationWaveform {
  const means = componentMeans(w)
  const n = w.gal[0].length
  const gal = w.gal.map((c, ci) => {
    const out = new Float32Array(n)
    for (let i = 0; i < n; i++) out[i] = c[i] - means[ci]
    return out
  }) as unknown as [Float32Array, Float32Array, Float32Array]
  const memberCount = new Float32Array(n)
  for (let i = 0; i < n; i++) memberCount[i] = Number.isFinite(gal[0][i]) && Number.isFinite(gal[1][i]) && Number.isFinite(gal[2][i]) ? 1 : 0
  const msPerSample = 1000 / w.samplingHz
  return { startMs: w.startMs, msPerSample, gal, memberCount, endMs: w.startMs + n * msPerSample }
}

/**
 * 波形のうち `[fromMs, untilMs]` に入るサンプルの窓。重ならなければ `null`。`untilMs` は再生の時刻（それより先は写さない）。
 * **配列は写さず、整えた波形の一部を指す**（下端の波形は 0.3 秒ごとに読むので、読むたびに確保しない）。読む側は書き換えないこと。
 */
export function sliceStationWaveform(w: PreparedStationWaveform, fromMs: number, untilMs: number): SeismoWaveWindow | null {
  const total = w.gal[0].length
  const first = Math.max(0, Math.ceil((fromMs - w.startMs) / w.msPerSample))
  const last = Math.min(total - 1, Math.floor((untilMs - w.startMs) / w.msPerSample))
  if (last < first) return null
  const end = last + 1
  return {
    firstSampleMs: w.startMs + first * w.msPerSample,
    msPerSample: w.msPerSample,
    gal: [w.gal[0].subarray(first, end), w.gal[1].subarray(first, end), w.gal[2].subarray(first, end)],
    memberCount: w.memberCount.subarray(first, end),
  }
}
