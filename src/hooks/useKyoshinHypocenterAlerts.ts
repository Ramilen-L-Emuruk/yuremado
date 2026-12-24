import { useEffect, useRef } from 'react'
import type { AppSettings } from './useSettings'
import type { EEWAlert } from '../types/earthquake'
import type { HypocenterEstimate } from '../utils/kyoshinHypocenterTracker'
import { hypocenterPhrase, localizeEstimatePlaceName, takeConfirmedSpeech, takeNewHypocenters, type KyoshinHypocenterPhrase } from '../utils/kyoshinHypocenterAnnounce'
import { useEpicenterRegionLookup } from './useEpicenterRegionLookup'
import { notificationAllowed } from '../utils/notificationGate'
import { showBrowserNotification } from '../utils/notifications'
import { OPEN_REALTIME } from '../utils/notificationOpen'
import { useMessagesRef, usePlaceNamesRef } from '../i18n/I18nProvider'
import { log } from '../utils/logger'
import { loadEpicenterRegionLookup } from '../utils/epicenterRegionLoader'
import { haversineKm } from '../utils/geo'
import { maxTtsDelay } from '../utils/alertSound'
import type { EpicenterRegionLookup } from '../utils/epicenterRegionLookup'

/** 震央地名の表がまだ無いとき、取りに行って待つ上限（ミリ秒）。待つ間だけ知らせが遅れる */
const LOOKUP_WAIT_MS = 2000
/** 同じ地震とみなす推定どうしの距離（km）と発生時刻の差（秒）。束が分かれたり出直したりしたときの二重の知らせを省く */
const SAME_QUAKE_KM = 60
const SAME_QUAKE_SEC = 30
/** 揺れ検知の読み上げの予約（音との間の最大値）から、さらに空ける間（ミリ秒）。同じ描き直しで予約が前後しても後ろに並ぶように */
const AFTER_DETECTION_SPEECH_MS = 500

interface KyoshinHypocenterAlertsDeps {
  /** 地図に出している推定（App の `kyoshinHypocentersShown`。速報が出ている間は空で、速報と同じ時に生きていた束も除いてある） */
  hypocenters: readonly HypocenterEstimate[]
  settings: AppSettings
  /** cancelledAt 除外済みのアクティブ EEW（App 所有・毎レンダー更新）。読む直前に速報が出ていたら読まない */
  activeEEWsRef: React.MutableRefObject<ReadonlyMap<string, EEWAlert>>
  /**
   * 推定した震源を読み上げる（`useLiveEventHandler` の `speakKyoshinHypocenter`。読み上げ自体が切れていれば向こうで黙る）。
   * **必須にしている**（渡し忘れると設定を入れても黙って読まないため）。
   */
  speakHypocenter: (phrase: KyoshinHypocenterPhrase, delayMs: number, dropBeforeSpeaking: () => boolean) => void
  /** いまの揺れ検知の束（読み上げを確かな段まで待たせるのに使う） */
  detections: readonly { id: string; confidence: 'likely' | 'confirmed' }[]
}

/**
 * 揺れ検知から推定した震源（開発者タブのベータ）を、推定が初めて地図に出たときに 1 回だけ読み上げ・ブラウザ通知で知らせる。
 *
 * 2026-12-25 ユーザー回答 —— 文面「「推定震源、〇〇」でどう？」、深さ「深さを添える (Recommended)」、
 * 通知「端末の中の通知だけにする」（中継のプッシュ通知は送らない）。
 * 読み上げは揺れ検知の読み上げと同じ設定（「揺れ検知の読み上げ」と読み上げそのもの）、通知は揺れ検知の通知と同じ設定で出す。
 *
 * ベータを切っている間は推定そのものが空なので、毎秒の仕事は空の配列を見るだけ。
 */
export function useKyoshinHypocenterAlerts(deps: KyoshinHypocenterAlertsDeps): void {
  const { hypocenters, settings, activeEEWsRef, speakHypocenter, detections } = deps
  const messagesRef = useMessagesRef()
  const placeNamesRef = usePlaceNamesRef()
  /** 知らせた推定の鍵（`hypocenterAnnounceKey`）。出なくなった鍵は捨てる（→ `takeNewHypocenters`） */
  const announcedRef = useRef(new Set<string>())
  /** 最近知らせた推定の震央と発生時刻（同じ地震の二重の知らせを省く） */
  const recentRef = useRef<{ lat: number; lng: number; originMs: number }[]>([])
  const settingsRef = useRef(settings)
  settingsRef.current = settings
  const speakRef = useRef(speakHypocenter)
  speakRef.current = speakHypocenter
  // 震央地名の表はベータを入れたときだけ取りに行く。推定が出る頃には読み終えている（読めていなければ地名を言わない）
  const lookup = useEpicenterRegionLookup(settings.kyoshinHypocenterBeta)
  const lookupRef = useRef(lookup)
  lookupRef.current = lookup

  /** 読み上げを待たせている推定（束の id → 文）。束が確かな段に上がったら読む。束が消えたら捨てる */
  const pendingSpeechRef = useRef(new Map<string, KyoshinHypocenterPhrase>())
  const detectionsRef = useRef(detections)
  detectionsRef.current = detections
  /**
   * 待たせている読み上げのうち、束が確かな段に上がったものを予約する。2026-12-25 ユーザー回答「確かな段の前では読み上げは嫌かも。
   * 〇〇で揺れを検知の後に読み上げるようにしてほしい。」。揺れ検知の読み上げは確かな段に上がった描き直しで、効果音の長さだけ間を置いて
   * 予約される（`useKyoshinAlerts`）。こちらはその間の最大値（`maxTtsDelay`）より後に予約し、同じ層の順番待ちで必ず後ろに並べる
   */
  const flushSpeech = (): void => {
    for (const phrase of takeConfirmedSpeech(pendingSpeechRef.current, detectionsRef.current)) {
      speakRef.current(phrase, maxTtsDelay() + AFTER_DETECTION_SPEECH_MS, () => activeEEWsRef.current.size > 0)
    }
  }
  // 束の段が変わった描き直しで、待たせている読み上げを見直す
  useEffect(() => {
    flushSpeech()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 待たせている分は ref で持つ
  }, [detections])

  useEffect(() => {
    if (hypocenters.length === 0 && announcedRef.current.size === 0) return
    // 同じ地震が別の束で推定し直されたもの（震央が近く発生時刻も近い）は、もう知らせたものとして読まない・出さない
    const recent = recentRef.current
    const fresh = takeNewHypocenters(hypocenters, announcedRef.current).filter(est => {
      const dup = recent.some(r => Math.abs(r.originMs - est.originMs) <= SAME_QUAKE_SEC * 1000 && haversineKm(r.lat, r.lng, est.lat, est.lng) <= SAME_QUAKE_KM)
      return !dup
    })
    for (const est of fresh) recent.push({ lat: est.lat, lng: est.lng, originMs: est.originMs })
    while (recent.length > 20) recent.shift()
    const s = settingsRef.current
    if (fresh.length === 0 || !s.kyoshinHypocenterBeta) return
    const announce = (lookup: EpicenterRegionLookup | null) => {
      const s2 = settingsRef.current
      if (!s2.kyoshinHypocenterBeta) return
      for (const est of fresh) {
        const phrase = hypocenterPhrase(est, lookup)
        // 読み上げは、その束が確かな段に上がって「〇〇で揺れを検知。」を読んだ後にする（下の `flushSpeech`）
        if (s2.kyoshinDetectSpeech) pendingSpeechRef.current.set(est.detectionId, phrase)
        if (notificationAllowed(s2, 'detection')) {
          const m = messagesRef.current
          const name = phrase.regionName === null ? null : localizeEstimatePlaceName(phrase.regionName, placeNamesRef.current)
          showBrowserNotification(m.alertText.kyoshinHypocenterTitle, m.alertText.kyoshinHypocenterBody(name, phrase.depthKm), 'kyoshin-hypocenter', false, OPEN_REALTIME)
        }
      }
      flushSpeech()
    }
    const lookup = lookupRef.current
    if (lookup) {
      announce(lookup)
      return
    }
    // 表がまだ無い（読み込み中・前に失敗した）ときは、その場で取りに行き、`LOOKUP_WAIT_MS` まで待ってから知らせる。
    // 待っても取れなければ地名なしで知らせる（カードの行と地名が食い違わないよう、取れた表は共有の取得口に残る）
    let done = false
    const finish = (l: EpicenterRegionLookup | null) => {
      if (done) return
      done = true
      if (!l) log.info('[kyoshin] 震央地名の区域の表を待ちきれず、推定した震源を地名なしで知らせる')
      announce(l)
    }
    const timer = setTimeout(() => finish(null), LOOKUP_WAIT_MS)
    loadEpicenterRegionLookup().then(
      (l) => { clearTimeout(timer); finish(l) },
      () => { clearTimeout(timer); finish(null) },
    )
    // 設定・口・辞書は ref で最新を読む。推定の一覧が変わったときだけ動く
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hypocenters])
}
