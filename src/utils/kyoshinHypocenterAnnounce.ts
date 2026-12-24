/**
 * 揺れ検知から推定した震源（開発者タブのベータ）を、検知のカード・読み上げ・ブラウザ通知へ出すための部品。
 *
 * 出し方は 2026-12-25 のユーザー回答で決まった —— 文面「「推定震源、〇〇」でどう？」、深さ「深さを添える (Recommended)」、
 * 通知「端末の中の通知だけにする」（中継のプッシュ通知は送らない）、読み上げ「読み上げも約でいい。なんでおよそに言い換えた？」、
 * 地名「震央地名にする (Recommended)」。
 * 文そのものは言語ごとの辞書（画面は `realtime.detection.hypocenter`・通知は `alertText.kyoshinHypocenter*`・
 * 読み上げは語表の `kyoshin.hypocenter`）が組む。ここでは震央地名と丸めた深さだけを決める。
 */
import type { HypocenterEstimate } from './kyoshinHypocenterTracker'
import type { EpicenterRegionLookup } from './epicenterRegionLookup'
import type { PlaceNameLookup } from '../i18n/placeNames'

/** 深さを丸める刻み（km）。推定の深さは格子で解くので、1 km 単位で出すと確かさ以上に細かく見える */
export const HYPOCENTER_DEPTH_STEP_KM = 10

/**
 * 出す深さ（km）。`HYPOCENTER_DEPTH_STEP_KM` 刻みの最も近い値にし、下限を 1 刻み（10 km）にする
 * （「深さ約0km」と言わない）。
 */
export function hypocenterDepthRoundedKm(depthKm: number): number {
  return Math.max(HYPOCENTER_DEPTH_STEP_KM, Math.round(depthKm / HYPOCENTER_DEPTH_STEP_KM) * HYPOCENTER_DEPTH_STEP_KM)
}

/**
 * 推定した震源の地名（日本語の震央地名）。**カード・読み上げ・ブラウザ通知の 3 つの出口はどれもここだけを通る。**
 *
 * 気象庁の震央地名の区域の表（`epicenterRegionLookup`）で座標を引く（2026-12-25 ユーザー回答「震央地名にする (Recommended)」）。
 * 表をまだ読み終えていない（`lookup` が null）・どの区域にも入らないときは null（地名を言わない）。
 */
export function estimatePlaceName(
  est: Pick<HypocenterEstimate, 'lat' | 'lng'>,
  lookup: EpicenterRegionLookup | null,
): string | null {
  return lookup ? lookup.lookup(est.lat, est.lng) : null
}

/**
 * {@link estimatePlaceName} の日本語の震央地名を、画面・通知の言語の名前へ引く。地震情報の震央名と同じ地名の表（`epi`）で引き、
 * 表に無ければ日本語のまま（読み上げは `ttsText.ts` の `epicenterToSay` が同じ表を引く）。
 */
export function localizeEstimatePlaceName(name: string, place: PlaceNameLookup): string {
  return place('epi', name)
}

/**
 * 推定した震源について言うこと。`regionName` は日本語の震央地名（{@link estimatePlaceName}。引けなければ null）、
 * `depthKm` は丸めた深さ。画面・通知・読み上げの言語の名前へは、それぞれが組む時点で引く。
 */
export interface KyoshinHypocenterPhrase {
  readonly regionName: string | null
  readonly depthKm: number
}

export function hypocenterPhrase(
  est: Pick<HypocenterEstimate, 'lat' | 'lng' | 'depthKm'>,
  lookup: EpicenterRegionLookup | null,
): KyoshinHypocenterPhrase {
  return { regionName: estimatePlaceName(est, lookup), depthKm: hypocenterDepthRoundedKm(est.depthKm) }
}

/**
 * 1 つの推定を見分ける鍵。束の名前（`e12` など）は検知器を作り直すと振り直されるので、解を出したデータ時刻と組にする。
 */
export function hypocenterAnnounceKey(est: Pick<HypocenterEstimate, 'detectionId' | 'estimatedAtMs'>): string {
  return `${est.detectionId}@${est.estimatedAtMs}`
}

/**
 * いま出ている推定のうち、まだ知らせていないものを返し、知らせたことにする（`announced` を書き換える）。
 *
 * **覚えるのは、いま出ている推定だけ**（出なくなった鍵は捨てる）。推定は束ごとに 1 度だけ出て、S 波の円が広がりを越えるか
 * 束が消えると二度と出ないので、捨てても同じ推定を 2 度知らせることはない。時間軸が変わる（リプレイの開始・停止）と
 * 束がいったん消えるので、同じ地震を再生し直したときはまた知らせる。
 */
export function takeNewHypocenters(
  shown: readonly HypocenterEstimate[],
  announced: Set<string>,
): HypocenterEstimate[] {
  const keys = new Set(shown.map(hypocenterAnnounceKey))
  for (const k of [...announced]) if (!keys.has(k)) announced.delete(k)
  const fresh: HypocenterEstimate[] = []
  for (const est of shown) {
    const key = hypocenterAnnounceKey(est)
    if (announced.has(key)) continue
    announced.add(key)
    fresh.push(est)
  }
  return fresh
}

/**
 * 読み上げを待たせている推定（束の id → 文）のうち、束が確かな段に上がったものを取り出して返す（取り出した分は `pending` から消す）。
 * 束が消えたものは読まずに捨てる。確かな段の前の束は待たせたまま（2026-12-25 ユーザー回答「確かな段の前では読み上げは嫌かも。
 * 〇〇で揺れを検知の後に読み上げるようにしてほしい。」）
 */
export function takeConfirmedSpeech<T>(pending: Map<string, T>, detections: readonly { id: string; confidence: 'likely' | 'confirmed' }[]): T[] {
  if (pending.size === 0) return []
  const byId = new Map(detections.map(d => [d.id, d.confidence]))
  const ready: T[] = []
  for (const [id, item] of [...pending]) {
    const c = byId.get(id)
    if (c === undefined) { pending.delete(id); continue }
    if (c !== 'confirmed') continue
    pending.delete(id)
    ready.push(item)
  }
  return ready
}
