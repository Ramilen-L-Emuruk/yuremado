// 読み上げない時間帯（設定の窓「音と読み上げ」の行。2026-12-16 ユーザー選択「毎日の時間帯」「すべて止める」「一緒に止める」
// 「受信時に切り替える (Recommended)」）。時間帯の中では、読み上げを切った端末と同じに扱う（どの報も読まない・時報の声も出さない・
// 声の代わりに受信した瞬間にタブを切り替える）。時間帯の判定は時報の鳴らさない時間帯と同じ関数（`isInQuietHours`）を使う。

import { isInQuietHours } from './timeSignal'

/** 時間帯の判定が読む設定 */
export interface SpeechQuietSettings {
  ttsQuietEnabled: boolean
  ttsQuietStartMin: number
  ttsQuietEndMin: number
}

/** `atMs` が読み上げない時間帯に入るか。始まりは含み、終わりは含まない。始まりと終わりが同じなら時間帯は空 */
export function isSpeechQuietAt(atMs: number, s: SpeechQuietSettings): boolean {
  return s.ttsQuietEnabled && isInQuietHours(atMs, s.ttsQuietStartMin, s.ttsQuietEndMin)
}

/**
 * `nowMs` より後で、次に時間帯へ入る・出る時刻（現地時刻の分の頭）。時間帯が無効か空なら null。
 * 夏時間の切り替わりで現地の時計が飛ぶ日も、分の頭を 1 つずつ組み直して探す（最大 2 日ぶん）
 */
export function nextSpeechQuietBoundary(nowMs: number, s: SpeechQuietSettings): number | null {
  if (!s.ttsQuietEnabled || s.ttsQuietStartMin === s.ttsQuietEndMin) return null
  const d = new Date(nowMs)
  let best: number | null = null
  for (let dayOffset = 0; dayOffset <= 2; dayOffset++) {
    for (const min of [s.ttsQuietStartMin, s.ttsQuietEndMin]) {
      const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + dayOffset, Math.floor(min / 60), min % 60, 0, 0).getTime()
      if (c > nowMs && (best === null || c < best)) best = c
    }
    if (best !== null) return best
  }
  return best
}

/** 設定のうち、今の時刻で読み上げが効くか（読み上げが入で、読み上げない時間帯の外） */
export function speechActiveAt(atMs: number, s: SpeechQuietSettings & { ttsEnabled: boolean }): boolean {
  return s.ttsEnabled && !isSpeechQuietAt(atMs, s)
}
