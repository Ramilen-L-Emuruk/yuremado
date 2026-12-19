// 今が読み上げない時間帯か（→ `utils/speechQuietHours.ts`）。時間帯の境の時刻にタイマーを置いて切り替える。
// 裏のタブではタイマーが間引かれて境から最大 1 分ほど遅れるので、画面に戻ったときにも測り直す。
// 境のタイマーだけでは、スリープからの復帰（画面が見えたまま戻ると `visibilitychange` も来ない）・時計の較正のし直しで、
// 判定が次の境までずれたまま残る。なので一定の間隔でも測り直す。
//
// **時刻は本当の今の時刻（`liveServerNow`）で見る。** リプレイ中の `serverNow` は再生している時刻を返すが、リプレイ中は
// 時間帯を見ない（2026-12-16 ユーザー選択「リプレイ中は見ない」）。本当の時刻で測り続けておけば、リプレイを止めたその描画から
// 正しい値で効く。

import { useEffect, useState } from 'react'
import { liveServerNow } from '../utils/clock'
import { isSpeechQuietAt, nextSpeechQuietBoundary, type SpeechQuietSettings } from '../utils/speechQuietHours'

/** 境のタイマーを、分の頭より少し後ろへずらす（ms）。早く起きて時間帯の手前を測るのを避ける */
const BOUNDARY_SLACK_MS = 250

/** 境のタイマーとは別に測り直す間隔（ms）。判定は `Date` を数回作るだけで、値が変わらなければ描き直しも起きない */
const REMEASURE_INTERVAL_MS = 30_000

/**
 * @param applies 時間帯を見るか。リプレイ中は偽を渡す。偽の間も測るのは続け、答えだけ偽にする
 */
export function useSpeechQuietHours(s: SpeechQuietSettings, applies: boolean): boolean {
  const { ttsQuietEnabled, ttsQuietStartMin, ttsQuietEndMin, ttsQuietDays } = s
  const [quiet, setQuiet] = useState(() => isSpeechQuietAt(liveServerNow(), s))

  useEffect(() => {
    const cfg = { ttsQuietEnabled, ttsQuietStartMin, ttsQuietEndMin, ttsQuietDays }
    let timer: ReturnType<typeof setTimeout> | null = null
    const measure = () => {
      if (timer !== null) clearTimeout(timer)
      timer = null
      const now = liveServerNow()
      setQuiet(isSpeechQuietAt(now, cfg))
      const next = nextSpeechQuietBoundary(now, cfg)
      if (next !== null) timer = setTimeout(measure, next - now + BOUNDARY_SLACK_MS)
    }
    measure()
    // 時間帯を切っていれば、測り直しても答えは変わらない
    const interval = ttsQuietEnabled ? setInterval(measure, REMEASURE_INTERVAL_MS) : null
    const onVisible = () => { if (document.visibilityState === 'visible') measure() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      if (timer !== null) clearTimeout(timer)
      if (interval !== null) clearInterval(interval)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [ttsQuietEnabled, ttsQuietStartMin, ttsQuietEndMin, ttsQuietDays])

  return quiet && applies
}
