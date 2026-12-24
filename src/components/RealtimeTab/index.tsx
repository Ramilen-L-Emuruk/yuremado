// リアルタイムタブの右パネル。地図エリアは JapanMap が強震モニタ（観測点）と
// 予報円を描画し、ここでは EEW 情報カード・強震モニタ検知(V2)カード・注記を表示する。
// 震度スケールの凡例は地図へ重ねる `MapLegend` が持つ（同じものを 2 箇所に出さない）。
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useFieldFlash, type FieldFlash } from '../../hooks/useFieldFlash'
import { EEW_FLASH_COLOR, UPDATE_MARK_WASH, EEW_HIGHLIGHT_FADE_MS } from '../../utils/updateMark'
import type { EEWAlert } from '../../types/earthquake'
import type { EnsembleDetection } from '../../utils/kyoshinEnsembleTracker'
import { ensembleRows, ensembleSummary } from '../../utils/kyoshinEnsembleEvidence'
import type { DetectedPoint } from '../../utils/kyoshinDetectionView'
import type { SWaveArrival, SWaveArrivalRow } from '../../hooks/useSWaveCountdown'
import { usePageVisible } from '../../hooks/usePageVisible'
import { useFollowScroll, scrollParentOf } from '../../hooks/useFollowScroll'
import { cancelBlockOffset } from '../../utils/cancelBlockOffset'
import { depthText, formatDateTime, formatTime, hasDepth, hasMagnitude, magnitudeHeadingText, magnitudeWithConditionText } from '../../utils/formatters'
import { getIntensityColor, intensityShortLabel, getEewAreaIntensityLabel, getIntensityBgColor, getMagnitudeColor, getDepthColor } from '../../utils/intensity'
import { getLpgmClassColor, isValidLpgmClass, lpgmShortLabel } from '../../utils/lpgm'
import { eewAreas, eewEventKey, eewMaxScaleInfo, eewMaxLpgmClassInfo, eewSerial, eewSerialSeries, eewDisplaySerial, computeDisplayEEWLevel, eewNoForecastReason, canPresentLpgmClass, isEewScaleZeroForecast, statesEewLpgmClassZero, eewEpicenterRankLabel, eewEpicenterRank2Label, eewMagnitudeRankLabel, eewMagnitudePointsLabel, eewForecastChangeText, isEewHypocenterSettled, isEewAreaArrived, sortEewWarningRegions, eewAreaArrivalKind, eewArrivalEtaSec, isProvisionalHypocenter, compareEewNewestFirst } from '../../utils/eew'
import { eewForecastChangeFirstSeenAt } from '../../utils/eewForecastChangeSeen'
import { KYOSHIN_SUB_ZERO_COLOR, intensityGradeLabel, kyoshinIndexShortLabelText, kyoshinIndexToJma, kyoshinIntensityColor } from '../../utils/kyoshinIntensity'
import { SHINDO0_COLOR } from '../../utils/measuredIntensity'
import { liftForContrast } from '../../utils/contrast'
import { quakeTileColors, TileScaleLabel } from '../EarthquakeTab/QuakeListRow'
import { CANCEL_FADE_MS, fadeIn } from '../EarthquakeTab/quakeMotion'
import { DescriptionTip } from '../DescriptionTip'
import { SerialBadge } from '../SerialBadge'
import { isEewWarningKindCode } from '../../utils/eewKind'
import { serverNow } from '../../utils/clock'
import { log } from '../../utils/logger'
import { hasKnownEpicenter } from '../../utils/geo'
import { getSubRegionsCache, onSubRegionsLoaded, type SubRegion } from '../../utils/subregions'
import { dominantRegionName } from '../../utils/kyoshinRegionName'
import type { HypocenterEstimate } from '../../utils/kyoshinHypocenterTracker'
import { hypocenterPhrase, localizeEstimatePlaceName } from '../../utils/kyoshinHypocenterAnnounce'
import { useEpicenterRegionLookup } from '../../hooks/useEpicenterRegionLookup'
import { useMessages, usePlaceNames } from '../../i18n/I18nProvider'
import type { PlaceNameLookup } from '../../i18n/placeNames'
import { eewPrefDisplayName } from '../../data/eewPrefectureCodes'
import type { RealtimeWords } from '../../utils/eew'
import type { Messages } from '../../i18n/messages'



interface Props {
  eews: EEWAlert[]
  /**
   * いま読み上げが語っている緊急地震速報の識別子（`eewEventKey`）。語っていなければ null。
   *
   * **同時に複数が発表されると、読み上げは eventId をまたいで交錯する** —— 発話そのものは
   * 1 本の待ち行列で直列化しているが、予想値の発火は eventId ごとに独立した安定待ちを経るため
   * 発報順とは一致せず、しかも震源名を声にするのは第 1 フェーズだけなので、予想値の発話を聞いても
   * それがどの地震のものか判らない。**「どちらか」は画面が担う**（詳細は `useEewSpeakingCard`）。
   */
  speakingEewKey?: string | null
  /**
   * 予想震度の付かない待ちが切れた緊急地震速報の識別子（`eewEventKey`）。
   * 「予想震度なし」のバナーが理由を添えるかを決める（`eewNoForecastReason` の `waited`）。
   * 読み上げと同じ待ちから作る（`useLiveEventHandler` の `eewNoForecastSettledKeys`）。
   */
  eewNoForecastSettledKeys: ReadonlySet<string>
  swaveArrival: SWaveArrival | null
  /** V2 検知エンジンの検知イベント（音・自動タブ切替・自動フィット・カード表示を駆動）。 */
  kyoshinV2Detections: readonly EnsembleDetection[]
  /**
   * 揺れ検知から推定した震源（開発者タブのベータ）。**地図に出しているのと同じ並び**（App の `kyoshinHypocentersShown`。
   * 速報が出ている間は空）。検知カードに、その束の推定が出ている間だけ 1 行ずつ添える。
   */
  kyoshinHypocenters: readonly HypocenterEstimate[]
  /**
   * 検知カードが集計する観測点。**地図の検知点マーカーが描くのと同一の点列**を受け取る
   * （`deriveKyoshinView` が描く点（`drawnKeys`）から用意する。両者で別々に計算すると黙って食い違う）。
   */
  kyoshinDetectedPoints: DetectedPoint[]
  /**
   * このタブがユーザーの目に入っているか（リアルタイムタブが選ばれていて、かつパネルが
   * 畳まれていない）。タブは選ばれていなくてもマウントされたまま描画が走るため、可視性は
   * props で受け取るしかない。ブラウザのタブ・ウィンドウ側の可視性は App では判らないので、
   * `usePageVisible` で合成する。用途は検知カードのバー幅スケールの張り直し判定。
   */
  visible: boolean
  activeLpgmEventId?: string | null
  onToggleLpgm?: (eventId: string) => void
  onDeactivateLpgm?: () => void
}

/**
 * 予想震度が付いていない報で、震度の枠の上に添える理由の文。判定は `eewNoForecastReason` に委ねる
 * （読み上げの「〜のため、予想震度なし。」と同じ判定を使う。ここで深さや `condition` を
 * 直接見ると、閾値を動かしたときに画面と音声が食い違う）。
 *
 * 理由が判らないとき（`unknown`）は何も添えない（null）。値が遅れて付く可能性が残る状態で、
 * 気象庁が「発表しない」と決めたわけではないため。
 *
 * `noForecastWaited` … 値の付かない待ちが切れたか（`useLiveEventHandler` の
 * `eewNoForecastSettledKeys`）。切れた後に精度ランク 1 なら、読み上げと同じく「単独点処理のため」を
 * 添える（2026-10-15 ユーザー承認「出す(推奨)」）。
 */
function noForecastReasonLabel(eew: EEWAlert, noForecastWaited: boolean, rt: RealtimeWords): string | null {
  const reason = eewNoForecastReason(eew, noForecastWaited)
  return reason === 'deep' ? rt.noForecastReason.deep
    : reason === 'assumed' || reason === 'singleStation' ? rt.noForecastReason.singleStation
    : null
}

/**
 * 緊急地震速報のカードの時刻。地震タブの時刻（`formatQuakeTime`「11月4日 0:49」）と同じ書き方に、電文が持つ秒を残す
 * （2026-11-04 ユーザー選択「「11月4日 1:13:27」 (Recommended)」）。例: 11月4日 1:13:27。読めなければ null
 *
 * 月・日と時・分は辞書の `monthDayTime`（言語ごとの書き方）で組み、その後ろに秒を足す。辞書の書き方は
 * どの言語も分で終わる（日本語「11月4日 1:13」・英語「Nov 4, 01:13」）ので、秒を足しても読み順は崩れない
 */
function formatEewTime(iso: string, w: Pick<Messages['formats'], 'monthDayTime'>): string | null {
  const t = formatDateTime(iso)
  if (!t) return null
  const [, y, M, d, h, m, sec] = /^(\d+)\/(\d+)\/(\d+) (\d+):(\d+):(\d+)$/.exec(t) ?? []
  if (!M) return t
  return `${w.monthDayTime(new Date(Number(y), Number(M) - 1, Number(d), Number(h), Number(m)))}:${sec}`
}

/**
 * 「程度以上」の語を、札の前に来る部分と後ろに来る部分に分けて返す（震度の枠は札を大きく、語を小さく描くため）。
 * 日本語は前が空・後ろが「程度以上」、英語は前が「About」・後ろが「or higher」、簡体字は前が「约」・後ろが「以上」
 */
function approxAboveParts(w: Pick<Messages['formats'], 'approxAboveBefore' | 'approxAboveAfter'>): { before: string; after: string } {
  return { before: w.approxAboveBefore(), after: w.approxAboveAfter }
}

/**
 * 「予想が変わった」の帯を最低どれだけ出し続けるか。
 *
 * **決めているのは「変化が続いている間、帯が途切れないこと」。** 実電文（2026-06-01〜09-06・
 * 334 イベント）では、変化を立てた報から次の変化までが**別の文言へ差し替わる場合で最大 9 秒**・
 * **同じ文言の再発で最大 4 秒**だった。10 秒あればどちらも覆う。
 *
 * **次の報が来るまでの間隔（最大 10 秒）はこの値の根拠にならない。** 変化なしの報では帯を
 * 消さないので、報が何秒後に来るかは関係がない。
 *
 * 上限の側は、EEW のカード自体が最終報から 60 秒以上出ていることに対して十分短いこと
 * ―― 変化が止まったあと、帯だけが居座らない。
 *
 * **これは実時計で測る。** 画面に出ている時間は利用者が読むのに要る時間なので、リプレイの
 * 再生時計（`useEarthquakes` が電文の失効に使っているもの）には乗せていない。再生に倍速を
 * 入れるなら、ここを見直すかどうかを判断すること。
 */
export const EEW_FORECAST_CHANGE_HOLD_MS = 10_000

/**
 * 到達予測の一覧で、残り秒数を差し迫ったものとして色分けする境目。
 *
 * **実電文の分布から決めた。** 未到達の区域 4,004 件で、発表から到達までは中央値 17 秒・
 * p90 44 秒（2025-01-02〜2026-09-11 の VXSE45 9,871 通を走査）。20 秒で切ると、強調される
 * 区域は 1 報あたり中央値 6 件・最大 18 件に収まる。境目を広げるほど一覧の大半が赤くなり、
 * 「差し迫っている」の意味が薄れる。
 */
const ARRIVAL_SOON_SEC = 20

/**
 * 到達予測の一覧を折り返す、列の最小幅と列数の上限（CSS の `columns` へ渡す）。
 *
 * **列数を画面幅で分岐させず、ブラウザに決めさせる。** パネルの実寸は左右分割で約 359px・
 * 上下分割ではビューポート幅ぶん（実測 873px）と倍以上違ううえ、UI 倍率（`uiScale`）でも動く。
 * `columns: <最小幅> <上限>` なら入るだけ列が作られる。これは広い組（パネル 520px 以上）の指定で、
 * 狭い組は 2 列に固定する（→ 一覧の描画箇所）。
 *
 * 最小幅は行の中身から決めた —— 震度バッジ（`ARRIVAL_BADGE_WIDTH`）＋区域名 7 文字＋残り秒数。
 * **rem で持つ**ので UI 倍率を上げれば列の幅も一緒に伸びる（px 固定だと、文字だけ大きくなって
 * 区域名が切れる）。上限を置くのは、広い画面で 5 列・6 列になると 1 行の対応を目で追えなくなるため。
 */
const ARRIVAL_COLUMN_MIN_WIDTH = '10.5rem'
const ARRIVAL_COLUMN_MAX_COUNT = 3
/**
 * 震度バッジの**最小**幅。「5弱」「5強」が入る値。描いた後は一覧でいちばん広い札の幅（`--rt-badge-w`）にそろえるので、
 * これは測る前と測れないときの下限。
 *
 * **固定幅にしない。** 上限が定まらない予想には「程度以上」が付き（→ `getIntensityLabelWithApproxAbove`）、
 * 「6強程度以上」は 6 文字になる。固定幅だと折り返して 2 行になり、その行だけ高さが崩れる
 * （テストボタンの EEW 初報がこの形を持つ）。**語は縮められない** —— 気象庁の表現をそのまま使う
 * 決まりなので（→ docs/spec/eew-spec.md §4）、伸びる側で受ける。
 */
const ARRIVAL_BADGE_MIN_WIDTH = '1.75rem'

/** その報の帯を、あと何ミリ秒出すか。手元で初めて見た時刻（→ `eewForecastChangeFirstSeenAt`）から数える。 */
function eewForecastChangeRemainingMs(key: string, nowMs: number): number {
  return eewForecastChangeFirstSeenAt(key, nowMs) + EEW_FORECAST_CHANGE_HOLD_MS - nowMs
}

/**
 * 気象庁が「予想が変わった」と書いてきた帯（電文の `Appendix`）を、最低
 * {@link EEW_FORECAST_CHANGE_HOLD_MS} は出し続ける。
 *
 * **電文はそれを 1 通しか言わない。** 実電文（2026-06-01〜09-06・334 イベント）では、変化を
 * 立てた 55 通の次の報までの間隔が中央 1 秒で、**次の報は値を 0 に戻す**（第 1 報を除く
 * ほぼ全通が `Appendix` を持ち、変化が無いときは 0 を載せてくる）。報の状態をそのまま描くと
 * 帯は 1 秒で消え、実質誰も読めない。
 *
 * **保持の判定は `Appendix` の有無ではなく「変化を伝える値か」で行う**
 * （`eewForecastChangeText` が非空を返すか）。オブジェクトの有無で見ると、変化なしの続報を
 * 「新しい値」として採ってしまい、保持が効かない。
 *
 * **新しい変化が来たら差し替えて計時し直す。** 保持は「変化なしの報で消さない」ためのもので、
 * 気象庁が言い直したものを抑えるためではない（実測では 55 通のうち 33 通が 10 秒以内に別の
 * 文言へ差し替わる）。
 *
 * **計時を張り直す契機は報番号。文言の変化では足りず、`eew` の参照でも見てはいけない。**
 * 同じ文言が離れた報で再び立つ形が実在する（55 通中 5 通）ので文言だけでは 2 度目を拾えない。
 * 一方で `eew` の参照は「新しい報が届いた」ことの**代理値にすぎない** ―― `useEarthquakes` は
 * 報の到着以外でも EEW を作り直す（遅れて届いた電文の報からの区域・仮定震源の別の補い、取消の適用）。
 */
function useHeldForecastChange(eew: EEWAlert, rt: RealtimeWords): string {
  const text = eewForecastChangeText(eew, rt)
  const serial = eewSerial(eew)
  // 報番号は数え方（系列）ごとの番号なので、系列も鍵に入れる（警報の第 N 報と予報の第 N 報を取り違えない）
  const seenKey = `${eewEventKey(eew)}#${eewSerialSeries(eew)}#${serial}#${text}`
  const [held, setHeld] = useState(() => (text && eewForecastChangeRemainingMs(seenKey, Date.now()) > 0 ? text : ''))
  const timerRef = useRef(0)
  useEffect(() => {
    // 変化を伝えていない報では何もしない ―― 消さずに据え置くのがこのフックの本体。
    //
    // **起動時・張り直しの復元とリプレイの初期状態でも出す**（発表から保持時間を過ぎた報でも、手元で初めて見た
    // 時刻から保持時間ぶん出す。2026-10-30 ユーザー選択「今と同じ文面で出す」）。電文が言っている変化なので、
    // ライブで見ていなかったことを理由に落とさない。
    //
    // **計時は報ごとに 1 回だけ。** 手元で初めて見た時刻を覚えておき、カードを作り直した（タブを移って戻った・
    // 一覧が組み替わった）ときは残りの時間だけ出す。覚えずに張り直すと、同じ報の帯が作り直すたびに出直す。
    if (!text) return
    const remaining = eewForecastChangeRemainingMs(seenKey, Date.now())
    window.clearTimeout(timerRef.current)
    if (remaining <= 0) { setHeld(''); return }
    setHeld(text)
    timerRef.current = window.setTimeout(() => setHeld(''), remaining)
  }, [text, serial, seenKey])
  useEffect(() => () => window.clearTimeout(timerRef.current), [])
  // **取消の報でも出す**（2026-10-30 ユーザー選択「今と同じ文面で出す」）。取消電文は `Appendix` を持たないが、
  // 状態更新は取消を `{ ...表示中の EEW, cancelledAt }` の形で当てるため（`useEarthquakes` の eew ケース）、
  // 直前の報が立てた帯はその計時のまま残る。取消の幕の下で、取り消される前の報が何を言っていたかを読める。
  return held
}

/**
 * 1 秒ごとに現在時刻を進める。到達予測の一覧が出す残り秒数のために使う。
 *
 * **`active` が false の間はタイマーを持たない。** 条件は 2 つ。
 *
 * - 到達予測の欄が出るのは区域を持つ報だけ（実電文では VXSE45 の 85.2% が区域 0 件 ——
 *   9,871 通中 8,410 通）。常に回すと、その欄を出していない EEW カードまで毎秒再描画される
 * - **画面に出ていない間も止める。** タブは全部マウントしたままなので、別のタブを見ている間も
 *   回り続ける。同じファイルの検知カードが `visible && pageVisible` で同じ扱いをしている
 *
 * **止めている間に進んだぶんは、再開した瞬間に合わせる**（`setNow` を先に 1 回呼ぶ）。これが
 * 無いと、タブへ戻った直後の 1 秒だけ古い残り秒数が出る —— ブラウザは非可視タブの
 * `setInterval` を数十秒まで間引くので、ずれは 1 秒では済まない。
 *
 * **時刻は `serverNow()` から採る。** 壁時計を使うと、端末の時計がずれている場合と
 * リプレイ中（再生時計は `serverNow` にだけ反映される）に残り秒数が実際と食い違う。
 */
function useSecondTick(active: boolean): number {
  const [now, setNow] = useState(() => serverNow())
  useEffect(() => {
    if (!active) return
    setNow(serverNow())
    const id = window.setInterval(() => setNow(serverNow()), 1000)
    return () => window.clearInterval(id)
  }, [active])
  return now
}


/** 取消の文字の塊の高さに上限を付けるとき、枠の上下に残しておく幅（合わせて 2 倍を引く）。 */
const CANCEL_BLOCK_VIEW_MARGIN_PX = 8

/**
 * 緊急地震速報のカードの取消の幕で、文字の塊（「取消」・定型文・理由）を、カードのうち見えている範囲の
 * 真ん中へ置く（位置の決め方は {@link cancelBlockOffset}）。
 *
 * **塊を幕の縦の真ん中に固定すると、枠より高いカードでは頭を見ている間ずっと「取消」が枠の外にある**
 * （スマホで実際に起きた）。そこで枠のスクロールと、枠・カード・塊の寸法の変化を見張り、そのたびに
 * 位置を決め直す。
 *
 * - **ずらすのは `transform` で行う。** レイアウトを変えないので、寸法の見張りが自分の書き込みで
 *   また呼ばれることがない。塊が幕の中でふだんどこにあるか（`offsetTop`）も、ずらす前の値のまま読める
 * - **スクロールのたびの計算は 1 コマに 1 回へまとめる**（`requestAnimationFrame`）。スクロールの
 *   知らせは 1 コマに何度も来ることがある
 * - **塊の高さには上限を付ける**（枠の高さから上下の余白を引いた高さ。`--cancel-view-h`）。上限を超える
 *   ぶんは理由の文が縮み、その中でスクロールする。枠より高い塊は真ん中に置いても上下が切れる
 *
 * 値はレンダーを通さず要素へ直接書く —— スクロールのたびにカードを描き直す理由が無い。
 * 見張りを持たない環境（テストの jsdom）では何もせず、塊は幕の縦の真ん中に置いたままにする。
 */
function useCancelOverlayPlacement(cardRef: React.RefObject<HTMLElement | null>, active: boolean) {
  const overlayRef = useRef<HTMLDivElement>(null)
  const blockRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const card = cardRef.current
    const overlay = overlayRef.current
    const block = blockRef.current
    if (!active || !card || !overlay || !block || typeof ResizeObserver !== 'function') return
    const scroller = scrollParentOf(card)
    if (!scroller) return
    const place = () => {
      const viewH = scroller.clientHeight
      // 枠の高さが 0（パネルを畳んでいる）の間は何も変えない（開いたときに枠の見張りが測り直す）。
      if (viewH <= 0) return
      overlay.style.setProperty('--cancel-view-h', `${viewH}px`)
      const view = scroller.getBoundingClientRect()
      const ov = overlay.getBoundingClientRect()
      const dy = cancelBlockOffset({
        overlayTop: ov.top,
        overlayBottom: ov.bottom,
        viewTop: view.top,
        viewBottom: view.top + viewH,
        blockNaturalTop: ov.top + block.offsetTop,
        blockHeight: block.offsetHeight,
      })
      if (dy !== null) block.style.transform = `translateY(${Math.round(dy)}px)`
    }
    let frame: number | null = null
    const onScroll = () => {
      if (frame !== null) return
      frame = requestAnimationFrame(() => { frame = null; place() })
    }
    place()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    const observer = new ResizeObserver(place)
    observer.observe(block)
    observer.observe(card)
    observer.observe(scroller)
    // カードの上に主要動の到達カードが出入りすると、カードの寸法は変わらず位置だけがずれる。
    // そのとき高さが変わる親（タブの器）も見張る
    if (card.parentElement) observer.observe(card.parentElement)
    return () => {
      scroller.removeEventListener('scroll', onScroll)
      observer.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [cardRef, active])
  return { overlayRef, blockRef }
}

function EEWCard({ eew, visible, speaking, followCancel, noForecastWaited, activeLpgmEventId, onToggleLpgm, onDeactivateLpgm }: {
  eew: EEWAlert
  /** 予想震度の付かない待ちが切れたか（`noForecastReasonLabel` の同名引数）。 */
  noForecastWaited: boolean
  /**
   * このカードが利用者の目に入っているか（リアルタイムタブが選ばれていて、パネルが畳まれておらず、
   * ブラウザのタブも表に出ている）。**用途は到達予測の残り秒数を進めるタイマーの開閉だけ。**
   * 検知カードが受け取るものと同じ合成（→ `KyoshinDetectionSummary`）。
   */
  visible: boolean
  /** 取消が届いたときにこのカードを寄せるか（取消がいちばん新しいカードだけ真）。 */
  followCancel: boolean
  /**
   * 読み上げがいまこの地震を語っているか。縁を強調し、視野に無ければ寄せる。
   *
   * **語り終わってすぐには偽へ戻らない。** その地震について語ることが残っているあいだ
   * （名乗りと予想値のあいだの安定待ちを含む）は真のままで、尽きてから短い残像を置いて
   * 落ちる（`useEewSpeakingCard`）。
   * 予想値の発話は短いので、鳴り終わりで落とすと声で気づいて目を移した人に何も残らない。
   */
  speaking?: boolean
  activeLpgmEventId?: string | null
  onToggleLpgm?: (eventId: string) => void
  onDeactivateLpgm?: () => void
}) {
  const { realtime: rt, formats: fw, quake: qm } = useMessages()
  const place = usePlaceNames()
  // 電文を編集・発表した官署。地震カードと同じ語（「編集官署 …」「発表官署 …」）で、2 つをひと塊にして
  // 情報名に続ける。入らなければ塊ごと下の行の右端へ落ちる（片方だけが落ちる形にしない）。
  // （2026-11-15 ユーザー回答「別行になるならさっきのほうがマシかなぁ」）
  const officeLabels = [
    eew.editorialOffice && `${qm.editorialOffice} ${eew.editorialOffice}`,
    eew.publishingOffice && `${qm.publishingOffice} ${eew.publishingOffice}`,
  ].filter((s): s is string => !!s)
  const officesNode = officeLabels.length > 0 && (
    <span className="inline-flex gap-x-2 whitespace-nowrap" data-testid="eew-offices">
      {officeLabels.map(s => <span key={s}>{s}</span>)}
    </span>
  )
  const { scale: maxScale, orAbove: maxScaleOrAbove } = eewMaxScaleInfo(eew)
  const scaleZero = isEewScaleZeroForecast(eew)
  const { cls: lpgmClass, over: lpgmClassOver } = eewMaxLpgmClassInfo(eew)
  const level = computeDisplayEEWLevel(eew)
  const isWarning = level >= 1
  const isSpecial = level === 2
  const areas = eewAreas(eew)
  const serial = eewDisplaySerial(eew)
  const { hypocenter } = eew.earthquake
  // **値が無いときは整形を呼ばない。** 呼ぶと「読めない値が来た」として記録され、
  // 「電文が時刻を持たない」ことと区別が付かなくなる（他の呼び出しと表記も揃う）。
  const originTimeText = eew.earthquake.originTime ? formatEewTime(eew.earthquake.originTime, fw) : null
  // 地震発現時刻（`Earthquake/ArrivalTime`）。Yahoo hypoInfo の報は配信せず空文字が入るので、
  // 空なら整形を呼ばずに行ごと出さない（上と同じ理由）。
  const arrivalTimeText = eew.earthquake.arrivalTime ? formatEewTime(eew.earthquake.arrivalTime, fw) : null
  // 震源が決まっていない報（仮定震源要素と「非常に強い揺れを検知」の報。→ `isProvisionalHypocenter`）。
  // 震源・規模・深さは仮の値（観測点直下 10km）なので、数値は伏せ、地名には未確定である旨を添える。
  // M・深さを伏せることは 2026-10-21 ユーザー承認「今のまま記録する (Recommended)」。
  const isAssumed = isProvisionalHypocenter(eew)
  const prefAreas = areas.filter(a => a.pref)

  /**
   * 続報で動いた欄を、1 秒かけて元の色へ戻す形で示す（→ `hooks/useFieldFlash.ts`）。
   *
   * **印を持続させない。** 緊急地震速報は秒の単位で続報が届くので、地震カードのように
   * 印を残すと次が来る前に消えず、光りっぱなしになって「いま動いた」を指せなくなる。
   *
   * 当てる先は**その欄で色に意味を持たない文字** —— 震源名と、規模・深さ・予想最大震度の
   * 「値の数字」（どれも白）。隣のラベルと枠は震度階級・段階の色なので触らない
   * （地震カードと同じ線引き。→ `utils/updateMark.ts`）。
   */
  const flash = useFieldFlash(eew.issue?.eventId ?? eew.id, {
    // 震央地名には大小が無いので `rank` を付けない（動いたことしか言えない）。
    hypocenterName: hypocenter.name ? { key: hypocenter.name } : undefined,
    // 規模が判らない報（`NaN`）にも順序を付けない（深さの番兵と同じ形）。
    magnitude: isAssumed
      ? undefined
      : hasMagnitude(hypocenter.magnitude)
        ? { key: hypocenter.magnitude.toFixed(1), rank: hypocenter.magnitude }
        // 規模の説明（「Ｍ不明」→「Ｍ８を超える巨大地震」など）が変わったら印を出す（→ `magnitudeCondition`）
        : { key: hypocenter.magnitudeCondition ?? '' },
    // **浅いほど危険なので順序は符号を反転させる**（地震カードと揃える）。
    //
    // **深さが判らない報（センチネル `-1`）には順序を付けない。** 符号を反転させると
    // `rank` が `+1` ＝「最も浅い」になり、30km から不明へ変わった続報で
    // **「浅くなった（危険側）」の赤が付く** ——値が判らなくなっただけなのに。
    // 地震カード側（`utils/quakeUpdateMark.ts`）が既に採っている形へ揃える。
    depth: isAssumed
      ? undefined
      : hasDepth(hypocenter.depth)
        // 「700km以上」（`depthAtLeast`）は同じ 700 でも別の値なので鍵に含める。
        ? { key: `${hypocenter.depth}${hypocenter.depthAtLeast ? '+' : ''}`, rank: -hypocenter.depth }
        : { key: '' },  // 値が無い欄の番兵（地震カード側の `UNKNOWN` と同じ）
    maxScale: maxScale >= 0
      // 上限が定まらない報（「震度4程度以上」）は同じ階級でも別の値。**順序は階級で見る**
      // —— 「程度以上」が付いたかどうかは大小ではない。
      ? { key: `${maxScale}${maxScaleOrAbove ? '+' : ''}`, rank: maxScale }
      : undefined,
    // 新たに警報の対象に加わった地方（電文の 2 つ目の `Item`。→ `addedWarningRegions`）。
    // **色を当てるのはその地方名だけ**（2026-10-22 ユーザー承認「一瞬色を付ける」）。
    // 順序は地方の数で見る —— 加わったなら数が増えるので「上がった」の色になる。
    // 警報の地方が無い報では欄ごと無いので、初めて警報になった報では光らない（欄の初出は動いたことにしない）。
    addedWarningRegions: (eew.warningRegions?.length ?? 0) > 0
      ? { key: (eew.addedWarningRegions ?? []).join('・'), rank: eew.warningRegions!.length }
      : undefined,
  })
  /**
   * 減衰させる欄に渡す `key`・`className`・`style`。
   *
   * **一度も動いていない欄にはクラスを当てない。** CSS アニメーションは要素が現れた時点で
   * 走るので、常に当てていると**カードが初めて出たときに全欄が光る** —— 「初めて現れた値は
   * 動いていない」という `useFieldFlash` の決まりと食い違う（実機で起きた）。
   *
   * `key` は値が動くたびに変わる。同じ要素のままではアニメーションが再生し直されないため、
   * 作り直させて減衰をやり直す。
   *
   * 色は向きで変わる（上がった＝赤・下がった＝緑・向きの無い変化＝白。→ `EEW_FLASH_COLOR`）。
   * **向きで分けるのはこのカードだけ** —— 値が秒ごとに書き換わって追えないため。
   * 地震・津波のカードは印が持続するので、値を見れば向きが分かる（→ `UPDATE_MARK_COLOR`）。
   *
   * **白は元から白い文字に効かない**ので、そのときは背後を光らせる（`UPDATE_MARK_WASH`）。
   */
  const fade = (f: FieldFlash | undefined, baseIsWhite = true) => {
    if (!f) return { key: 'fade-0', className: '', style: undefined }
    const wash = baseIsWhite && f.status === 'changed'
    return {
      key: `fade-${f.tick}`,
      className: wash ? ' update-fade-bg' : ' update-fade-text',
      style: {
        '--update-mark-color': wash ? UPDATE_MARK_WASH : EEW_FLASH_COLOR[f.status],
        '--update-fade-ms': `${EEW_HIGHLIGHT_FADE_MS}ms`,
      } as React.CSSProperties,
    }
  }

  // 気象庁が別の電文として発表する区分なので、その名称に合わせて名前も分ける（予報級＝VXSE45
  // 「緊急地震速報（地震動予報）」／警報級＝VXSE43「緊急地震速報（警報）」）。アプリが受信するのは
  // VXSE45 だけで、区分を決めるのは `severity`（→ utils/eew.ts の `eewKindLabel`）。
  // 予報級を「緊急地震速報（〜）」の器に入れると「緊急地震速報（地震動予報）」と二重になるため、
  // 器ごと分ける。
  const headerLabel = isSpecial ? rt.eewKind.special
    : isWarning ? rt.eewKind.warning
    : rt.eewKind.forecast
  const headerColor = isSpecial ? '#fca5a5' : isWarning ? '#f87171' : '#fcd34d'
  // カード全体の枠（cardBorder）はヘッダーの枠（headerBorder）と同じ値に揃える。
  // 予報／警報／特別警報の区分を表す色で、区分が上がるほど暗くする（震度6弱・6強の
  // 色と並べても見劣りしない重さにする）。以前は cardBorder だけ headerColor（文字色）を
  // 流用しており、特別警報だけ最も薄いピンクになって重大度と逆転していた。
  const headerBorder = isSpecial ? '#7f1d1d' : isWarning ? '#b91c1c' : '#d97706'
  const cardBorder = headerBorder
  // 読み上げ中の外側の縁（下記 boxShadow）に使う、区分ごとの明るいバリアント（値は
  // 区分ごとに個別に決めており、cardBorder からの飛び幅は揃っていない）。
  // 白ではなく同系色にする —— 白フチは cardBorder の濃さによらず常に強いコントラストを
  // 持つため、実際には鳴っていないカードでも目立って見えやすい。区分色に寄せることで、
  // 隣接カードとの識別性は保ちつつその誤解を減らす。
  const speakingRingColor = isSpecial ? '#fca5a5' : isWarning ? '#f87171' : '#fbbf24'

  const magColor = getMagnitudeColor(hypocenter.magnitude)
  const depthColor = getDepthColor(hypocenter.depth)

  // 予想が変わったこと（電文の `Appendix`）と震源要素の精度（`Accuracy`）。
  // どちらも DMDATA の XML 経路でだけ入る（強震モニタ由来の報では常に空）。
  // 前者は**その報にしか入らない**ので、表示の寿命はフックが持つ（理由はその宣言箇所）。
  const forecastChangeText = useHeldForecastChange(eew, rt)
  const epicenterRankText = eewEpicenterRankLabel(eew.accuracy?.epicenterRank, rt)
  // 深さの精度は震央と同じ表を引く（解説資料 Ⅱ.21 1-4-2-2）。**震央と同じ値のことが多い**ので、
  // 同じなら 1 行にまとめる —— 同じ文字列を 2 行並べても情報は増えない。
  //
  // **まとめるかどうかは生のランク値で比べる。** 表示文字列で比べると、深さのランクが 0（不明）や
  // 対応表に無い値のとき文字列が空になり、「同じ」と判定されてしまう。すると震央の精度が
  // 「震源」（震央＋深さ）としてまとめて出て、**深さの精度が不明であることが消える**。
  const depthRankText = eewEpicenterRankLabel(eew.accuracy?.depthRank, rt)
  const depthRankDiffers = eew.accuracy?.depthRank !== eew.accuracy?.epicenterRank
  const magnitudeRankText = eewMagnitudeRankLabel(eew.accuracy?.magnitudeRank, rt)
  const magnitudePointsText = eewMagnitudePointsLabel(eew.accuracy?.magnitudePoints, rt)
  // 震央位置の精度のもう一つの値（`rank2`）。`rank` と違うときだけ 1 行足す（→ `eewEpicenterRank2Label`）。
  const epicenterRank2Text = eewEpicenterRank2Label(eew.accuracy, rt)
  const hypocenterSettled = isEewHypocenterSettled(eew)
  // 精度情報の行（見出しを出すかもこの行の有無で決める）。`rank2` の 1〜4 はどれも IPF 法の点数の語なので、上の行と並べて「IPF 法の側の値」と
  // 読めるようにする（2026-10-30 ユーザー選択「震央（IPF法） (Recommended)」）。
  // **「最終報」とは書かない**（`settled` の行）。資料は同じ注で「PLUM 法により予測震度が今後変化する
  // 可能性はある」と断っている —— 震源が決まっても予想震度は動きうる。
  const accuracyRows: { key: string; label?: string; value: string }[] = [
    ...(epicenterRankText ? [{ key: 'epicenter', label: depthRankDiffers ? rt.accuracyRow.epicenter : rt.accuracyRow.hypocenter, value: epicenterRankText }] : []),
    ...(epicenterRank2Text ? [{ key: 'epicenterIpf', label: rt.accuracyRow.epicenterIpf, value: epicenterRank2Text }] : []),
    ...(depthRankText && depthRankDiffers ? [{ key: 'depth', label: rt.accuracyRow.depth, value: depthRankText }] : []),
    ...(magnitudeRankText || magnitudePointsText
      ? [{ key: 'magnitude', label: rt.accuracyRow.magnitude, value: [magnitudeRankText, magnitudePointsText].filter(Boolean).join(rt.accuracyJoin) }]
      : []),
    ...(hypocenterSettled ? [{ key: 'settled', value: rt.hypocenterSettled }] : []),
  ]
  const hasAccuracyText = accuracyRows.length > 0

  // 主要動の到達について何か言える地域。**同じ要素に 3 通りの意味が入る**ので、並べる前に
  // 見分ける（電文解説資料 Ⅱ.21 2-1-5-3-6・2-1-5-3-7、気象庁コード表 12）。
  //
  // | 区域の状態 | 電文 | この欄の出し方 |
  // |---|---|---|
  // | まだ到達していない | `ArrivalTime`（到達予測時刻） | 残り秒数（「42秒」。0 以下は「まもなく」） |
  // | 既に到達したと推測 | `Condition`（→ `EEWRegion.arrived`）。時刻は出ない | 「到達済み」 |
  // | PLUM 法で予測 | `ArrivalTime`（**震度を初めて予測した時刻**＝過去） | 「時刻不明」 |
  //
  // PLUM 法の区域を「時刻不明」と出すことは 2026-10-21 ユーザー承認「今のまま記録する (Recommended)」。
  //
  // **到達済みの地域を落とさない。** 時刻の有無だけで絞ると一覧から黙って消え、「到達した」のか
  // 「予想から外れた」のかが利用者に判らない。
  //
  // **PLUM 法の時刻を「到達予想」として出さない。** 走時を計算しない手法なので、値は到達の予測
  // ではなく予測を行った時刻。並べると、既に過ぎた時刻をこれから来るものとして読ませる。
  // **到達済みかどうかは `isEewAreaArrived` で判定する。** 到達済みは電文の `Condition` と
  // 種別コードの下 1 桁の 2 通りで伝わるので、`arrived` だけを見ず両方を見る（→ `utils/eew.ts`）。
  //
  // **このファイルには `arrived` が 2 つある。** ここで扱う区域の `arrived` は電文が伝える
  // 「既に主要動到達と推測」。下の S 波カウントダウンの行が持つ `SWaveArrivalRow.arrived` は別物で、
  // 利用者が登録した地点への走時計算から出す到達済みフラグ（`nearbyStations.ts`）。
  // 並びは時間の順 ―― 到達済み → 未到達（到達の早い順）→ 到達時刻が判らないもの。
  //
  // **PLUM 法を末尾へ置く。** 以前は到達済みの次に置いていたが、この区域が持つ時刻は到達の
  // 予測ではない（→ `isEewPlumKindCode`）ので時間の軸に乗らない。乗らないものを途中へ挟むと、
  // 前後の行だけが時間順という読めない並びになる。実電文では 1 報あたり中央値 0 件・最大 15 件。
  const ARRIVAL_KIND_ORDER = { arrived: 0, forecast: 1, plum: 2 } as const
  const areasWithArrival = areas
    .filter(a => a.arrivalTime || isEewAreaArrived(a))
    .sort((a, b) => {
      const d = ARRIVAL_KIND_ORDER[eewAreaArrivalKind(a)] - ARRIVAL_KIND_ORDER[eewAreaArrivalKind(b)]
      if (d !== 0) return d
      // 同じ種類どうし。時刻を持たない組み合わせでは電文の順のまま並べる。
      if (!a.arrivalTime || !b.arrivalTime) return 0
      return a.arrivalTime.localeCompare(b.arrivalTime)
    })
  // 見出しの右肩に出す内訳。**PLUM 法の区域は「未到達」に数える** —— 気象庁は到達したと推測した
  // 区域に `Condition` を出すので、それが無い区域は到達済みとして扱えない（→ `isEewAreaArrived`）。
  // 行の右端には別途「時刻不明」と出るので、内訳と行のあいだで食い違いは起きない。
  const arrivedCount = areasWithArrival.filter(a => eewAreaArrivalKind(a) === 'arrived').length
  // 残り秒数を 1 秒ごとに数え直す。欄を出していないカードと、画面に出ていない間はタイマーを持たない。
  const nowMs = useSecondTick(areasWithArrival.length > 0 && visible)
  // 日時として読めなかった到達予測時刻。**報ごとに 1 行へまとめて記録する** ——
  // 区域は数十個あり、しかも毎秒描き直すので、1 件ずつ出すと他の記録が埋もれる。
  // 鍵に値そのものを使うのは、同じ内容で描き直しただけのときに二重で記録しないため。
  const brokenArrivals = areasWithArrival
    .filter(a => eewAreaArrivalKind(a) === 'forecast' && a.arrivalTime && !Number.isFinite(new Date(a.arrivalTime).getTime()))
    .map(a => `${a.name}="${a.arrivalTime}"`)
  const brokenArrivalsKey = brokenArrivals.join('|')
  useEffect(() => {
    if (!brokenArrivalsKey) return
    const sample = brokenArrivals.slice(0, 3).join(' / ')
    log.warn(`[eew] 区域の到達予測時刻を日時として読めません（${brokenArrivals.length} 件・残り秒数の代わりに「不明」と出します）: ${sample}`)
    // `brokenArrivals` は毎レンダー作り直される配列なので依存に入れない（鍵の文字列で足りる）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brokenArrivalsKey])

  /**
   * カードを視野へ寄せる。寄せるのは 2 つの場面だけ（寄せ方は地震カードと共有の `useFollowScroll`）。
   *
   * - **読み上げが語り始めたとき**（語り終えて、また語り始めたときも）
   * - **取消が届いたとき** —— 読み上げが無効な端末では語らないので、こちらが無いと寄らない。
   *   読み上げが有効でも、取消の読み上げは通知音のぶん遅れて始まるので、届いた時点で寄せる。
   *   **寄せるのは取消がいちばん新しいカードだけ**（`followCancel`。親が決める）—— 複数のカードが
   *   同じ回に取消になると、カードの数だけ寄せが走り、最後に呼ばれたもの（いちばん古いカード）が勝つ
   *
   * **`visible` を見る** —— 別のタブを見ている・パネルを畳んでいる間に寄せても意味が無く、
   * 戻ってきたときに勝手に位置が動いていることになる。見えない間は合図を出さず、タブへ移った
   * 時点で出す（取消の表示も声も、そのときにはまだ残っている）。
   */
  const cardRef = useRef<HTMLDivElement>(null)
  // **合図は「寄せる出来事が起きた回数」1 本で持つ。** 回数は増えるだけで、減ったり元へ戻ったりしない。
  // 状態（語っているか・取消があるか・いちばん新しい取消か）から合図を組むと、その状態が落ちたときに合図が
  // 変わって寄せ直す —— 取消の読み上げを終えた瞬間や、別のカードに新しい取消が来て `followCancel` が
  // 偽へ落ちた瞬間に、読み進めていた位置をカードの頭へ引き戻す（2 巡のレビューでどちらも出た）。
  //
  // 回数を増やすのは次の 2 つだけ。
  // - 「語っていて、かつ見えている」に入ったとき（見えない間に語り終えた発話では寄せない）
  // - 新しい取消の時刻が届き、そのときこのカードが取消のいちばん新しいカードだったとき。**取消の時刻は
  //   いちばん新しいかどうかに関わらず覚える** —— 覚えないと、より新しい取消のカードが片付いて
  //   繰り上がったときに、古い取消を「届いた」と取り違えて寄せる
  //
  // 取消が見えない間に届いたときは回数だけ増え、見えた時点で寄せる（合図は見えない間 null）。
  // レンダー中に前の値と比べて更新する、React が勧める形（effect で数えると 1 回ぶん遅れる）。
  const speakingVisible = speaking && visible
  const cancelMs = eew.cancelledAt?.getTime() ?? null
  const [follow, setFollow] = useState({
    count: speakingVisible || (followCancel && cancelMs !== null) ? 1 : 0,
    prevSpeakingVisible: speakingVisible,
    seenCancelMs: cancelMs,
  })
  const newCancel = cancelMs !== null && (follow.seenCancelMs === null || cancelMs > follow.seenCancelMs)
  if (speakingVisible !== follow.prevSpeakingVisible || newCancel) {
    const bump = (speakingVisible && !follow.prevSpeakingVisible) || (newCancel && followCancel)
    setFollow({
      count: follow.count + (bump ? 1 : 0),
      prevSpeakingVisible: speakingVisible,
      seenCancelMs: newCancel ? cancelMs : follow.seenCancelMs,
    })
  }
  const followSignature = !visible || follow.count === 0 ? null : String(follow.count)
  useFollowScroll(cardRef, followSignature, () => cardRef.current)

  // 取消の文字を、カードのうち枠に見えている範囲の真ん中へ置く（→ `useCancelOverlayPlacement`）。
  const cancelOverlay = useCancelOverlayPlacement(cardRef, eew.cancelledAt !== undefined)
  // 見ている間に取消が届いたときだけ、覆いを 250ms で薄くから濃く出す（地震タブの取消の覆いと同じ動き。
  // 2026-11-03 選択「取消の覆いをふわっと」・2026-11-04 共通部の物差し「動きは揃える」）。最初から取消済みで描いたカードは動かさない
  const sawUncancelledRef = useRef(eew.cancelledAt === undefined)
  useLayoutEffect(() => {
    const overlay = cancelOverlay.overlayRef.current
    if (eew.cancelledAt === undefined || !overlay || !sawUncancelledRef.current) return
    sawUncancelledRef.current = false
    fadeIn(overlay, CANCEL_FADE_MS)
  }, [eew.cancelledAt, cancelOverlay.overlayRef])

  // 到達一覧の震度の札を、その一覧でいちばん広い札の幅にそろえる（「4〜5弱」「6強程度以上」だけ広いと区域名の頭が揃わない。
  // 2026-11-04 ユーザー発言「範囲があるもののせいで揃ってないのが気になります」）。字の幅は字体と UI 倍率で変わるので描いてから測る。
  // 測る前に前回の幅を外す —— 外さないと、広い札が消えた続報でも前の幅から縮まない。
  // 幅は札の字の大きさを単位（em）にして置く。札の字は rem なので、UI 倍率を変えても札の幅が字と一緒に伸び縮みする。
  // 字体が後から読み込まれると字幅が変わるので、読み込みが済んだらもう一度測る
  const arrivalListRef = useRef<HTMLDivElement>(null)
  const arrivalBadgeSignature = areasWithArrival
    .map(a => getEewAreaIntensityLabel(a.scaleFrom, a.scaleTo, a.scaleToOrAbove === true, fw))
    .join('|')
  useLayoutEffect(() => {
    const list = arrivalListRef.current
    if (!list) return
    let alive = true
    const measure = () => {
      if (!alive) return
      list.style.removeProperty('--rt-badge-w')
      let widestEm = 0
      for (const badge of list.querySelectorAll<HTMLElement>('[data-arrival-badge]')) {
        const fontPx = parseFloat(getComputedStyle(badge).fontSize)
        if (fontPx > 0) widestEm = Math.max(widestEm, badge.getBoundingClientRect().width / fontPx)
      }
      if (widestEm > 0) list.style.setProperty('--rt-badge-w', `${(Math.ceil(widestEm * 100) / 100).toFixed(2)}em`)
    }
    measure()
    document.fonts?.ready.then(measure)
    return () => { alive = false }
  }, [arrivalBadgeSignature])

  return (
    <div
      ref={cardRef}
      // 狭い組（スマホ）だけ枠と大きい字を一段詰める係数 --rt-k（地震タブの寸法 --qk-* に掛ける）
      className="bg-card rounded-md overflow-hidden relative"
      style={{
        border: `2px solid ${cardBorder}`,
        padding: '0 var(--qk-pad) 12px',
        fontSize: 'var(--qk-f)',
        // 下に貼りついた主要動のカウントダウンの高さを名乗る。寄せる側（`useFollowScroll`）はその上を見える範囲の下端にする
        scrollMarginBottom: 'var(--rt-sticky-bottom, 0px)',
        // 語っているあいだは区分の色のリングを太く・不透明にし、外側へ同系色の明るいトーン
        // （speakingRingColor）を添える。
        //
        // **区分の色（`border`）が持つ意味（予報／警報／特別警報の軽重）は触らない** ——
        // 強調のために塗り替えると区分が読めなくなる。**外側の縁を足すのは太さだけでは足りないため**
        // ＝同時に発表される 2 件は同じ区分になりやすく（同じ震源域で連続して起きるので）、
        // 区分の色だけを太らせても隣のカードと見分けにくい。**白ではなく同系色にする**のは、
        // 白フチは cardBorder の濃さによらず常に強いコントラストを持ち、実際には鳴っていない
        // カードでも白っぽく目立って見えやすいため。区分色に寄せることで、隣接カードとの
        // 識別性は保ちつつその誤解を減らす。
        boxShadow: speaking
          ? `0 0 0 3px ${cardBorder}, 0 0 0 7px ${speakingRingColor}80`
          : `0 0 0 1px ${cardBorder}40`,
      }}
      onClick={onDeactivateLpgm}
    >
      {eew.cancelledAt && (
        // 幕はカード全体を覆い、文字の塊はふだんその縦の真ん中にある。見えている範囲の真ん中へ
        // ずらすのは `useCancelOverlayPlacement`。
        <div
          ref={cancelOverlay.overlayRef}
          className="absolute inset-0 flex flex-col items-center justify-center bg-black/70 z-10 rounded-md px-4"
        >
          <div
            ref={cancelOverlay.blockRef}
            className="flex flex-col items-center min-h-0"
            style={{
              // 塊が枠より高いと上下が切れる。理由の文（下）を縮めて、枠から上下の余白を引いた高さに収める。
              maxHeight: `min(100%, calc(var(--cancel-view-h, 100%) - ${CANCEL_BLOCK_VIEW_MARGIN_PX * 2}px))`,
            }}
          >
            <span className="font-black text-white shrink-0" style={{ fontSize: '3rem', lineHeight: 1.1 }}>{rt.cancelTitle}</span>
            <span className="text-sm font-bold text-white/90 mt-1 shrink-0">{rt.cancelText}</span>
            {/* 気象庁が書いた取消しの概要（電文の `Body/Text`）。アプリが組み立てた文言ではないので
                そのまま出す。地震情報のカードと同じ扱い（quake-spec.md §8）。 */}
            {eew.cancelText && (
              // 塊の高さに上限があるので、**本文が長いとここが縮む**。読み上げは長文を画面へ委ねる
              // 設計なので、そこで切れると理由がどこにも残らない。この要素の中でスクロールできるようにする。
              <span
                className="mt-2 text-center text-white/80 overflow-y-auto min-h-0"
                style={{ fontSize: '0.75rem', lineHeight: 1.5, whiteSpace: 'pre-line' }}
              >
                {eew.cancelText}
              </span>
            )}
          </div>
        </div>
      )}
      {/* 見出しの段。地震タブの開いたカードの見出しの段と同じ作り（左寄せ・情報名を区分の色で・札・報番号）。 */}
      <div
        className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 border-b py-1.5 @min-[520px]:py-2"
        style={{ fontSize: 'var(--qk-fs)', borderColor: `${headerBorder}80` }}
      >
        <b className="font-bold" style={{ fontSize: 'var(--qk-f)', color: headerColor }}>{headerLabel}</b>
        {/* 運用種別（DMDATA は電文の `Control/Status`、強震モニタは `isTraining` から
            `admitTrainingEew` が付ける）。**本物と見分けられるようにする** —— 設定「試験報を受信（検証用）」を
            有効にすると、検証用にこれらもカード・音・地図へ流しているので、印が無いと画面では区別がつかない。 */}
        {eew.operationStatus && (
          <span
            className="rounded-[3px] px-1.5 font-bold"
            style={{ backgroundColor: '#1f2937', color: '#fcd34d', border: '1px solid #d97706' }}
          >
            {rt.operation[eew.operationStatus] ?? eew.operationStatus}
          </span>
        )}
        {serial != null && <SerialBadge serial={serial} suffix={eew.isFinal ? rt.finalSuffix : ''} />}
      </div>

      <div className="flex flex-col gap-1.5 pt-2">
        {/* 震度の枠と震源の値。地震タブの開いたカードと同じ骨組み（左に枠・右に震源と値）。 */}
        <div className="grid" style={{ gridTemplateColumns: 'var(--rt-tile-w) 1fr', gap: 'var(--qk-fact-gap)' }}>
          {(() => {
            // 枠の中身。震度 1 以上・最大予想震度 0・予想震度なしの 3 通り。
            const tileScale = scaleZero ? -1 : maxScale > 0 ? maxScale : null
            const reasonLabel = tileScale === null ? noForecastReasonLabel(eew, noForecastWaited, rt) : null
            const colors = tileScale !== null
              ? (scaleZero ? { backgroundColor: getIntensityBgColor(-1), border: `2px solid ${SHINDO0_COLOR}`, color: '#ffffff' } : quakeTileColors(tileScale))
              : { backgroundColor: 'rgba(42,42,42,0.8)', border: '2px solid #4b5563', color: '#e5e7eb' }
            const labelColor = tileScale === null ? '#94a3b8'
              : scaleZero ? SHINDO0_COLOR
              : liftForContrast(getIntensityColor(tileScale), getIntensityBgColor(tileScale))
            const lpgmShown = canPresentLpgmClass(maxScale, lpgmClass)
            const lpgmZero = lpgmClass === 0 && statesEewLpgmClassZero(eew, maxScale, lpgmClass, true)
            const lpgmPaintable = lpgmShown || (lpgmZero && eewAreas(eew).some((a) => a.lgIntBelowClass1))
            const bandClass = lpgmShown ? lpgmClass : lpgmZero ? 0 : null
            const f = fade(flash.maxScale)
            const approxParts = approxAboveParts(fw)
            // 枠の上の見出し。枠の幅に 1 行で収まるよう、字の大きさを字数で決める（2026-11-04 ユーザー発言「予想と最大震度が分かれてるのがなんか気持ち悪い」）
            const tileLabel = tileScale === null ? (reasonLabel ?? '') : rt.maxForecastIntensity
            return (
              <div className="relative box-border flex flex-col self-stretch overflow-hidden rounded-md" style={{ ...colors, width: 'var(--rt-tile-w)' }}>
                <div className="flex flex-1 flex-col items-center justify-center gap-0.5 px-0.5 py-1 text-center leading-none">
                  {tileLabel && (
                    <span className="text-balance font-semibold leading-tight [word-break:keep-all]" style={{ fontSize: `max(calc(var(--qk-fs) * 0.8), min(calc(var(--qk-fs) * var(--rt-tw)), calc((var(--rt-tile-w) - 8px) / ${tileLabel.length})))`, color: labelColor }}>
                      {tileLabel}
                    </span>
                  )}
                  {tileScale !== null && !scaleZero && maxScaleOrAbove && approxParts.before && <span className="text-[0.8rem] font-bold">{approxParts.before}</span>}
                  {tileScale === null ? (
                    <span className="font-extrabold leading-tight" style={{ fontSize: 'calc(var(--qk-big-f) * 0.3 * var(--rt-tw))' }}>{rt.noForecast[0]}<br />{rt.noForecast[1]}</span>
                  ) : (
                    // 枠の札は短い形（5+・5-）。地震タブの枠と同じ（2026-11-11 ユーザー選択「短い形にそろえる (Recommended)」）
                    <span key={f.key} className={`rounded font-black${f.className}`} style={{ fontSize: 'calc(var(--qk-big-f) * 0.75 * var(--rt-tw))', ...f.style }}>
                      {scaleZero ? '0' : <TileScaleLabel label={intensityShortLabel(maxScale, fw)} prefix="" />}
                    </span>
                  )}
                  {/* 上限が定まらない報（「震度4程度以上」等）は語を落とさず、本体より小さく添える。
                      語が札の前に来る言語（英語「About 4 or higher」）は、前の語を札の上に添える（→ `approxAboveParts`） */}
                  {tileScale !== null && !scaleZero && maxScaleOrAbove && approxParts.after && <span className="text-[0.8rem] font-bold">{approxParts.after}</span>}
                </div>
                {/* 押すと区域ごとの予想階級を地図に塗る。**塗れる区域が 1 つも無い報では押せない形（div）のまま出す** ——
                    区域は電文全体の予想が震度4 以上の報にしか載らないので、最大予想震度 0 の報は塗る区域を持たない。 */}
                {bandClass !== null && (() => {
                  const BandTag = lpgmPaintable ? 'button' : 'div'
                  // 札の短い形（「長周期3」）に、上限が定まらない予想だけ「程度以上」の語を足す（`lpgmClassLabelWithApproxAbove` と同じ条件）
                  const bandShort = lpgmShortLabel(bandClass, fw)
                  const bandText = bandClass === lpgmClass && lpgmClassOver && isValidLpgmClass(bandClass) ? fw.approxAbove(bandShort) : bandShort
                  return (
                  <BandTag
                    {...(lpgmPaintable ? { type: 'button' as const, onClick: (e: React.MouseEvent) => { e.stopPropagation(); onToggleLpgm?.(eew.issue?.eventId ?? eew.id) } } : {})}
                    className={`flex items-center justify-center font-bold text-white${lpgmPaintable ? ' transition-opacity hover:opacity-80 motion-reduce:transition-none' : ''}`}
                    style={{
                      height: 'calc(var(--qk-band-h) * var(--rt-tw))',
                      // 「長周期3程度以上」も語を落とさず枠の幅に 1 行で収める（見出しと同じく字数で縮める）
                      fontSize: `min(calc(var(--qk-band-f) * var(--rt-tw)), calc((var(--rt-tile-w) - 8px) / ${bandText.length}))`,
                      whiteSpace: 'nowrap',
                      backgroundColor: getLpgmClassColor(bandClass),
                      borderTop: '1px solid rgba(0,0,0,.35)',
                      outline: activeLpgmEventId === (eew.issue?.eventId ?? eew.id) ? '2px solid #ffffff' : undefined,
                      outlineOffset: '-3px',
                    }}
                  >
                    {bandText}
                  </BandTag>
                  )
                })()}
              </div>
            )
          })()}
          <div className="min-w-0">
            {/* 震源名。仮定震源要素のときの地名は「最初に揺れを捉えた観測点の所在地」であって
                震源の推定位置ではないため、断定して見えないよう注記を添える（M・深さを伏せるのと同じ理由）。 */}
            <div className="flex flex-wrap items-baseline gap-x-1.5">
              <span
                key={fade(flash.hypocenterName).key}
                className={`rounded font-extrabold leading-tight text-white${fade(flash.hypocenterName).className}`}
                style={{ fontSize: 'calc(var(--qk-name) * var(--rt-k))', ...fade(flash.hypocenterName).style }}
              >
                {hypocenter.name ? place('epi', hypocenter.name) : rt.unknownHypocenter}
              </span>
              {/* 「（震源未確定）」と内陸か海域か（電文の `LandOrSea`）。震源が決まっていない報にも、電文が載せていれば
                  「（震源未確定）」の後ろへ同じ形で添える（2026-10-29 ユーザー承認「添える」、書き方は同日
                  「続けて「（震源未確定）（海域）」 (Recommended)」、「非常に強い揺れを検知」の報も同日
                  「添える（仮定震源と同じ） (Recommended)」）。 */}
              {((isAssumed && hypocenter.name) || eew.landOrSea) && (
                <span className="whitespace-nowrap text-secondary">
                  {isAssumed && hypocenter.name && rt.provisional}
                  {/* 表に無い語が来たら電文の語のまま出す（パーサーが語を足しても画面から消さない）。括弧は言語の形にし、
                      表の語（英語「(inland)」）と同じく前の空白は付けない */}
                  {eew.landOrSea && (rt.landOrSea[eew.landOrSea] ?? fw.paren(eew.landOrSea).trimStart())}
                </span>
              )}
            </div>
            {/* 値の段。地震発生時刻（`Earthquake/OriginTime`）を M・深さと同じ大きさで先に置く —— このアプリが緊急地震速報の
                「地震の時刻」として扱う値（→ `docs/spec/eew-spec.md` §3「地震の時刻は発生時刻を出す」）。見出しは気象庁の名前のまま
                （2026-10-22 ユーザー承認「2 行とも名前を付ける」）。日時として読めなければ欄ごと出さない。 */}
            <div className="mt-1 flex flex-wrap gap-x-5 gap-y-1">
              {originTimeText && (
                <div>
                  <span className="block leading-tight text-secondary" style={{ fontSize: 'var(--qk-fs)' }}>{fw.originTime}</span>
                  <b className="font-bold tabular-nums leading-tight" style={{ fontSize: 'calc(var(--qk-val) * var(--rt-k))' }}>{originTimeText}</b>
                </div>
              )}
              {/* 地震発現時刻（`Earthquake/ArrivalTime`）は発生時刻の真下に小さく、弱い字で 1 行。見出しに意味の吹き出しを添える
                  （2026-10-22 ユーザー承認「ホバーで説明を出す」。文面は辞書の `realtime.arrivalTimeHint`。発生時刻の行には添えない） */}
              {arrivalTimeText && (
                // 吹き出しの見出し（DescriptionTip）は白・text-sm で描かれるので、この行の弱い字と大きさを継がせる。
                // 折り返さない指定は見出しと時刻にだけ掛ける（行に掛けると、同じ行に描かれる吹き出しの本文まで折り返さなくなる）
                <div className="-mt-1 basis-full leading-snug text-secondary [&>button]:whitespace-nowrap [&>button]:leading-[inherit] [&>button]:text-[length:inherit] [&>button]:text-secondary" style={{ fontSize: 'var(--qk-fs)' }}>
                  <DescriptionTip label={fw.arrivalTime} description={rt.arrivalTimeHint} />
                  {' '}<span className="whitespace-nowrap tabular-nums">{arrivalTimeText}</span>
                </div>
              )}
              {/* マグニチュード・深さ：仮定震源要素のときは固定の仮定値のため出さない。
                  震央地名が空でも、座標が判っていれば出す（地名が付かないだけで震源は決まっている） */}
              {!isAssumed && (hypocenter.name || hasKnownEpicenter(hypocenter.latitude, hypocenter.longitude)) && (
                <>
                  {(originTimeText || arrivalTimeText) && <i className="h-0 basis-full" />}
                  <div>
                    {/* 開いた地震カードと同じ形 —— 見出しは種別の名前、値は記号つき（→ `magnitudeHeading`）。 */}
                    <span className="block leading-tight text-secondary" style={{ fontSize: 'var(--qk-fs)' }}>{magnitudeHeadingText(hypocenter.magnitudeType, fw)}</span>
                    <b
                      key={fade(flash.magnitude).key}
                      className={`rounded font-bold tabular-nums leading-tight${fade(flash.magnitude).className}`}
                      style={{ fontSize: 'calc(var(--qk-val) * var(--rt-k))', ...fade(flash.magnitude).style }}
                    >
                      <i className="mr-1.5 inline-block h-[0.9em] w-1 rounded-[2px] align-[-0.05em]" style={{ backgroundColor: magColor }} />
                      {/* 数値が無く説明（「M8を超える巨大地震」）を出すときは字だけ縮める（開いた地震カードと同じ分岐） */}
                      <span style={hypocenter.magnitudeCondition && !hasMagnitude(hypocenter.magnitude) ? { fontSize: '0.7em' } : undefined}>
                        {magnitudeWithConditionText(hypocenter.magnitude, hypocenter.magnitudeCondition, hypocenter.magnitudeType, fw)}
                      </span>
                    </b>
                  </div>
                  <div>
                    <span className="block leading-tight text-secondary" style={{ fontSize: 'var(--qk-fs)' }}>{rt.depth}</span>
                    <b
                      key={fade(flash.depth).key}
                      className={`rounded font-bold leading-tight${fade(flash.depth).className}`}
                      style={{ fontSize: 'calc(var(--qk-val) * var(--rt-k))', ...fade(flash.depth).style }}
                    >
                      <i className="mr-1.5 inline-block h-[0.9em] w-1 rounded-[2px] align-[-0.05em]" style={{ backgroundColor: depthColor }} />
                      {/* **`depthText` を通す。** 素で埋めると、深さが判らない報（`-1`）で「-1km」と出る。 */}
                      {depthText(hypocenter.depth, hypocenter.depthAtLeast === true, fw)}
                    </b>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>

        {/* 「非常に強い揺れを検知」の報の本文（電文の `Body/Text`。どこで強い揺れを検知したか）。
            気象庁が書いた文なので見出しを付けずにそのまま出す（2026-10-15 ユーザー承認）。
            **取り消されたら出さない**（2026-10-15 ユーザー承認）。 */}
        {eew.strongShakingText && !eew.cancelledAt && (
          <div className="text-secondary leading-snug" style={{ whiteSpace: 'pre-line' }}>
            {eew.strongShakingText}
          </div>
        )}

        {/* 気象庁の固定付加文（避難行動の呼びかけ）と、新たに警報の対象になった地方。対象地方と行動指示を同じ枠に入れ、
            対象を先に・一段大きく置く（理由と実測は → `docs/spec/eew-spec.md` §3「固定付加文」）。
            **どちらか片方しか無くても枠は出す**。実電文では警報級の報にしか入らない。読み上げには載せない。
            **取消かどうかは `cancelledAt` で見る**（`cancelled` は画面が持つ EEW には伝わらない）。 */}
        {(eew.warningComment || (eew.warningRegions?.length ?? 0) > 0) && !eew.cancelledAt && (
          <div
            className="w-full rounded-sm px-2.5 py-1 text-white"
            style={{ backgroundColor: `${headerBorder}26`, borderLeft: `3px solid ${headerBorder}`, lineHeight: 1.5 }}
          >
            {(eew.warningRegions?.length ?? 0) > 0 && (
              <div className="font-bold" style={{ fontSize: 'calc(var(--qk-val) * var(--rt-k))' }}>
                {/* **並びは読み上げと同じ標準順へ揃える**（`sortEewWarningRegions`）。新たに加わった地方だけを、
                    他の欄と同じ減衰で一瞬光らせる（`flash.addedWarningRegions`）。 */}
                {sortEewWarningRegions(eew.warningRegions!).map((name, i) => {
                  const added = eew.addedWarningRegions?.includes(name) === true
                  const f = added ? fade(flash.addedWarningRegions) : undefined
                  return (
                    <Fragment key={name}>
                      {i > 0 && rt.nameSeparator}
                      {f
                        ? <span key={f.key} className={`rounded${f.className}`} style={f.style}>{name}</span>
                        : name}
                    </Fragment>
                  )
                })}
              </div>
            )}
            {eew.warningComment && (
              <div className="font-bold" style={{ whiteSpace: 'pre-line' }}>
                {eew.warningComment}
              </div>
            )}
          </div>
        )}

        {/* 予想が変わったこと（電文の `Appendix`）。**気象庁が「変わった」と書いてきた事実だけを出す**。
            **出し続ける長さは報の状態と切り離してある**（→ `useHeldForecastChange`）。 */}
        {forecastChangeText && (
          <div className="w-full rounded-sm border border-border bg-panel px-3 py-1 text-secondary">
            {forecastChangeText}
          </div>
        )}

        {/* 対象地域（警報域と予報域を区別して表示）。

            **電文が載せた府県予報区を全部出す。** 以前は先頭 6 件で切って残りを「...」へ落として
            いたが、対象が広がる報ほど溢れる —— 能登本震（VXSE45・全 46 報）の最終報は警報 21・
            予報 14 の府県予報区を載せており、6 件で切ると警報側は 7 割、予報側は 6 割が
            「...」の中だった。**いちばん対象が広いときにいちばん見えない**という、すぐ下の
            「主要動の到達（予測）」で直したのと同じ形。長い並びは名前の span の中でテキストとして
            折り返り、行の高さが伸びて収まる（下の `flex-wrap` はラベルと名前の 2 つが 1 行に
            入らないときの縦積み用で、折り返しの主体ではない）。 */}
        {prefAreas.length > 0 && (() => {
          // 種別は府県予報区より細かい一次細分区域ごとに付くため、1 つの県に警報の区域と
          // 予報の区域が混ざる（能登本震では石川・新潟・長野などが該当）。**両方へ出さず
          // 警報の側だけに残す** —— 並べると、警報が出ている県が予報の列にも現れて一段軽く見える
          // （2026-10-21 ユーザー承認「今のまま記録する (Recommended)」）。
          const warningPrefSet = new Set(prefAreas.filter(a => isEewWarningKindCode(a.kindCode)).map(a => a.pref))
          const warningPrefs = [...warningPrefSet]
          const forecastPrefs = [...new Set(prefAreas.filter(a => !isEewWarningKindCode(a.kindCode)).map(a => a.pref))]
            .filter(pref => !warningPrefSet.has(pref))
          const hasKindCode = prefAreas.some(a => a.kindCode !== '')
          if (!hasKindCode) {
            // 区域が種別コードを持たない報。同じ県の細分区域が複数並ぶので重複を畳む。
            return (
              <div className="text-[length:var(--qk-fs)] text-secondary leading-relaxed">
                {rt.targets} {[...new Set(prefAreas.map(a => a.pref))].map(p => eewPrefDisplayName(p, place)).join(rt.prefSeparator)}
              </div>
            )
          }
          return (
            <div className="flex flex-col gap-0.5 text-[length:var(--qk-fs)]">
              {warningPrefs.length > 0 && (
                <div className="leading-relaxed">
                  <span className="text-red-300 font-bold mr-1">{rt.warningPrefs}</span>
                  <span className="text-secondary">{warningPrefs.map(p => eewPrefDisplayName(p, place)).join(rt.prefSeparator)}</span>
                </div>
              )}
              {forecastPrefs.length > 0 && (
                <div className="leading-relaxed">
                  <span className="text-yellow-300 mr-1">{rt.forecastPrefs}</span>
                  <span className="text-secondary">{forecastPrefs.map(p => eewPrefDisplayName(p, place)).join(rt.prefSeparator)}</span>
                </div>
              )}
            </div>
          )
        })()}

        {/* 主要動の到達。**電文が載せた区域を全部出す。**
            以前は先頭 6 件だけを出して残りを「他 N 地域」の数字へ落としていたが、実電文を
            走査すると（2025-01-02〜2026-09-11・VXSE45 9,871 通）、区域を持つ報 1,461 通のうち
            27.7% が 6 件を超え、最大 56 件。**最大予想震度が 6 弱以上の報では 97% が溢れていた**。
            しかも並びが種別順（到達済みが先頭）だったため、**未到達の区域を持つ報の 24.9% で
            それが 1 件も見えていなかった**（6 弱以上に限れば 65%）。件数で切るのをやめ、
            並びを時間順に直した。

            **見出しに「予測」を残す。** 3 通りとも気象庁の予測・推測で、確定した事実ではない。
            中立な見出しにすると、秒数の行だけが断り書きを持たないまま確定値の顔をする
            （他の 2 通りは「推測」「不明」と語の中に断りがある）。
            意味の違いは `DescriptionTip` でホバーへ逃がす —— 同じカードの「精度情報」と同じ流儀。 */}
        {areasWithArrival.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <div className="flex items-baseline justify-between gap-2 text-[length:var(--qk-fs)] text-secondary">
              <DescriptionTip label={rt.arrivalHeading} description={rt.arrivalHint} />
              {/* 内訳。**「未到達」は気象庁コード表 12 の語幹**（→ docs/spec/eew-spec.md §4）。
                  後ろに語を足さないのは、コード表の写しが手元で「未到達と予測／予想／推測」に
                  割れていて一次資料で確定できていないため。 */}
              <span className="shrink-0 tabular-nums">
                {rt.arrivalCounts(arrivedCount, areasWithArrival.length - arrivedCount)}
              </span>
            </div>
            {/* 列で折り返す。**行を縦に揃えたまま高さを縮める唯一の手** —— 1 列のままだと
                56 件で 1,000px を超え、パネルの可視高（上下分割で実測 434px）に到底入らない。
                読み順は段組みの既定どおり「左列を上から下、次に右列」。時間順に読むならこれが素直。 */}
            {/* 狭い組（パネル 520px 未満）は 2 列に固定し、行数を半分にする。長い区域名は「…」で切れることがある
                （2026-11-04 ユーザー選択「2 列、送らない (Recommended)」）。ただしパネルが 360px 未満なら 1 列に戻す ——
                幅 320px の 2 列では 27 区域のうち 22 件の名前が 2〜3 文字まで切れた（同日ユーザー選択「とても狭いときだけ 1 列 (Recommended)」）。
                広い組は入るだけの列（上限あり） */}
            <div
              ref={arrivalListRef}
              className="[columns:2] @max-[360px]:[columns:1] @min-[520px]:[columns:var(--rt-arrival-cols)]"
              style={{
                '--rt-arrival-cols': `${ARRIVAL_COLUMN_MIN_WIDTH} ${ARRIVAL_COLUMN_MAX_COUNT}`,
                columnGap: '0.75rem',
              } as React.CSSProperties}
            >
              {areasWithArrival.map((a, i) => {
                const kind = eewAreaArrivalKind(a)
                // 残り秒数。**到達予測時刻を持つ区域だけ**が対象で、PLUM 法の時刻は使わない
                // （値は到達の予測ではなく、その震度を初めて予測した時刻 ＝ 過去）。
                // 読めない時刻は `null` が返り、下で「不明」と出す（→ `eewArrivalEtaSec`）。
                const etaSec = kind === 'forecast' && a.arrivalTime
                  ? eewArrivalEtaSec(a.arrivalTime, nowMs)
                  : null
                // PLUM 法の区域の時刻（その区域を初めて予測した時刻）。読めなければ添えない。
                const plumStart = kind === 'plum' && a.arrivalTime ? formatTime(a.arrivalTime) : null
                const plumStartText = plumStart ? rt.plumStart(plumStart) : null
                // **震度スケール外の値でも区域を落とさない。** `eewMaxScaleInfo` は最大値を
                // 求める関数なので `isValidIntensityScale` で弾くが、この欄は「電文が載せた区域を
                // 全部出す」のが役目で、弾くと区域そのものが画面から消える（到達の情報まで失う）。
                // 両関数がフォールバック（色 `#666666`・語「不明」）を持つので、
                // 壊れた値はバッジが「不明」になる形で画面に出る。
                const scaleColor = getIntensityColor(a.scaleTo)
                return (
                  // **行を分断させない。** 段組みは既定で要素を列の境目で割るので、
                  // 震度バッジと区域名が別の列へ離れる。
                  <div key={i} className="flex items-center gap-1.5 text-[length:var(--qk-fs)]" style={{ breakInside: 'avoid' }}>
                    {/* 震度の札。地震タブの震度の枠と同じ組み立て（震度の色の縁・濃い地・白い字）で、地だけ震度の色を 35% 混ぜて
                        明るくする —— 小さい札では縁だけだと震度の色が読めない（2026-11-04 ユーザー選択「2 列、送らない (Recommended)」。札の形は同じ問いで示した D 案）。
                        色は上限で塗り、下限と上限が違う区域は「3〜4」と幅で出す。上限が定まらない予想は「程度以上」の語を補う
                        （→ `getEewAreaIntensityLabel`）。幅は一覧でいちばん広い札にそろえる（→ `arrivalListRef`） */}
                    <span
                      data-arrival-badge=""
                      className="box-border shrink-0 rounded-[3px] text-center font-extrabold leading-[14px] whitespace-nowrap text-white"
                      style={{
                        minWidth: `var(--rt-badge-w, ${ARRIVAL_BADGE_MIN_WIDTH})`,
                        padding: '0 0.125rem',
                        fontSize: '0.625rem',
                        border: `2px solid ${scaleColor}`,
                        background: `color-mix(in srgb, ${scaleColor} 35%, #141414)`,
                      }}
                    >
                      {getEewAreaIntensityLabel(a.scaleFrom, a.scaleTo, a.scaleToOrAbove === true, fw)}
                    </span>
                    {kind === 'plum' && plumStartText ? (
                      // PLUM 法の区域の時刻は到達の予測ではなく「その区域を初めて予測した時刻」なので、
                      // 右端の「時刻不明」は残したまま、区域名の下へ小さく添える
                      // （2026-10-30 ユーザー選択「区域名の下に小さく出す (Recommended)」）。
                      <span className="flex-1 min-w-0 flex flex-col">
                        <span className="truncate text-white" title={place('area', a.name)}>{place('area', a.name)}</span>
                        {/* 切らずに折り返す。2 列では「HH:MM:SS に予測開始」が列幅（実測 約 110px）に収まらず、
                            truncate だと肝心の「予測開始」が「…」に隠れる。 */}
                        <span className="text-secondary font-mono tabular-nums wrap-break-word" style={{ fontSize: '0.625rem' }}>
                          {plumStartText}
                        </span>
                      </span>
                    ) : (
                      // 2 列で「…」に切れた区域名は、ホバー・長押しで全文を読めるようにする
                      <span className={`flex-1 truncate ${kind === 'arrived' ? 'text-secondary' : 'text-white'}`} title={place('area', a.name)}>
                        {place('area', a.name)}
                      </span>
                    )}
                    {kind === 'arrived' ? (
                      // 気象庁の語は「既に主要動到達と推測」。**断定しない** —— 到達したかどうかは
                      // 気象庁の推測であって、観測した事実ではない。
                      <span className="text-secondary shrink-0">{rt.arrived}</span>
                    ) : kind === 'plum' ? (
                      // PLUM 法は周辺の観測点で実際に観測された揺れから震度を出す手法で、走時を
                      // 計算しない。**電文の時刻は到達の予測ではない**ので右端には出さない
                      // （初めて予測した時刻として区域名の下へ添える。上の `plumStartText`）。
                      // **語は状態そのものを書く。** ここへ手法の名前を置くと、他の 2 通りが
                      // 時間軸上の位置を伝えているのにここだけ伝えないことになる。
                      // 手法（PLUM 法）の説明は見出しのホバーへ逃がしてある。
                      //
                      // **4 文字に収める。** 右端の語は「到達済み」「まもなく」「NN秒」と 4 文字以内で、
                      // ここだけ「到達時刻は不明」（7 文字）にすると 2 列では区域名の幅を食って名前が
                      // 切れる（実測: パネル幅 359px の左右分割で「秋田県沿岸北部」が「秋田県…」になった）。
                      // 狭い組は 2 列に固定しているので、右端の語を短く保つことが区域名の幅を残す唯一の手。
                      // 何の時刻かは見出し（「主要動の到達（予測）」）が与えている。
                      <span className="text-secondary shrink-0">{rt.timeUnknown}</span>
                    ) : (
                      // **残り秒数で出す。** 以前は電文の時刻をそのまま（16:53:47）出していたが、
                      // 揺れが来るまで何秒かを読み手に引き算させることになる。同じカードの
                      // S 波カウントダウンが「あと N 秒」で出しているので、尺度もそちらへ揃う。
                      //
                      // **0 以下は「まもなく」。** 予測時刻を過ぎても気象庁が `Condition` を
                      // 出すまでは到達済みにならないので、負の秒数が数秒続く。
                      //
                      // **時刻を読めなかった区域を「まもなく」に混ぜない**（`etaSec` が `null`）。
                      // 差し迫っていることと、値が壊れていることは別の事実。
                      <span
                        className="font-mono shrink-0 tabular-nums"
                        style={{ color: etaSec !== null && etaSec <= ARRIVAL_SOON_SEC ? '#fca5a5' : '#ffffff' }}
                      >
                        {etaSec === null ? rt.etaUnknown : etaSec > 0 ? rt.etaSec(etaSec) : rt.soon}
                      </span>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {/* 震源要素の精度（電文の `Accuracy`）。**数字ではなく資料の語で出す** —— 「ランク4」と
            書いても伝わらない。言い換えもしない（気象庁が「IPF法（5点以上）」と書いているものを
            「精度が高い」と要約すると、こちらが評価を足したことになる）。
            取消電文は `Earthquake` を持たないので自然に出ない。 */}
        {hasAccuracyText && (
          <div className="flex flex-col gap-0.5 text-[length:var(--qk-fs)] text-secondary">
            {/* **語は資料のまま出すが、説明は添える。** 「言い換えない」と「説明しない」は別。
                IPF 法・P 相・EPOS は電文解説資料を読んだ人にしか通じないので、設定の窓と同じ
                `DescriptionTip` で事実の解説をホバーに逃がす（評価は足さない）。 */}
            {/* **見出しも資料の語をそのまま使う。** 電文解説資料 Ⅱ.21 1-4-2 はこの要素群を
                「精度情報」と呼んでいる（下位も「震央位置の精度値」「深さの精度値」
                「マグニチュードの精度値」）。単独では何の精度か読み取りにくいので、
                説明はホバーで補う。 */}
            {/* 資料の語をそのまま出すと決めた以上、その語に含まれる専門用語も説明する側で引き受ける（最後の行の
                〔観測網外〕〔観測網内〕は「EPOS（海域〔観測網外〕）」の形でしか出ないが、語だけでは何と対比しているのか分からない） */}
            <DescriptionTip label={rt.accuracyHeading} description={rt.accuracyHint} />
            {accuracyRows.map((r, i) => (
              <div key={r.key} className="flex items-start gap-2">
                {r.label && <span className="shrink-0">{r.label}</span>}
                {/* 最後の行だけ、電文の情報名と官署を右端に添える（下の `eew.infoName`・`officesNode`）。
                    収まらなければその行の下へ落ちる。値の折り返しは今までどおりこの枠の中で起きる。 */}
                {/* 値を左へ押し（`mr-auto`）、残りは右へ寄せる（`justify-end`）。下の行へ落ちたものも右端に付く。 */}
                <div className="flex min-w-0 flex-1 flex-wrap justify-end gap-x-2 gap-y-1.5">
                  <span className="mr-auto text-white wrap-break-word">{r.value}</span>
                  {i === accuracyRows.length - 1 && eew.infoName && (
                    <span className="whitespace-nowrap">{eew.infoName}</span>
                  )}
                  {i === accuracyRows.length - 1 && officesNode}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 電文が名乗る情報名（`Head/Title`）。見出しは区分から組み立てた語なので、電文の名乗りは
            カードの右下へ小さく添える（2026-10-30 ユーザー選択「右下に小さく出す (Recommended)」）。
            精度情報があるときは、その最後の行の右端に並べる（上。収まらなければその下へ落ちる。
            2026-11-15 ユーザー選択「右端に寄せる (Recommended)」）。ここで出すのは精度情報の行が無いときだけ。
            官署はどちらの場合も情報名に続ける。 */}
        {(eew.infoName || officesNode) && !hasAccuracyText && (
          <div className="flex flex-wrap justify-end gap-x-2 gap-y-1.5 text-right text-secondary" style={{ fontSize: 'var(--qk-fs)' }}>
            {eew.infoName && <span className="whitespace-nowrap">{eew.infoName}</span>}
            {officesNode}
          </div>
        )}
      </div>
    </div>
  )
}

/**
 * 主要動の到達カウントダウン。
 *
 * **どの範囲に対する値かを必ず出す。** 既定では気象庁が区域ごとに出した到達予測時刻を伝えて
 * おり（→ `useHomeAreaArrival`）、区域は都道府県を 3〜4 つに分けた広さがある。範囲を示さないと
 * 区域の値が登録地点そのものの値として読まれる。**自前計算（`source === 'own'`）のときだけ
 * 地点の値**で、そちらは発行済みトークンを持つ端末に限られる。
 */
function SWaveArrivalCard({ arrival }: { arrival: SWaveArrival }) {
  const rt = useMessages().realtime
  const cd = rt.countdown
  // **地震が複数あれば、1 枚の中に地震ごとの行を並べる**（2026-10-18 ユーザー承認「1 枚に行を並べる」）。
  // 区域名と注記は 1 回だけ出す（どの行も同じ区域・同じ出どころの値。混ざった枠だけは下の `mixed` のとおり行ごと）。地震の名前は 2 件以上のときだけ添え、
  // 1 件のときは今までと同じ見た目のまま。枠の色は先頭の行に合わせる（2026-10-18 ユーザー承認
  // 「先頭の行に合わせる」）—— 並びは到達済みが先頭なので、どれか 1 つでも届いていれば到達済みの色になる。
  //
  // **到達予測の出ていない行（`noForecast`）は距離だけを伝える**（2026-10-14 ユーザー承認「距離だけのカードを出す」、
  // 行の中での見せ方は 2026-10-19 ユーザー承認「行として最後に並べる (推奨)」）。1 件だけなら見出しを「震源から N km」に、
  // どの行にも予測が無ければ見出しを「主要動の到達予測なし」にして枠を灰色にし、下の注記は出さない
  // （注記は予測時刻の性質の説明なので、予測を 1 つも出していない枠には当てはまらない）。
  const lead = arrival.rows[0]
  const single = arrival.rows.length === 1
  // 並びは予測の無い行を最後へ置くので、先頭が予測なしなら全行が予測なし
  const noForecastOnly = lead.noForecast
  const borderColor = noForecastOnly ? '#6b7280' : lead.arrived ? '#ef4444' : '#f97316'
  // **自前計算の行と発表値の行が混ざった枠（`'mixed'`）は、範囲を行ごとに出し、注記を 2 つとも出す**
  // （2026-10-22 ユーザー承認「行ごとに範囲を出す (Recommended)」）。1 回だけ出すと、どちらかの行の範囲を偽って伝える
  const mixed = arrival.source === 'mixed'
  const place = usePlaceNames()
  const scopeOf = (source: 'telegram' | 'own') => source === 'telegram' && arrival.areaName ? place('area', arrival.areaName) : cd.homePoint
  const scopeLabel = scopeOf(arrival.source === 'own' ? 'own' : 'telegram')
  // 注記はそれが説明する行があるときだけ出す。気象庁の注記は**到達予測時刻を出した発表値の行**があるときだけ（距離だけの行は
  // 時刻を出していない。2026-10-22 ユーザー承認「時刻のある行があるときだけ (Recommended)」）
  const notes = [
    ...(arrival.rows.some((r) => r.source === 'telegram' && !r.noForecast)
      ? [cd.noteTelegram] : []),
    ...(arrival.rows.some((r) => r.source === 'own') ? [cd.noteOwn] : []),
  ]
  // 見出しは「主要動」だけにし、届いたか・何秒後かは下の値の行が伝える（2026-11-04 ユーザー選択「詰めて上へ (Recommended)」。
  // 高さを 2 行に詰める。置き場所は 2026-11-05 に速報のカードの下・下端に貼りつく形へ変えたので、詰めた高さは
  // 貼りついている間に速報のカードを隠す量を小さくしている）
  const heading = noForecastOnly
    ? (single && lead.distanceKm !== null ? cd.distance(lead.distanceKm.toFixed(0)) : cd.noForecastHeading)
    : cd.heading
  // 余白のみ圧縮する。カウントダウンの数字は緊急度が高く、一目で読めることが要るため縮めない。
  return (
    <div className="bg-card rounded-md px-2 py-1.5 border-2 @min-[520px]:px-3 @min-[520px]:py-2" style={{ borderColor }}>
      {/* 1 行目: 見出し・範囲（登録地点か区域名）・震源からの距離 */}
      <div className="flex items-baseline gap-2 text-[length:var(--qk-fs)]">
        <span className="font-bold shrink-0" style={{ color: borderColor }}>
          {heading}
        </span>
        {!mixed && <span className="min-w-0 truncate text-secondary">{scopeLabel}</span>}
        {single && !lead.noForecast && lead.distanceKm !== null && (
          <span className="text-secondary ml-auto shrink-0">{cd.distance(lead.distanceKm.toFixed(0))}</span>
        )}
      </div>
      {single ? (
        <SWaveArrivalCountdown row={lead} />
      ) : (
        arrival.rows.map((row) => (
          <div key={row.key} className="border-t border-border pt-1 mt-1">
            <div className="flex items-center gap-2">
              <span className="text-[length:var(--qk-fs)] font-bold text-white min-w-0 truncate">
                {row.hypocenterName !== null ? place('epi', row.hypocenterName) : rt.unknownHypocenter}
                {row.provisional && row.hypocenterName !== null && rt.provisional}
              </span>
              {row.distanceKm !== null && (
                <span className="text-[length:var(--qk-fs)] text-secondary ml-auto shrink-0">{cd.distance(row.distanceKm.toFixed(0))}</span>
              )}
            </div>
            {mixed && <p className="text-[length:var(--qk-fs)] text-secondary">{scopeOf(row.source)}</p>}
            <SWaveArrivalCountdown row={row} />
          </div>
        ))
      )}
      {!noForecastOnly && notes.map((note, i) => (
        <p key={note} className={`text-[length:var(--qk-fs)] text-secondary ${i === 0 ? 'mt-1' : ''}${i === 0 && !single ? ' border-t border-border pt-1' : ''}`}>
          {note}
        </p>
      ))}
    </div>
  )
}

/** 1 つの地震の到達の見込み（届いた／残り秒数／推定中／到達予測の出ていない地震）。 */
function SWaveArrivalCountdown({ row }: { row: SWaveArrivalRow }) {
  const cd = useMessages().realtime.countdown
  if (row.noForecast) return <p className="text-[length:var(--qk-f)] text-secondary">{cd.noForecastRow}</p>
  if (row.arrived) return <p className="text-red-400 font-black text-[1.25rem] leading-tight">{cd.arrivedNow}</p>
  if (row.etaSec !== null) {
    return (
      <div className="flex items-baseline gap-2">
        <span className="text-4xl font-black leading-none text-white tabular-nums">{row.etaSec}</span>
        <span className="text-[length:var(--qk-f)] text-secondary">{cd.secondsUntil(row.etaSec)}</span>
      </div>
    )
  }
  return <p className="text-[length:var(--qk-f)] text-secondary">{cd.estimating}</p>
}

// 検知の段別スタイル。confirmed（確かな段）=赤・likely（早い段）=橙。
// 反応が収まっている間の段のチップの背景。主張を持たない灰で、白文字とのコントラストは約 7.6:1。
// 段の色を消しつつラベルは読める濃さを保つ（経緯は KyoshinDetectionSummary 内のコメント）。
const SETTLED_CHIP_BG = '#4b5563'
/**
 * 震度の棒の札（「5弱」と同じ 2 文字幅にそろえた札）で「0未満」の代わりに書く語。使うのはこの札だけで、最大リアルタイム震度の
 * 枠の数字は「0未満」と書く（2026-11-05 ユーザー発言「あれ、＜0の表示は狭いところだけって言ったはずなんだけど」、続く選択
 * 「棒の札だけ (Recommended)」）。語は 2026-11-05 ユーザー選択「「0未満」と「<0」にする (Recommended)」で「≦0」から改めた
 * —— 「≦0」は「0」の行と並ぶと 0 を含むように読める
 */
const BELOW_ZERO_SHORT_LABEL = '<0'

// `border` はチップの背景色として使う。白文字（12px 太字＝WCAG の Large Text 緩和に該当しない）を
// 載せるため 4.5:1 が要る。confirmed の #ef4444 は 3.76:1・likely の #d97706 は 3.19:1 で足りず、
// 一段暗い赤・橙へ落として白文字のまま 4.83:1 / 5.02:1 を確保している（気象庁配色ではないため
// 色自体を変えてよい）。カード背景（#0a0c10 相当）に対しても 4.05:1 / 3.90:1 あり沈まない。
// 段の名前は辞書の `realtime.detection.tier`。
const V2_TIER: Record<EnsembleDetection['confidence'], { color: string; bg: string; border: string }> = {
  confirmed: { color: '#f87171', bg: '#450a0a', border: '#dc2626' },
  likely: { color: '#fcd34d', bg: '#451a03', border: '#b45309' },
}



/**
 * 一次細分区域の境界を、**読み込まれたら受け取る**（自分では取得を始めない）。
 *
 * 地図が起動時に同じデータを読み込むので（`useSubRegions`）、ここで取得を重ねる理由が無い。
 * 取得に失敗したときの扱い（記録・再試行）も地図の側が持つ。未読み込みの間は null で、
 * 検知カードは区域名を出さないだけになる。
 */
function useLoadedSubRegions(): SubRegion[] | null {
  const [data, setData] = useState<SubRegion[] | null>(getSubRegionsCache)
  useEffect(() => onSubRegionsLoaded(setData), [])
  return data
}

/**
 * 最も強く揺れている区域の名前（2026-10-22 ユーザー選択「地域名を出す (Recommended)」）。決め方は揺れ検知の
 * 読み上げと同じ「点の数×強さ」（`dominantRegionName`。2026-10-31 ユーザー選択「揃える (Recommended)」）。
 * 震度0 未満の点も数える。出すかどうかはカードが決める —— 反応が続いている間（`settled` でない間）は
 * 震度0 未満の点だけでも出し、収まったら消す（2026-10-31 ユーザー選択「両方出す (Recommended)」）。
 * 区域データが未読み込み・名前を決める点が 1 つも無いときは null（呼び出し側は名前を出さない）。
 */
function strongestRegionName(
  points: readonly DetectedPoint[],
  subregions: readonly SubRegion[] | null,
  place: PlaceNameLookup,
  keys?: ReadonlySet<string>,
): string | null {
  if (!subregions) return null
  // 区域は一次細分区域なので、画面へ出す名前だけ訳す（読み上げは同じ `dominantRegionName` を日本語のまま使う）
  const name = dominantRegionName(keys ? points.filter(p => keys.has(p.key)) : points, subregions)
  return name === null ? null : place('area', name)
}

/**
 * 検知の根拠（判定の内訳）。既定は畳んでおき、開いたときだけ表を出す。
 *
 * 一般利用者に読ませたいのは 1 行の要約（`ensembleSummary`）までで、表のほうは検知の
 * 挙動を追う人向け。カードの主情報（最大リアルタイム震度・震度分布）を押しのけないよう、既定は閉じる。
 *
 * **地域ごとに 1 ブロック出す。** カード自体は複数の連結成分を「1 つの揺れ」として集約するが、
 * 判定は地域ごとに独立して走っているため、まとめると「どの地域の話か」が消える。
 */
function KyoshinGateToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const { detection: dt } = useMessages().realtime
  return (
    <div className="mt-1">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        // 地震タブの開いたカードの「推移」のボタンと同じく、押せる形を枠で見せる（下線の文字リンクにしない）
        className="rounded-md border border-border bg-panel px-2 py-0.5 text-[length:var(--qk-fs)] text-secondary transition-colors hover:text-white motion-reduce:transition-none"
      >
        {open ? dt.detailClose : dt.detailOpen}
      </button>
    </div>
  )
}

/**
 * 開いた内訳の中身。**カードの幅いっぱいに出す**（開閉のボタンは右の列に残す）。右の列は最大リアルタイム震度の枠の横で
 * 細く、そこへ表を置くと値の列が数文字まで細って縦に長く伸びる（ポルトガル語で仕組みの欄だけ 7 行になった）。
 */
function KyoshinGatePanel({ events, points, subregions, settled }: {
  events: readonly EnsembleDetection[]
  /** 検知カードと同じ点列（地域ごとの区域名を引くのに使う） */
  points: readonly DetectedPoint[]
  subregions: readonly SubRegion[] | null
  /** 反応が収まったか（収まったら区域名を出さない。本文の「最も強く揺れている地域」と揃える） */
  settled: boolean
}) {
  const { realtime: { detection: dt, evidence: ev }, formats: fw } = useMessages()
  const place = usePlaceNames()
  return (
        <div className="flex flex-col gap-2 px-2 pb-2 @min-[520px]:px-3 @min-[520px]:pb-3">
          {/* 番号は**イベント ID の順**で振る。渡された順に番号を振ると、並びが変わったときに
              「地域1」「地域2」のラベルだけが別の地域へ移る。ID は生成順の連番で動かない */}
          {[...events].sort((a, b) => a.id.localeCompare(b.id, 'en', { numeric: true })).map((e, i) => {
            return (
              <div key={e.id} className="rounded-[3px] p-2" style={{ background: 'rgba(255,255,255,0.05)' }}>
                {events.length >= 2 && (() => {
                  // 区域名はその地域のメンバーから引く（2026-10-24 ユーザー選択
                  // 「本文と内訳の両方 (Recommended)」）。引けなければ番号だけ
                  const name = settled ? null : strongestRegionName(points, subregions, place, new Set(e.memberKeys))
                  return (
                    <div className="text-[length:var(--qk-fs)] text-secondary mb-1">
                      {dt.region(i + 1, name, dt.tier[e.confidence])}
                    </div>
                  )
                })()}
                {/* 幅は中身に合わせる（`w-full` にすると見出しと数値が横いっぱいに離れて対応が読めない） */}
                <table className="text-[length:var(--qk-fs)]">
                  <tbody>
                    {ensembleRows(e, ev, fw).map(r => (
                      <tr key={r.label}>
                        <td className="text-secondary py-0.5 pr-2 align-top whitespace-nowrap">{r.label}</td>
                        <td className="py-0.5 text-white align-top">{r.value}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          })}
          {/* カード本文の「N観測点で反応」と数え方が違う。あちらは現在震度0以上の点を数え、
              こちらは束が生きている間に加わった点をすべて数える（減らない）。
              同じ画面に 2 つの点数が並ぶので、違うことは言っておく */}
          <p className="text-[length:var(--qk-fs)] text-secondary">{ev.footnote}</p>
        </div>
  )
}

// 強震モニタ検知の集約カード。
// 大地震では揺れが複数の束に分かれるため、検知器は複数の検知を同時に返す。これを「1 つの揺れ」として 1 枚に集約表示する
// （震源は主情報にしないので、揺れている地域数と全体の震度分布・最大リアルタイム震度を主情報とする。開発者タブのベータで
// 推定した震源は、出ている間だけ 1 行添える）。
// 複数地域にまたがる場合は「広域」を示し、N 件の別地震のように見えるのを防ぐ。
function KyoshinDetectionSummary({ events, hypocenters, points, visible, subregions }: {
  events: readonly EnsembleDetection[]
  /** 推定した震源（地図に出しているもの）。このカードの束のものだけを 1 行ずつ出す */
  hypocenters: readonly HypocenterEstimate[]
  /** 地図の検知点マーカーが描くのと同一の点列（`deriveKyoshinView` が用意する）。 */
  points: DetectedPoint[]
  /** 一次細分区域の境界（最も強く揺れている区域名を引く）。未読み込みなら null */
  subregions: readonly SubRegion[] | null
  /** カードがユーザーの目に入っているか。バー幅スケールの張り直しの可否に使う。 */
  visible: boolean
}) {
  const { realtime: { detection: dt, evidence: ev }, formats: fw } = useMessages()
  const place = usePlaceNames()
  const [detailOpen, setDetailOpen] = useState(false)
  const scalePeakRef = useRef(0)
  // 最上位の段（確かな段 > 早い段）。震度では分けない（2026-10-29 ユーザー選択「段のまま鳴らす」）
  const topTier: EnsembleDetection['confidence'] = events.some(e => e.confidence === 'confirmed') ? 'confirmed' : 'likely'
  const tier = V2_TIER[topTier]
  // 一行の根拠を出す代表の検知。最上位の段のうち最大震度が最大のもの（`deriveKyoshinView` が
  // 主 likely を選ぶのと同じ基準）。複数地域あるときは代表 1 件だけを 1 行に出し、地域ごとの
  // 内訳は折りたたみ（`KyoshinGateDetail`）へ回す
  const intensityOf = (e: EnsembleDetection): number => e.maxIntensity ?? -Infinity
  const primary = events
    .filter(e => e.confidence === topTier)
    .reduce<EnsembleDetection | null>((best, e) => (!best || intensityOf(e) > intensityOf(best) ? e : best), null)
  const summary = primary ? ensembleSummary(primary, ev, fw) : null
  const regionCount = events.length
  const earliestMs = events.reduce((m, e) => Math.min(m, e.originTimeMs), Infinity)
  const time = new Date(earliestMs).toLocaleTimeString('ja-JP', { hour12: false })

  // 点列は地図の検知点マーカーと**同一のもの**を props で受け取る（`deriveKyoshinView` が
  // 描く点（`drawnKeys`）から用意する）。以前はここでも同じ計算を組み立てていたが、同じ入力から
  // 同じ結果になることに頼ると、片方の実装を変えたときに黙って食い違う。
  // 数える対象は地図が描く点と同じ「値のある点」（欠測は数えない）。震度階級の付く点は階級ごとの行へ、
  // 震度0 未満の点は一番下の「0未満」の行へ数える（地図の文字なしの印と同じ点。2026-10-29 ユーザー選択
  // 「棒に「0以下」を足す (Recommended)」。呼び名は 2026-11-05 に「0未満」へ改めた）。地図の検知点マーカー（gl/kyoshinDetectedFeatures.ts の
  // buildFeatures）も同じ判定で描き分けており、ここと基準を分けると表示点数が食い違う。
  // 行は震度の段（`rank`。0=震度0 … 9=震度7）で数える。札の字（言語で変わる）を鍵にしない
  const counts = new Map<number, { label: string; color: string; count: number }>()
  let maxIndex = 0
  let activeCount = 0
  let subZeroCount = 0
  for (const p of points) {
    const grade = kyoshinIndexToJma(p.index)
    if (!grade) {
      if (p.index >= 0) subZeroCount++
      continue
    }
    if (!counts.has(grade.rank)) counts.set(grade.rank, { label: intensityGradeLabel(grade, fw), color: kyoshinIntensityColor(p.index) ?? '#94a3b8', count: 0 })
    counts.get(grade.rank)!.count++
    activeCount++
    if (p.index > maxIndex) maxIndex = p.index
  }
  const maxLabel = kyoshinIndexShortLabelText(maxIndex, fw)
  // 震度の降順に並べ、震度0 未満の行（`subZero`）を一番下に足す
  const groups: { key: string; label: string; color: string; count: number; subZero: boolean }[] = [...counts.entries()]
    .sort(([a], [b]) => b - a)
    .map(([rank, g]) => ({ key: String(rank), ...g, subZero: false }))
  const subZeroLabel = fw.belowZero
  // 棒の札「<0」と枠の「0未満」を、ホバーと画面読み上げで伝える語（本文の「震度0未満の反応」と同じ呼び名）
  const subZeroFullLabel = ev.maxIntensity(subZeroLabel)
  if (subZeroCount > 0) groups.push({ key: 'subZero', label: subZeroLabel, color: KYOSHIN_SUB_ZERO_COLOR, count: subZeroCount, subZero: true })
  const rawMaxCount = groups.reduce((m, g) => Math.max(m, g.count), 1)
  // バー幅のスケール（分母）は、カードが見えている間は**下げない**。瞬間値を分母にすると、
  // 最大だった震度の点数が減っただけで他のバーが伸び、揺れが収まっている最中に「増えた」と
  // 見えてしまう（分母が動いただけで点数は減っている）。上げるのは点数が増えたときだけなので、
  // 見ている間のバーの伸びは必ず実際の点数の増加を意味する。
  //
  // 代わりに、見えていない間は毎回いまの点数へ張り直す。跳ねても誰の目にも入らないうえ、
  // 次に見えた瞬間は必ず「いまの点数」基準になるので、前の揺れのピークを引きずらない。
  // 張り直しの契機は 3 つ（タブ移動・アプリのバックグラウンド・パネル折りたたみ）で、
  // 判定は `visible` に集約して App とカード側のフックで組み立てている。
  //
  // 副作用として、大地震の長い減衰期にこのタブを見続けるとバーは細いまま張り直らない。
  // 点数は各行の右端に数値で出ているので情報は失われず、タブを一度離れて戻れば張り直る。
  // 検知イベントが全て消えればこのカード自体がアンマウントされるため、地震と地震の間で
  // ピークが持ち越されることもない。
  //
  // 更新を描画中に行うのは、分母を**同じ描画で**使うため。effect へ移すと 1 描画分（＝1 秒）
  // 遅れた分母でバーを描くことになる。この書き込みは同じ入力に対して冪等なので StrictMode の
  // 二重描画では結果が変わらない。並行描画（`startTransition` / `Suspense`）を導入すると
  // 「破棄された描画の書き込みだけが残る」形になり得るため、その時はここを見直すこと
  // （現時点でこのプロジェクトはどちらも使っていない）。
  if (!visible || rawMaxCount > scalePeakRef.current) scalePeakRef.current = rawMaxCount
  const maxCount = Math.max(scalePeakRef.current, 1)
  // 反応点数は地図に描いている点（震度0 以上の activeCount と震度0 未満の subZeroCount）の和をそのまま出す。
  // 別の点数へ倒すと、地図とカードの点数が食い違う。揺れが収まったことは点数ではなく文言で伝える。

  // カードの枠・背景は最大震度の気象庁配色に合わせる（地図マーカー・EEW カードと一貫）。
  // 段（検知/可能性）は枠色ではなく左上のチップで示す。枠色に段を混ぜると、確かな段は戻らない
  // ので震度1未満まで減衰した後も赤枠のままになる不整合が起きるため、震度1未満は常に
  // 震度0の色（SHINDO0_COLOR）へフォールバックする（段には依存しない）。
  const maxJma = kyoshinIndexToJma(maxIndex)
  const hasIntensity = maxJma != null && maxJma.rank !== 0
  const frameBorder = hasIntensity ? getIntensityColor(maxJma.scale) : SHINDO0_COLOR
  const frameBg = hasIntensity ? getIntensityBgColor(maxJma.scale) : 'rgba(42,42,42,0.6)'

  // 反応中の観測点が無くなった状態（検知は束ね役が捨てるまで生き残るが、
  // 現在震度0以上の点は 1 つも無い）。ここでヘッダーを通常の強さで出したままにすると、
  // 「検知」の赤チップと本文の「観測点の反応は収まりました」が同じカードに並んで矛盾して見える。
  // ティアのラベルは確信度の判定結果なので変えず、色だけ主張の弱いものへ差し替えて現在の
  // 活動度を示す（枠色を最大震度に追従させているのと同じ考え方）。
  //
  // 弱め方は opacity ではなく**色の置き換え**で行う。CSS の opacity は要素を背景と合成するため、
  // 文字と背景の関係まで一緒に薄まって読みにくくなる。実測（カード背景 rgba(42,42,42,0.6) の上）:
  //   見出し   confirmed #f87171: 5.5:1 → α0.55 で 2.6:1
  //   チップ   confirmed #ef4444 上の白文字: 3.8:1 → α0.55 で 2.7:1
  // 置き換え後は見出し（text-secondary #94a3b8）が約 6.5:1、チップ（SETTLED_CHIP_BG 上の白文字）が
  // 約 7:1 で、いずれも読める濃さを保ったまま赤の主張だけが消える。
  //
  // なお activeCount は毎秒の生インデックスから算出するため、終息期に 0 と非 0 を往復すれば
  // 表示も往復する。猶予（ヒステリシス）は入れていない（2026-10-22 ユーザー選択「今のまま記録する (Recommended)」）。猶予中の本文をどうするかで
  // 「activeCount が 0 なのに 0観測点で反応と出す」「本文とヘッダーで別条件を使い、今回揃えた
  // 『両者が同じ基準を見る』性質を壊す」「中間状態の文言を新設する」のいずれかになり、
  // 前 2 つは不整合、3 つ目は状態が 3 つに増える割に、往復自体が実地震のリプレイ検証
  // （2026-08-18・50 サンプル超）では観測されていないため見合わないと判断した。
  //
  // ただし**確かな段で、加わった点が全員震度0 未満**（欠測を除く）のときは収まったと言わない。組み合わせの検知器は
  // 震度1 に届かない揺れも確かな段にするので、揺れの最中でも震度0以上の点が 1 つも無いことがある。このときは
  // 最大リアルタイム震度を「0未満」、本文を「N観測点で震度0未満の反応」と出し、色も弱めない
  // （2026-10-29 ユーザー選択「「震度0以下」で出す (Recommended)」。呼び名は 2026-11-05 ユーザー選択
  // 「「0未満」と「<0」にする (Recommended)」で「0未満」へ改めた）。検知は最後の報告（と、震度1 以上の点が残っていた最後の秒）から `ENSEMBLE_KEEP_MS` 残るので、
  // 本当に収まった後の余韻もこの形で出る。数えるのは地図に描いている震度0 未満の印と同じ点（早い段の点・直前の値を
  // 保持して描いている点も含む。2026-10-29 ユーザー選択「地図と同じ点を数える (Recommended)」）。
  // 早い段だけのときは本文を「収まりました」のままにし、「0未満」の行だけを出す
  // （2026-10-29 ユーザー選択「「0以下」の行を出す (Recommended)」）
  const belowZeroCount = activeCount === 0 && topTier === 'confirmed' ? subZeroCount : 0
  const belowZero = belowZeroCount > 0
  const settled = activeCount === 0 && !belowZero
  // 枠の数字は「0未満」と書き、「0」を大きく・残りを 0.55 倍にする（→ TileScaleLabel）。数字で始まらない言語の語
  // （英語 Below 0・中国語 低于0 など）はこの組み方が効かず、枠からはみ出す・枠を広げるので、棒の札と同じ「<0」にする
  // （2026-11-11 ユーザー選択「数字で始まらない言語は「<0」 (Recommended)」）
  const subZeroTileLabel = /^\d/.test(subZeroLabel) ? subZeroLabel : BELOW_ZERO_SHORT_LABEL
  const maxLabelShown = maxLabel ?? (belowZero ? subZeroTileLabel : null)
  const strongestName = settled ? null : strongestRegionName(points, subregions, place)
  // 推定した震源の行（開発者タブのベータ。2026-12-25 ユーザー回答「「推定震源、〇〇」でどう？」「深さを添える (Recommended)」）。
  // このカードの束のものだけ、地図に出ている間だけ出す。地名は 3 つの出口で共通の `estimatePlaceName`（震央地名。
  // 2026-12-25 ユーザー回答「震央地名にする (Recommended)」）から引く。表は推定が出たときに初めて取りに行く。
  // 区域の点内判定は推定の並びが変わったときだけ回す（検知の束は毎秒作り直されるので、束での絞り込みは後で行う）
  const epicenterLookup = useEpicenterRegionLookup(hypocenters.length > 0)
  const hypocenterTexts = useMemo(
    () => hypocenters.map((est) => {
      const phrase = hypocenterPhrase(est, epicenterLookup)
      const name = phrase.regionName === null ? null : localizeEstimatePlaceName(phrase.regionName, place)
      return { detectionId: est.detectionId, text: dt.hypocenter(name, phrase.depthKm) }
    }),
    [hypocenters, epicenterLookup, place, dt],
  )
  const hypocenterLines = hypocenterTexts.length === 0
    ? hypocenterTexts
    : hypocenterTexts.filter(h => events.some(e => e.id === h.detectionId))

  return (
    <div className="bg-card rounded-md overflow-hidden" style={{ border: `2px solid ${frameBorder}` }}>
      {/* ヘッダー: 確信度チップ・広域バッジ・時刻。枠色は最大震度、チップ色は確信度で 2 軸を分離。
          反応が収まっている間（settled）はチップ・見出しの色を灰へ置き換えて本文と印象を揃える。 */}
      <div className="flex items-center gap-2 px-3 py-1.5" style={{ borderBottom: `1px solid ${frameBorder}55` }}>
        <span
          className="text-[length:var(--qk-fs)] font-bold px-1.5 py-0.5 rounded-[3px] shrink-0"
          style={{ backgroundColor: settled ? SETTLED_CHIP_BG : tier.border, color: '#fff' }}
        >
          {dt.tier[topTier]}
        </span>
        <span
          className={settled ? 'text-[length:var(--qk-fs)] text-secondary' : 'text-[length:var(--qk-fs)]'}
          style={settled ? undefined : { color: tier.color }}
        >
          {regionCount >= 2 ? dt.headingWide(regionCount) : dt.heading}
        </span>
        <span className="text-[length:var(--qk-fs)] text-secondary ml-auto font-mono">{time}</span>
      </div>
      <div className="flex gap-2 p-2 @min-[520px]:gap-3 @min-[520px]:p-3">
        {/* 最大リアルタイム震度（2026-10-31 ユーザー承認「折り返したりが起きないなら最大リアルタイム震度がいいですね」。1 行に収まり、列は 4.5rem から約 6.4rem へ広がる） */}
        {/* 緊急地震速報のカードと同じ震度の枠（濃い地・震度の色の縁・白い数字）。幅は緊急地震速報の枠を下限にし、見出しが 1 行に入るまで広がる */}
        <div
          className="flex flex-col items-center justify-center gap-0.5 shrink-0 self-stretch rounded-md px-1.5 py-1"
          // 見出しは空白でだけ折る（keep-all）。空白の無い言語（日本語・中国語）は折らずに枠を広げ、空白のある言語だけ
          // 幅に上限を置いて 2 行に折る（ポルトガル語・スペイン語で枠が 184px まで広がり、右の列を押し縮めていた）
          style={{ minWidth: 'var(--rt-tile-w)', maxWidth: dt.maxRealtime.includes(' ') ? 'max(var(--rt-tile-w), 7.5rem)' : undefined, backgroundColor: frameBg, border: `2px solid ${frameBorder}` }}
        >
          <span className="text-balance text-center font-semibold leading-tight text-[length:var(--qk-fs)] [word-break:keep-all]" style={{ color: liftForContrast(frameBorder, frameBg) }}>{dt.maxRealtime}</span>
          <span
            className="font-black leading-none text-white"
            title={maxLabel === null && belowZero ? subZeroFullLabel : undefined}
            aria-label={maxLabel === null && belowZero ? subZeroFullLabel : undefined}
            style={{ fontSize: 'calc(var(--qk-big-f) * 0.75 * var(--rt-tw))' }}
          >
            {/* 地震タブ・緊急地震速報の枠と同じく「弱・強・未満」を 0.55 倍で添える（2026-11-05 ユーザー選択「そろえる (Recommended)」） */}
            {maxLabelShown === null ? '—' : <TileScaleLabel label={maxLabelShown} prefix="" />}
          </span>
        </div>
        <div className="flex flex-col gap-1.5 flex-1 min-w-0">
          {/* 震度分布（全メンバー観測点の集約） */}
          {groups.length > 0 && (
            <div className="flex flex-col gap-1">
              {groups.map(g => (
                <div key={g.key} className="flex items-center gap-2">
                  {/* 幅は 2 文字の札（「5弱」「<0」）が縁の内側に収まる幅に揃える（行ごとに幅が違うと棒の左端がずれる）。
                      震度0 未満の行は「0未満」ではなく「<0」と書く（→ `BELOW_ZERO_SHORT_LABEL`）。
                      札の形は到達一覧の震度の札と同じ（震度の色の縁・震度の色を 35% 混ぜた地・白い字） */}
                  <span
                    className="box-border text-center text-[length:var(--qk-fs)] font-extrabold leading-tight whitespace-nowrap text-white rounded-[3px] shrink-0"
                    title={g.subZero ? subZeroFullLabel : undefined}
                    aria-label={g.subZero ? subZeroFullLabel : undefined}
                    style={{ width: 'calc(2.2em + 4px)', border: `2px solid ${g.color}`, background: `color-mix(in srgb, ${g.color} 35%, #141414)` }}
                  >
                    {g.subZero ? BELOW_ZERO_SHORT_LABEL : g.label}
                  </span>
                  <div className="flex-1 h-2 rounded-[3px] overflow-hidden" style={{ background: 'rgba(255,255,255,0.08)' }}>
                    <div style={{ width: `${(g.count / maxCount) * 100}%`, height: '100%', background: g.color }} />
                  </div>
                  {/* バーの右端を揃えるため固定幅にするが、幅は 3 桁ではなく 4 桁に合わせる。強震モニタの
                      観測点は約 1700 点（Yahoo の SiteList 由来・年により変動）あり、震度0・1 の階級は
                      4 桁に届く。2rem では「1520点」が収まらず、CJK の「点」は直前で改行できてしまうため
                      「1520」と「点」に割れて行の高さが倍になる。`whitespace-nowrap` だけでは箱幅は
                      指定値のままで文字が溢れる（伸びる方向に min-content は効かない）ため、幅も一段
                      広げる。`shrink-0` は縮まないことを明示する保険。 */}
                  <span className="text-[length:var(--qk-fs)] text-white w-10 text-right whitespace-nowrap shrink-0">{dt.pointCount(g.count)}</span>
                </div>
              ))}
            </div>
          )}
          {/* 最も強く揺れている区域の名前（2026-10-31 ユーザー選択「「最も強く揺れている地域：〇〇」 (Recommended)」）。
              震度0 未満の点だけの反応でも出し、反応が収まったら出さない（2026-10-31 ユーザー選択「両方出す (Recommended)」） */}
          {strongestName && (
            <span className="text-[length:var(--qk-fs)] text-secondary">{dt.strongest(strongestName)}</span>
          )}
          {hypocenterLines.map(l => (
            <span key={l.detectionId} className="text-[length:var(--qk-fs)] text-secondary">{l.text}</span>
          ))}
          <span className="text-[length:var(--qk-fs)] text-secondary">
            {activeCount > 0
              ? dt.reacting(activeCount + subZeroCount)
              : belowZero
                ? dt.reactingBelowZero(belowZeroCount, subZeroFullLabel)
                : dt.settled}
            {regionCount >= 2 && dt.regionsSuffix(regionCount)}
          </span>
          {/* 段のチップが「どの段か」を示すのに対し、この行は何がその検知を支えたかを示す。確かな段は確定した瞬間の
              点数と震度、早い段は加わった点の数と支えた部分（文面は `ensembleSummary`）。言えることが無ければ null で行ごと出さない */}
          {summary && <span className="text-[length:var(--qk-fs)] text-secondary">{summary}</span>}
          <KyoshinGateToggle open={detailOpen} onToggle={() => setDetailOpen(v => !v)} />
        </div>
      </div>
      {detailOpen && <KyoshinGatePanel events={events} points={points} subregions={subregions} settled={settled} />}
    </div>
  )
}

// React.memo 化の理由と props 参照安定性の要件は docs/spec/architecture-spec.md 参照。
export const RealtimeTab = memo(function RealtimeTab({ eews, kyoshinV2Detections, kyoshinHypocenters, kyoshinDetectedPoints, swaveArrival, visible, speakingEewKey, eewNoForecastSettledKeys, activeLpgmEventId, onToggleLpgm, onDeactivateLpgm }: Props) {
  // ブラウザのタブ・ウィンドウ側の可視性は App では判らないため、ここで合成する。
  const pageVisible = usePageVisible()
  const subregions = useLoadedSubRegions()
  const rt = useMessages().realtime
  // 取消が届いたときに寄せるのは、取消がいちばん新しいカード 1 枚だけ（→ EEWCard の `followCancel`）。
  let latestCancelKey: string | null = null
  let latestCancelMs = -Infinity
  for (const eew of eews) {
    const ms = eew.cancelledAt?.getTime()
    if (ms !== undefined && ms > latestCancelMs) { latestCancelMs = ms; latestCancelKey = eewEventKey(eew) }
  }
  // 下に貼りつくカウントダウンの高さ。速報のカードが `scroll-margin-bottom` として名乗り、寄せた先がカウントダウンの
  // 裏へ潜らないようにする（→ `useFollowScroll`）。カウントダウンは出たり消えたりするので callback ref で見張り直す
  const [countdownHeight, setCountdownHeight] = useState(0)
  const countdownObserverRef = useRef<ResizeObserver | null>(null)
  const countdownRef = useCallback((el: HTMLDivElement | null) => {
    countdownObserverRef.current?.disconnect()
    countdownObserverRef.current = null
    if (!el) { setCountdownHeight(0); return }
    const measure = () => setCountdownHeight(el.getBoundingClientRect().height)
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(measure)
      observer.observe(el)
      countdownObserverRef.current = observer
    }
    measure()
  }, [])
  return (
    // 文字と寸法は地震タブと同じ 2 組を、パネル自身の幅（520px）で切り替える（→ src/index.css の quake-list）
    <div className="quake-list min-h-full">
    <div className="quake-list-scope flex flex-col min-h-full p-2 gap-2 @min-[520px]:p-3 @min-[520px]:gap-3 [--rt-k:0.82] [--rt-tw:1.25] @min-[520px]:[--rt-k:1] @min-[520px]:[--rt-tw:1.2] [--rt-tile-w:calc(var(--qk-big)*var(--rt-tw))]"
      style={{ '--rt-sticky-bottom': `${countdownHeight}px` } as React.CSSProperties}>
      {/* データカード */}
      {[...eews]
        .sort(compareEewNewestFirst)
        .map(eew => (
          <EEWCard
            key={eew.issue?.eventId ?? eew.id}
            eew={eew}
            visible={visible && pageVisible}
            followCancel={latestCancelKey !== null && eewEventKey(eew) === latestCancelKey}
            speaking={speakingEewKey !== null && speakingEewKey !== undefined && eewEventKey(eew) === speakingEewKey}
            noForecastWaited={eewNoForecastSettledKeys.has(eewEventKey(eew))}
            activeLpgmEventId={activeLpgmEventId}
            onToggleLpgm={onToggleLpgm}
            onDeactivateLpgm={onDeactivateLpgm}
          />
        ))
      }
      {/* 登録地点の区域の秒数は、速報のカードの下に置き、巻いて下へ外れたら枠の下端に貼りつける
          （2026-11-05 ユーザー回答「カウントダウンは下に持ってきて、ほかのタブとは逆に、巻いたら下に貼り付けるようにしたら？
          EEWは上に大事な情報があるので上を隠したくないです」。2026-11-04 の「詰めて上へ」を置き換える）。
          上に置くと、読み上げで速報のカードの頭へ寄せたときにカウントダウンが枠の外へ押し出されていた */}
      {swaveArrival !== null && (
        <div ref={countdownRef} className="sticky bottom-0 z-10 rounded-md shadow-[0_-3px_8px_rgba(0,0,0,.55)]">
          <SWaveArrivalCard arrival={swaveArrival} />
        </div>
      )}

      {/* 強震モニタ検知: 早い段・確かな段を 1 つの揺れとして集約表示する。
          大地震では揺れが複数の束に分かれて検知器が複数の検知を返すため、
          N 件の別地震に見せず「広域・N地域」として 1 枚にまとめる。 */}
      {(() => {
        const events = kyoshinV2Detections
        if (events.length === 0) return null
        return (
          <div className="flex flex-col gap-2">
            <KyoshinDetectionSummary events={events} hypocenters={kyoshinHypocenters} points={kyoshinDetectedPoints} visible={visible && pageVisible} subregions={subregions} />
            <p className="text-[length:var(--qk-fs)] text-secondary">{rt.detection.intensityNote}</p>
          </div>
        )
      })()}

      {/* スペーサー：データが少ないときに情報セクションを下部へ押し出す */}
      <div className="flex-1" />

      {/* 情報セクション（説明・凡例・出典）*/}
      <div className="flex flex-col gap-3">
        <div>
          {/* 固定の説明なので常時は出さず、見出しのホバーで出す（2026-10-13 ユーザー承認）。 */}
          <h2 className="font-bold mb-1">
            <DescriptionTip label={rt.monitorTitle} description={rt.monitorHint} />
          </h2>
        </div>

        {/* 震度スケールの凡例は地図側（`MapLegend`）へ一本化した。同じものを画面に 2 つ置かない。 */}

        {/* 注記 */}
        <div className="bg-card rounded-md p-3 border border-border">
          <p className="text-secondary text-[length:var(--qk-fs)] leading-relaxed">
            {rt.footerNote}
          </p>
        </div>
      </div>
    </div>
    </div>
  )
})
