// 自作地震計の合成波形を、地図の下端へ横長で描く。
//
// **出すのは観測点の合成。** センサーごとの 9 本ではない —— 右上に出している
// 震度が合成の値なので、波形を単独センサーにすると「グラフと震度が別のものを
// 表している」形になる。
//
// **畳むと 1 枚、展開すると段に分ける**（2026-10-13 ユーザー承認）。
//
// - 畳んだとき: 設定（`seismoWaveCollapsedView`）で「合成」か「3 成分を重ねる」。既定は合成
// - 展開したとき: 合成の段＋東西・南北・上下の段
//
// **線が 1 本だけの絵には平均の線を重ねる**（詳細の窓と同じ見せ方）。合成には前後 1 秒で均した線、成分には
// 正側・負側の平均の線。展開した段のほか、畳んだ合成と、向きを 1 つだけ残した「3 成分を重ねる」も
// 1 本なので重ねる（2026-10-13 ユーザー承認）。2 本以上を重ねた絵には足さない（線の数が倍になって読めない）。
//
// **P 波・S 波の到達線は、渡された緊急地震速報から地震ごとに引く**（`arrivalEews`。予報円のある速報すべて ——
// `utils/countdownEew.ts` の `pickArrivalEews`。どの地震の線かは見分けず、どれも「P」「S」。2026-10-18 ユーザー承認
// 「見分けない」。到達予想キーの門は掛けない —— `docs/forecast-computation-audit.md` の 11）。
// 右端は時計の「いま」で、**いまより先の時刻の線は描かない**（`liveLanes.ts` の `liveArrivalMarks`）。
//
// **右端を時計で進め、少しずつずらして描く**（`docs/public-waveform-design.md` §5.4）。組み立て（列・平均の線）は
// 0.3 秒ごとに画面に置かない裏の絵へ行い、画面へは毎フレーム、組み立ててから時計が進んだ分だけずらして写す。
// 届くまとまりごとに 0.3 秒ぶん跳ぶ見え方にしないため。目盛りは写すたびに描き、波形と一緒に流さない。
//
// **このファイルが持つのは描画の輪・静かさの測定・段の構成・見出し。** 段の描き分けは `liveLanes.ts` の `drawLanes`、
// 描画の部品は `paintWave.ts`。
//
// **Canvas で描く**（管理コンソールの波形タブと同じ方針）。最長 180 秒 × 100 Hz の
// 18000 点を DOM で持つ形は取らない。
//
// **読む頻度はここが決める。** `readWave()` は state に載らない代わり、呼ぶたびに
// 見えている幅ぶん（60 秒で 96 KB）を確保する（`useSeismoStation` の `SeismoStations.readWave`）。毎フレーム
// 呼ぶと 60 秒の幅でも毎秒 5.7 MB の割り当てになるので、`requestAnimationFrame` の中で最小間隔を
// 置いて間引く。**`setInterval` ではなく rAF を使うのは、タブが隠れている間は
// 止まってほしいから。**

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { SeismoStationState, SeismoStations } from '../../hooks/useSeismoStation'
import { PUBLIC_WAVE_STALE_MS, type PublicWaves } from '../../hooks/usePublicWaves'
import type { ImportedWaves } from '../../hooks/useImportedWaves'
import type { SeismoWaveCollapsedView } from '../../hooks/useSettings'
import type { EEWAlert } from '../../types/earthquake'
import type { LatLng } from '../../utils/stationCoords'
import { getServerClockOffsetMs, serverNow } from '../../utils/clock'
import { eewEventKey } from '../../utils/eew'
import { log } from '../../utils/logger'
import { computeWaveArrival, type WaveArrival } from '../../utils/seismoWaveArrival'
import type { SeismoWaveWindow } from '../../utils/seismoWaveBuffer'
import { measureWindowQuietLevel, QuietLevelMemory } from '../../utils/seismoQuietScale'
import { formatWaveTally } from './waveLabels'
import { hasWaveChartRows } from './chartRows'
import { useWaveAxes } from '../../hooks/useSeismoWaveAxes'
import { AXIS_BAND_PX, AXIS_COLORS, COMPOSITE_COLOR, paintTicks } from './paintWave'
import {
  drawLanes,
  laneKey,
  liveSpanMs,
  liveTicks,
  presentShiftMs,
  presentSourceX,
  type Lane,
  type LaneTarget,
  type LiveTimeline,
} from './liveLanes'
import { WaveAxisToggles } from './WaveAxisToggles'
import { IMPORTED_WAVE_UNIT, PUBLIC_WAVE_UNIT, SEISMO_WAVE_UNIT, type WaveUnit } from './waveUnit'
import { SharedLaneScales } from './sharedScale'
import { useLocale, useMessages, usePlaceNames } from '../../i18n/I18nProvider'
import { publicStationNameFor } from '../../i18n/publicStationNames'

// 段の名前・見出しの印・ホバーの語は辞書の `waveChart`。
//
// - 波形が届かなくなっているときの語（`stale`）: **「接続断」とは書かない。** 接続は生きていて（震度は届き続けている）、
//   波形だけが来ていない状態 —— そう書くと事実とずれる。**復旧すれば自動で消える**（次の巡回で `waveStale` が下りる）。
//   止まっていた事実は絵の欠測と数え上げに残るので、この語が消えても無かったことにはならない。
// - 公開観測点の SeedLink が続けて断られているとき（接続数の上限とみなす）に見出しへ出す印（`publicRefused`。
//   `docs/public-waveform-design.md` §0。2026-10-15 ユーザー承認）。
// - 合成が止まってセンサー単独を描いている間の、段の名前（`sensorLane`）と見出しの印（`compositeStopped`。2026-10-24 ユーザー選択
//   「その案でよい (Recommended)」）。何を描いているかを書かないと、合成と単独の絵が見分けられない（`useSeismoStation` の `SeismoWaveSource`）。

/**
 * 公開観測点の見出し（番号＋観測点名）。**番号の書き方は地図の印と一緒に決める**（§12。いまは選ばれた「#1 宮城丸森」の形）。
 * 書き方を変えるときはここだけ直す。
 */
export function publicStationHeading(number: number, name: string): string {
  return `#${number} ${name}`
}


/**
 * 静かさを測り直す間隔（データの時刻で ms）。**1 秒。**
 *
 * 描き直しは 0.3 秒ごとだが、測るのは 30 秒ぶんの中央値なので、0.3 秒ごとに測っても値はほとんど
 * 動かない。3 成分 × 3000 サンプルを並べ替えるので、描くたびに測る理由が無い。
 */
const QUIET_MEASURE_INTERVAL_MS = 1000

/**
 * 組み立て（窓を読んで裏の絵を描く）の間隔（ms）。
 *
 * **押し出しの周期に合わせる。** まとまりは 0.3 秒ごとに届く（実機の実測で 12 秒に
 * 40 件）ので、それより細かく組んでも**同じ絵を組み直すだけ** —— 読むたびに 96 KB を
 * 確保するので、3 倍の頻度で回すと毎秒 1 MB 近い割り当てが無駄に増える。
 */
const COMPOSE_INTERVAL_MS = 300

/**
 * 裏の絵の「いま」より先に取る余白（ms）。**組み直す間隔の 2 倍。** 次に組み直すまでの間、画面の右端から
 * 見えてくるのはこの余白で、1 フレーム遅れて組み直しても足りるように倍を取る。
 */
const LEAD_MS = COMPOSE_INTERVAL_MS * 2

/**
 * 画面へ写す間隔（ms）。毎秒 60 回（`docs/public-waveform-design.md` §0「描き直しの頻度」）。写すのは
 * 裏の絵をずらして貼るだけなので、組み立てより桁違いに軽い。
 */
const FRAME_INTERVAL_MS = 1000 / 60

/**
 * フレームの間隔を比べるときの遊び（ms）。rAF の刻みは画面の更新に合わせて少し揺れるので、きっちり
 * {@link FRAME_INTERVAL_MS} で比べると 60 Hz の画面で 1 枚おきに飛ばし、毎秒 30 回に落ちる。
 */
const FRAME_SLACK_MS = 2

/** 組み直しが止まったとみなす長さ（ms）。写す側が余白（{@link LEAD_MS}）を超えてこれだけ待ったら記録する。 */
const COMPOSE_STALLED_MS = 3000

/**
 * 自作地震計の波形の最後のサンプルが「いま」からこれより後ろへずれていたら記録する（ms）。**右端は時計の「いま」なので、
 * ホストの時計が先の余白（{@link LEAD_MS}）より進んでいると最新の分は描かれず、遅れていると右端が空く。**
 * 遅れの側は届くまでの遅れも含むので、余白より広く取る。
 */
const SEISMO_SAMPLE_BEHIND_WARN_MS = 5000

/** 描画の失敗・時計のずれを記録する間隔（ms）。同じ種類は 1 分に 1 回まで。 */
const DRAW_WARN_INTERVAL_MS = 60_000

interface Props {
  /** 自作地震計の観測点。**出さないなら空**（出すかどうかは呼び出し側が決める）。 */
  stations: readonly SeismoStationState[]
  /** 自作地震計の窓を読む（`useSeismoStation` の `readLiveWave`。合成が止まった間は単独のセンサーの窓）。 */
  readWave: SeismoStations['readLiveWave']
  /** 公開観測点の波形。**出さないなら `null`**（`usePublicWaves` の `visible`）。自作地震計の段の下に番号順に積む。 */
  publicWaves: Pick<PublicWaves, 'stations' | 'status' | 'readWave'> | null
  /**
   * 読み込んだ波形（K-NET・KiK-net・海底観測網。`useImportedWaves` の `visible`）。**出さないなら `null`。** 出している間は
   * 公開観測点の段の代わりになる（呼び出し側が `publicWaves` を `null` にする）。自作地震計の段の下に番号順に積む。
   */
  importedWaves: Pick<ImportedWaves, 'stations' | 'readWave'> | null
  /** 畳んでいるときに出すもの（設定）。 */
  collapsedView: SeismoWaveCollapsedView
  /** 展開しているか（設定に残す）。 */
  expanded: boolean
  onToggleExpanded: () => void
  /**
   * P/S の到達線を引く相手の緊急地震速報。**地震ごとに 1 件**で、引かないなら空（発表中のものが無い）。
   * 選び方は `utils/countdownEew.ts` の `pickArrivalEews`（予報円のある速報すべて）。
   * **参照は顔ぶれが変わったときだけ変えること** —— 変わるたびに全観測点の走時を引き直す。
   */
  arrivalEews: readonly EEWAlert[]
  /** 横の幅（秒。設定の時間幅）。抱えている長さ（`WAVE_RETAIN_SEC`）以下。 */
  spanSec: number
  /**
   * 公開観測点の段を押したとき、地図をその観測点へ寄せる（`App.tsx` の `focusMapTarget`。`docs/public-waveform-design.md` §7）。
   * **自作地震計の段は寄せない** —— 自宅の位置を地図に出さないため（同 §7）。
   */
  onFocusStation: (positions: LatLng[]) => void
  /**
   * 先頭の段の高さ（px）が変わったら知らせる。縦積みのレイアウトが、地図が縮むときも波形の 1 段ぶんを
   * 残すのに使う（`utils/waveStackLayout.ts`）。枠の上限（`STACK_MAX_HEIGHT_CLASS`）で頭打ちにした値で、
   * 枠を外したときは `null`。
   */
  onLeadRowHeightChange: (px: number | null) => void
  /**
   * 先頭の段までパネルに覆われて見えないか（縦積みでパネルを広げたとき。`utils/waveStackLayout.ts`）。**隠れている間は絵を組まない**
   * （見えない枠のために全段を描き続けない）。出たらすぐ組み直す。
   */
  paused: boolean
}

/**
 * 1 段ぶんの波形の出どころ。**自作地震計と公開観測点の違いはここに閉じ込める**（単位・見出し・途絶・数え上げ）。
 * 描画の輪・段の構成・P/S 線は共通。
 */
interface LiveWaveSource {
  /** 観測点を見分ける鍵（静かさの記憶・記録の鍵）。種類をまたいで重ならない。 */
  readonly id: string
  readonly title: string
  readonly lat: number | null
  readonly lon: number | null
  /** 届かなくなっているか（線を薄くし、見出しに {@link staleText} を出す）。 */
  readonly stale: boolean
  /**
   * 届いていないときに見出しへ出す文言。自作地震計・公開観測点は「波形 途絶」、読み込んだ波形は記録の前後なので「記録なし」
   * （2026-12-20 ユーザー選択「「記録なし」 (Recommended)」）。
   */
  readonly staleText: string
  /** 見出しに添える数え上げ（自作地震計の欠測など）。無ければ `null`。 */
  readonly tallyText: string | null
  /** 見出しに添える印（公開観測点の接続数の上限・自作地震計の合成が止まった）。無ければ `null`。 */
  readonly notice: string | null
  /** 合成の段の名前（単独を描いている間は「単独」）。 */
  readonly compositeLabel: string
  /** 測れた静かさを端末へ控えるか（単独のセンサーを描いている間は控えない）。 */
  readonly rememberQuiet: boolean
  /**
   * 静かさの控えの鍵。**地震カード・詳細の窓と同じ観測点の識別子**（`id` は種類の接頭辞付きなので使わない）。
   */
  readonly quietKey: string
  readonly unit: WaveUnit
  /**
   * 最後のサンプルが「いま」からこれより後ろへずれていたら記録する（ms）。**届き方で違う** —— 公開観測点は約 21 秒ぶんの
   * まとまりで届くので、定常で 5〜27 秒遅れる（2026-10-15 の実測・`docs/public-waveform-design.md` §3.2）。
   */
  readonly sampleBehindWarnMs: number
  /** 窓を読む。`fromMs` より前は写さない。 */
  readonly read: (fromMs: number) => SeismoWaveWindow | null
  /** 押したら地図をここへ寄せる。**寄せない段は `null`**（自作地震計）。 */
  readonly focus: (() => void) | null
  /**
   * 縦の範囲を揃える帳面（`sharedScale.ts`）。**揃えない段は `null`**（自作地震計。単位が違うので公開観測点と比べられない）。
   */
  readonly sharedScales: SharedLaneScales | null
}

/** 段を積む枠の高さの上限（画面の 3 分の 1。`docs/public-waveform-design.md` §0）。超えた分は枠の中で上下にずらして見る。 */
const STACK_MAX_HEIGHT_CLASS = 'max-h-[33vh]'

export function SeismoWaveChart({ stations, readWave, publicWaves, importedWaves, collapsedView, expanded, onToggleExpanded, arrivalEews, spanSec, onFocusStation, onLeadRowHeightChange, paused }: Props) {
  // **公開観測点の段は縦の範囲を全段で揃え、縦を対数に近い曲線で圧縮する**（2026-10-19 ユーザー選択「線形で始めて測る
  // (Recommended)」、続けて「縦を圧縮する (Recommended)」）。段ごとに伸ばすと、揺れた 1 点だけ線が縮み、どこが揺れているか・
  // どれだけ揺れたかを見比べられない。揃えて線形のままだと、遠い観測点が平らになる（`verticalMap.ts`）。
  const publicScalesRef = useRef<SharedLaneScales | null>(null)
  if (publicScalesRef.current === null) publicScalesRef.current = new SharedLaneScales()
  // 読み込んだ波形の段も全段で揃える。単位（gal）が公開観測点（μm/s）と違うので、帳面は別に持つ
  const importedScalesRef = useRef<SharedLaneScales | null>(null)
  if (importedScalesRef.current === null) importedScalesRef.current = new SharedLaneScales()
  const ww = useMessages().waveChart
  const locale = useLocale()
  const place = usePlaceNames()
  const sources: LiveWaveSource[] = []
  for (const station of stations) {
    sources.push({
      id: `seismo:${station.stationId}`,
      title: station.displayName,
      lat: station.lat,
      lon: station.lon,
      stale: station.waveStale,
      staleText: ww.stale,
      tallyText: formatWaveTally(station.waveTally, ww),
      notice: station.waveSource === 'sensor' ? ww.compositeStopped : null,
      compositeLabel: station.waveSource === 'sensor' ? ww.sensorLane : ww.composite,
      rememberQuiet: station.waveSource === 'station',
      quietKey: station.stationId,
      unit: SEISMO_WAVE_UNIT,
      sampleBehindWarnMs: SEISMO_SAMPLE_BEHIND_WARN_MS,
      read: (fromMs) => readWave(station.stationId, fromMs),
      focus: null,
      sharedScales: null,
    })
  }
  if (publicWaves !== null) {
    const refused = publicWaves.status.kind === 'refused'
    publicWaves.stations.forEach((ps, i) => {
      sources.push({
        id: `public:${ps.code}`,
        title: publicStationHeading(ps.number, publicStationNameFor(locale, ps.nameJa)),
        lat: ps.lat,
        lon: ps.lon,
        stale: ps.stale,
        staleText: ww.stale,
        tallyText: null,
        // **印は公開観測点の先頭の段にだけ出す**（接続は 1 本なので、段ごとに並べても同じことしか言わない）。
        notice: refused && i === 0 ? ww.publicRefused : null,
        compositeLabel: ww.composite,
        rememberQuiet: false,
        quietKey: ps.code,
        unit: PUBLIC_WAVE_UNIT,
        // 途絶とみなす長さまでは遅れて当たり前（届く単位が粗い）。
        sampleBehindWarnMs: PUBLIC_WAVE_STALE_MS,
        read: (fromMs) => publicWaves.readWave(ps.code, fromMs),
        focus: () => onFocusStation([[ps.lat, ps.lon]]),
        sharedScales: publicScalesRef.current,
      })
    })
  }
  if (importedWaves !== null) {
    for (const st of importedWaves.stations) {
      sources.push({
        id: `imported:${st.code}`,
        // 番号・観測点コード・地域名（2026-12-20 ユーザー選択「番号・コード・地域名 (Recommended)」）。地域名は画面の言語に訳す
        title: publicStationHeading(st.number, st.regionJa === null ? st.code : `${st.code} ${place('area', st.regionJa)}`),
        lat: st.lat,
        lon: st.lon,
        stale: st.stale,
        staleText: ww.importedNoRecord,
        tallyText: null,
        notice: null,
        compositeLabel: ww.composite,
        rememberQuiet: false,
        quietKey: st.code,
        unit: IMPORTED_WAVE_UNIT,
        // 記録をまるごと端末に持っているので、再生の時刻まで遅れずに写る（遅れたら自作地震計と同じく記録する）
        sampleBehindWarnMs: SEISMO_SAMPLE_BEHIND_WARN_MS,
        read: (fromMs) => importedWaves.readWave(st.code, fromMs),
        focus: () => onFocusStation([[st.lat, st.lon]]),
        sharedScales: importedScalesRef.current,
      })
    }
  }
  const leadId = sources.length > 0 ? sources[0].id : null
  const stackRef = useRef<HTMLDivElement>(null)
  const onLeadRowHeightChangeRef = useRef(onLeadRowHeightChange)
  onLeadRowHeightChangeRef.current = onLeadRowHeightChange
  // **先頭の段の高さを見張る**（展開・畳む、文字の倍率で変わる）。先頭の観測点が入れ替わったら付け直す。
  // 段は枠の中で縮まない（枠がスクロールする）ので、枠が詰められていても段そのものの高さが読める。
  // **知らせるのは枠の上限で頭打ちにした値** —— 展開して段が上限を超えても、枠はそこまでしか使わない。
  // 上限は画面の高さで決まるので、画面の大きさが変わったときも測り直す。
  // **描く前に知らせ、外すときは `null` へ戻す** —— 古い高さが残ると、次に枠が出た最初の描画を前回の高さで組んでしまう。
  useLayoutEffect(() => {
    const stack = stackRef.current
    const row = stack?.firstElementChild
    if (!stack || !(row instanceof HTMLElement)) return
    const report = () => {
      const rowHeight = row.getBoundingClientRect().height
      const cap = Number.parseFloat(getComputedStyle(stack).maxHeight)
      onLeadRowHeightChangeRef.current(Number.isFinite(cap) ? Math.min(rowHeight, cap) : rowHeight)
    }
    report()
    if (typeof ResizeObserver === 'undefined') {
      log.warn('[seismo-wave] 波形の段の高さを見張れないため、縦積みの画面で波形の 1 段を残す配り方は最初に測った高さのまま動きます')
      return () => onLeadRowHeightChangeRef.current(null)
    }
    const observer = new ResizeObserver(report)
    observer.observe(row)
    window.addEventListener('resize', report)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', report)
      onLeadRowHeightChangeRef.current(null)
    }
  }, [leadId])
  // 段が 0 なら何も描かない。判定は呼び出し側（App の帯の下端の余白）と共有する（→ chartRows.ts）
  if (!hasWaveChartRows(stations, publicWaves, importedWaves)) return null
  return (
    <div ref={stackRef} className={`w-full ${STACK_MAX_HEIGHT_CLASS} overflow-y-auto overscroll-contain`}>
      {sources.map((source, i) => (
        <StationWave
          key={source.id}
          source={source}
          // **向きの切り替えと畳む・展開は先頭の段にだけ置く**（どちらも全段に効く。段ごとに並べると同じボタンが積み上がる）。
          showControls={i === 0}
          collapsedView={collapsedView}
          expanded={expanded}
          onToggleExpanded={onToggleExpanded}
          arrivalEews={arrivalEews}
          spanSec={spanSec}
          paused={paused}
        />
      ))}
    </div>
  )
}

function StationWave({
  source,
  showControls,
  collapsedView,
  expanded,
  onToggleExpanded,
  arrivalEews,
  spanSec,
  paused,
}: Omit<Props, 'stations' | 'readWave' | 'publicWaves' | 'importedWaves' | 'onFocusStation' | 'onLeadRowHeightChange'> & { source: LiveWaveSource; showControls: boolean }) {
  const axes = useWaveAxes()
  const ww = useMessages().waveChart
  const lanes = useMemo<readonly Lane[]>(() => {
    if (!expanded) return [{ kind: collapsedView }]
    const out: Lane[] = [{ kind: 'composite' }]
    for (let a = 0; a < 3; a += 1) if (axes[a] !== false) out.push({ kind: 'axis', axis: a })
    return out
  }, [expanded, collapsedView, axes])

  // **到達は観測点と速報が変わったときだけ解く**（描き直しのたびに走時表を引かない）。地震ごとに 1 つで、
  // 解けなかった地震は `null` のまま持つ（記録に使う）。
  const solved = useMemo(
    () => arrivalEews.map((eew) => ({
      eew,
      arrival: computeWaveArrival({
        originMs: new Date(eew.earthquake.originTime).getTime(),
        hypocenter: eew.earthquake.hypocenter,
        stationLat: source.lat,
        stationLon: source.lon,
      }),
    })),
    [arrivalEews, source.lat, source.lon],
  )
  const arrivals = useMemo<readonly WaveArrival[]>(
    () => solved.flatMap((s) => (s.arrival === null ? [] : [s.arrival])),
    [solved],
  )

  // **線を引けなかった理由を残す**（観測点と地震の組ごとに 1 回）。発表中の速報が無いときは `arrivalEews` が空で
  // ここへ来ない（正常系なので記録しない）。画面からは「線が出ない」としか見えない。鍵は報ではなく地震
  // （`eewEventKey`）—— 報の id で数えると、座標の無い観測点では続報のたびに同じ行が出る。
  const loggedNoArrivalRef = useRef(new Set<string>())
  useEffect(() => {
    // **いまの相手に無い地震の鍵は捨てる**（発表が終わった地震の分を溜め続けない。同じ地震が再生でもう一度来たら、また 1 回記録する）。
    const live = new Set(solved.map(({ eew }) => `${source.id}:${eewEventKey(eew)}`))
    for (const key of [...loggedNoArrivalRef.current]) if (!live.has(key)) loggedNoArrivalRef.current.delete(key)
    for (const { eew, arrival } of solved) {
      if (arrival !== null) continue
      const key = `${source.id}:${eewEventKey(eew)}`
      if (loggedNoArrivalRef.current.has(key)) continue
      loggedNoArrivalRef.current.add(key)
      const reason = source.lat === null || source.lon === null ? '観測点の座標が無い' : '速報の発生時刻・震源・深さから解けない'
      log.debug(`[seismo] 下端の波形に P/S の線を引けない（${source.id}・${eew.id}）: ${reason}`)
    }
  }, [solved, source.id, source.lat, source.lon])

  const canvasRefs = useRef(new Map<string, HTMLCanvasElement>())
  const [scaleTexts, setScaleTexts] = useState<Readonly<Record<string, string | null>>>({})

  // **描画の輪は張り直さない。** 観測点が変わるたびに rAF を組み直すと、
  // 毎秒の再描画でそのつど輪が切れる。最新の値は ref から読む。
  const readRef = useRef(source.read)
  readRef.current = source.read
  const stationIdRef = useRef(source.id)
  stationIdRef.current = source.id
  const rememberQuietRef = useRef(source.rememberQuiet)
  rememberQuietRef.current = source.rememberQuiet
  const quietKeyRef = useRef(source.quietKey)
  quietKeyRef.current = source.quietKey
  // 単位は観測点の種類で決まる（鍵に種類が入っているので、同じ段のまま種類が変わることは無い）。
  const unitRef = useRef(source.unit)
  unitRef.current = source.unit
  // 合成の段の「0〜上端」の書き方。描くのは見張りの中なので、言語が変わっても次の描き直しで効くよう ref で渡す
  const range = useMessages().formats.range
  const rangeRef = useRef(range)
  rangeRef.current = range
  const behindWarnMsRef = useRef(source.sampleBehindWarnMs)
  behindWarnMsRef.current = source.sampleBehindWarnMs
  const lanesRef = useRef(lanes)
  lanesRef.current = lanes
  const expandedRef = useRef(expanded)
  expandedRef.current = expanded
  const spanMsRef = useRef(spanSec * 1000)
  spanMsRef.current = spanSec * 1000
  // **段が変わったらすぐ組み直す**（間隔を待つと、作り直した canvas が最大 0.3 秒空白で見える）。
  const redrawNowRef = useRef(false)
  useEffect(() => {
    redrawNowRef.current = true
  }, [lanes, spanSec])
  const pausedRef = useRef(paused)
  pausedRef.current = paused
  const arrivalsRef = useRef(arrivals)
  arrivalsRef.current = arrivals
  const scaleTextsRef = useRef(scaleTexts)
  // **途絶を描画へも渡す。** 文言だけだと、絵そのものは「いま揺れている」ように
  // 見えたまま —— 線を薄くして、生きていない絵だと分かるようにする。
  const staleRef = useRef(source.stale)
  staleRef.current = source.stale
  const sharedScalesRef = useRef(source.sharedScales)
  sharedScalesRef.current = source.sharedScales
  // **段が消えたら帳面から外す**（残すと、出ていない観測点の古い最大で他の段を縛り続ける）。
  useEffect(() => {
    const scales = source.sharedScales
    const id = source.id
    return () => scales?.remove(id)
  }, [source.sharedScales, source.id])

  useEffect(() => {
    let raf = 0
    let lastFrameAt = -Infinity
    let lastComposeAt = -Infinity
    /** 裏の絵（段ごと）。画面に置かない。 */
    const backs = new Map<string, HTMLCanvasElement>()
    /** いまの裏の絵を組んだときの時間の取り方。まだ組んでいなければ `null`。 */
    let timeline: LiveTimeline | null = null
    // **静かさは観測点ごとに覚える**（`QuietLevelMemory`）。観測点が替わったら覚え直す。
    let quietStationId: string | null = null
    let quiet = new QuietLevelMemory(unitRef.current.quietMinLevel)
    let lastMeasuredMs = -Infinity
    /** 合成で描けず 3 成分へ戻したことを、観測点ごとに 1 回だけ残す。 */
    let loggedFallbackFor: string | null = null
    /** 種類ごとの最後に記録した時刻（`performance.now()`）。**描画の失敗は記録しないと、絵が凍るだけで何も残らない。** */
    const warnedAt = new Map<string, number>()
    const warnThrottled = (kind: string, message: string, error?: unknown): void => {
      const at = performance.now()
      if (at - (warnedAt.get(kind) ?? -Infinity) < DRAW_WARN_INTERVAL_MS) return
      warnedAt.set(kind, at)
      if (error === undefined) log.warn(message)
      else log.error(message, error)
    }
    /** 裏の絵を組み直す（窓を読み、段ごとに描く）。 */
    const compose = (): void => {
      const stationId = stationIdRef.current
      // **見えている幅より前は写さない**（抱える長さは時間幅のいちばん長いもの）。静かさは末尾 30 秒で測るので足りる。
      const win = readRef.current(serverNow() - spanMsRef.current - LEAD_MS)
      if (stationId !== quietStationId) {
        quietStationId = stationId
        quiet = new QuietLevelMemory(unitRef.current.quietMinLevel)
        lastMeasuredMs = -Infinity
      }
      const nowMs = serverNow()
      // **時計の値が壊れていれば組まない**（右端が非有限だと全サンプルが黙って捨てられ、空の絵になる）。
      // 直前の裏の絵をそのまま写し続け、記録だけ残す。
      if (!Number.isFinite(nowMs)) {
        warnThrottled('clock', `[seismo] 下端の波形を組めない: 時計の値が数でない（${nowMs}）`)
        return
      }
      if (win !== null && win.gal[0].length > 0) {
        const endMs = win.firstSampleMs + win.gal[0].length * win.msPerSample
        // **ホストの時計と「いま」のずれを残す。** 右端を時計の「いま」に置くので、先へずれた分は描かれず、
        // 後ろへずれた分は右端が空く。どちらも絵からは「静か」と見分けが付かない。
        const aheadMs = endMs - nowMs
        if (aheadMs > LEAD_MS || aheadMs < -behindWarnMsRef.current) {
          warnThrottled(
            'skew',
            `[seismo] 下端の波形の最後のサンプルが「いま」から ${Math.round(aheadMs)} ms ずれている（${stationId}）: ` +
              (aheadMs > 0 ? '右端より先の分は描かない' : '右端が空く'),
          )
        }
        // 時刻が戻った（再接続で窓が作り直された等）ときも測り直す。
        if (endMs - lastMeasuredMs >= QUIET_MEASURE_INTERVAL_MS || endMs < lastMeasuredMs) {
          lastMeasuredMs = endMs
          quiet.observe(endMs, measureWindowQuietLevel(win))
          // **控えるのは直近 5 分のいちばん静かだった値**（その場の測り値は揺れの最中に大きく出る）。次に測れない間
          // （繋いだ直後の 10 秒・ホストの起動直後）に使う（`WaveUnit.rememberedQuietLevel`）。**単独のセンサーを描いている間は
          // 控えない** —— 合成と静かさの違う線で測った値になる。
          if (rememberQuietRef.current) unitRef.current.rememberQuietLevel(quietKeyRef.current, endMs, quiet.current())
        }
      }
      // **描き終えてから確定する。** 途中で投げたとき、裏の絵が古いまま時間の取り方だけ新しくなると、
      // 写す側が段ごとに違う位置へずらす。
      const nextTimeline: LiveTimeline = { nowMs, spanMs: spanMsRef.current, leadMs: LEAD_MS, clockCalibrated: getServerClockOffsetMs() !== null }
      const targets = new Map<string, LaneTarget>()
      for (const [key, shown] of canvasRefs.current) {
        let back = backs.get(key)
        if (back === undefined) {
          back = document.createElement('canvas')
          backs.set(key, back)
        }
        // 裏の絵は見える幅に、先の余白の分を足した幅。高さは見える段と同じ。
        targets.set(key, {
          canvas: back,
          size: { width: (shown.clientWidth * liveSpanMs(nextTimeline)) / nextTimeline.spanMs, height: shown.clientHeight },
        })
      }
      for (const key of [...backs.keys()]) if (!canvasRefs.current.has(key)) backs.delete(key)
      const shared = sharedScalesRef.current
      const { texts: next, compositeFellBack, ownScale } = drawLanes({
        targets,
        lanes: lanesRef.current,
        expanded: expandedRef.current,
        win,
        stale: staleRef.current,
        // 測れていない間は、最後に測れた値を使う（2026-10-24 ユーザー選択「アプリが最後に測った値 (Recommended)」）。
        quietLevel: quiet.current() ?? unitRef.current.rememberedQuietLevel(quietKeyRef.current),
        arrivals: arrivalsRef.current,
        timeline: nextTimeline,
        unit: unitRef.current,
        range: rangeRef.current,
        sharing: shared === null ? null : { shared: shared.shared() },
      })
      // 揃える前の自分の範囲を書く。**次の組み直しから**他の段（と自分）がこれを読む。
      shared?.publish(stationId, ownScale)
      timeline = nextTimeline
      if (compositeFellBack && loggedFallbackFor !== stationId) {
        loggedFallbackFor = stationId
        log.debug(`[seismo] 下端の波形を合成で描けなかった（${stationId}）: 3 成分を重ねて描く`)
      }
      // **同じ文字列なら state を差し替えない。** 揺れている間は毎回変わりうるが、
      // 丸めた表示が動かない限り再描画する意味が無い。
      if (!sameTexts(next, scaleTextsRef.current)) {
        scaleTextsRef.current = next
        setScaleTexts(next)
      }
    }

    /** 裏の絵を、組んでから時計が進んだ分だけずらして画面の段へ写し、目盛りを描く。 */
    const present = (): void => {
      if (timeline === null) return
      const dpr = window.devicePixelRatio || 1
      const lanesNow = lanesRef.current
      const lastKey = lanesNow.length === 0 ? null : laneKey(lanesNow[lanesNow.length - 1])
      // 組んでからの時計の進み。**余白を超えたら端で止める**（組み直しが遅れても、余白の外の空白を写さない）。
      const nowMs = serverNow()
      const shiftMs = presentShiftMs(timeline, nowMs)
      // **端で止まったまま待ち続けたら記録する。** 目盛りは写すたびに描くので、組み直しが止まっても絵は生きて見える。
      if (nowMs - timeline.nowMs > timeline.leadMs + COMPOSE_STALLED_MS) {
        warnThrottled('stalled', `[seismo] 下端の波形の組み直しが ${Math.round(nowMs - timeline.nowMs)} ms 止まっている`)
      }
      for (const [key, shown] of canvasRefs.current) {
        const back = backs.get(key)
        if (back === undefined) continue
        const ctx = shown.getContext('2d')
        if (ctx === null) {
          warnThrottled('context', `[seismo] 下端の波形を写せない: 画面の段（${key}）の描画面を取れない`)
          continue
        }
        const w = Math.max(1, Math.round(shown.clientWidth * dpr))
        const h = Math.max(1, Math.round(shown.clientHeight * dpr))
        if (shown.width !== w || shown.height !== h) {
          shown.width = w
          shown.height = h
        }
        ctx.clearRect(0, 0, w, h)
        const sx = presentSourceX(shiftMs, timeline.spanMs, shown.clientWidth, dpr)
        ctx.drawImage(back, sx, 0, w, back.height, 0, 0, w, h)
        if (key === lastKey) {
          const axisH = Math.round(AXIS_BAND_PX * dpr)
          paintTicks(ctx, liveTicks(shown.clientWidth, timeline.spanMs), w, Math.max(1, h - axisH), h, dpr)
        }
      }
    }

    const tick = (now: number): void => {
      raf = requestAnimationFrame(tick)
      // 隠れている間は組まない。出たら間隔を待たずに組み直す。
      if (pausedRef.current) {
        redrawNowRef.current = true
        return
      }
      const composeDue = now - lastComposeAt >= COMPOSE_INTERVAL_MS || redrawNowRef.current
      if (!composeDue && now - lastFrameAt < FRAME_INTERVAL_MS - FRAME_SLACK_MS) return
      lastFrameAt = now
      // **組み立てと写しは別々に受け止める。** 組み立てが投げても、写しは直前の裏の絵で続ける
      // （まとめて受けると、写しも止まって絵が凍る）。輪は先頭で張り直してあるので止まらない。
      if (composeDue) {
        lastComposeAt = now
        redrawNowRef.current = false
        try {
          compose()
        } catch (e) {
          warnThrottled('compose', '[seismo] 下端の波形を組めなかった', e)
          // **組めなかった段は揃える材料から外す**（前に書いた大きな範囲が残ると、他の全段の縦を縛り続ける）。
          sharedScalesRef.current?.remove(stationIdRef.current)
        }
      }
      try {
        present()
      } catch (e) {
        warnThrottled('present', '[seismo] 下端の波形を写せなかった', e)
      }
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  const { tallyText, notice, stale, staleText, focus } = source
  const lastLane = lanes[lanes.length - 1]
  const headScale = lanes.length === 1 ? (scaleTexts[laneKey(lanes[0])] ?? null) : null
  // 縦を揃えて圧縮する段（`drawLanes` の `sharing` が `null` でない段）だけ、範囲の字にホバーの一言を添える。
  const compressedNote = source.sharedScales !== null ? ww.compressedNote : undefined

  return (
    <div className="w-full bg-black/70 px-2 py-1">
      <div className="flex items-center gap-2 text-[10px] roomy:text-xs leading-none mb-1">
        {/* 寄せられる段は見出しをボタンにする（キーボードからも押せるように。名前は見出しの文字そのもの）。
            狭い画面の上限は 160px（公開観測点の名前の訳で一番長い韓国語 152px が入る。2026-11-16 ユーザー選択「欄を 160px に広げる」） */}
        {focus !== null ? (
          <button type="button" onClick={focus} className="text-white truncate max-w-40 roomy:max-w-56 hover:underline text-left leading-none">
            {source.title}
          </button>
        ) : (
          <span className="text-white truncate max-w-40 roomy:max-w-56">{source.title}</span>
        )}
        {showControls && <WaveAxisToggles />}
        {/* 右へ寄せる群。**途絶はいちばん右へ寄せず、数え上げと同じ列に並べる。** 起きていることの
            種類が違うだけで、どちらも「この絵をそのまま信じてよいか」の手掛かり。 */}
        <div className="ml-auto flex items-center gap-2 min-w-0">
          {stale && <span className="text-secondary">{staleText}</span>}
          {notice !== null && <span className="text-secondary truncate">{notice}</span>}
          {tallyText !== null && <span className="text-secondary truncate">{tallyText}</span>}
          {/* 畳んでいるときだけ縦の範囲をここへ出す（展開したら段ごとに出す）。 */}
          {/* 縦を圧縮している段（公開観測点）だけ、ホバーで一言添える（文面と承認は `verticalMap.ts`、語は辞書の `waveChart.compressedNote`）。 */}
          {lanes.length === 1 && (
            <span className="font-mono tabular-nums text-secondary" title={compressedNote}>
              {headScale ?? '—'}
            </span>
          )}
          {/* **記号だけ・ホバーの説明も付けない**（2026-10-13 ユーザー判断「押せば分かる」）。
              読み上げソフト向けの名前だけ持たせる（画面には出ない。2026-10-13 ユーザー承認）。 */}
          {showControls && (
            <button
              type="button"
              onClick={onToggleExpanded}
              aria-expanded={expanded}
              aria-label={expanded ? ww.collapse : ww.expand}
              className="text-secondary hover:text-white leading-none"
            >
              {expanded ? '▲' : '▼'}
            </button>
          )}
        </div>
      </div>
      {/* 波形そのものを押しても寄せる（§0「波形を押すと地図がその観測点へ寄る」）。キーボードの入口は見出しのボタン。 */}
      <div className={`flex flex-col gap-0.5${focus !== null ? ' cursor-pointer' : ''}`} onClick={focus ?? undefined}>
        {lanes.map((lane) => {
          const key = laneKey(lane)
          const isLast = lane === lastLane
          return (
            <div key={key} className="relative">
              {lanes.length > 1 && (
                <div className="pointer-events-none absolute left-0 right-0 top-0 flex justify-between text-[9px] roomy:text-[10px] leading-none">
                  <span style={{ color: lane.kind === 'axis' ? AXIS_COLORS[lane.axis] : COMPOSITE_COLOR }}>
                    {lane.kind === 'axis' ? ww.axes[lane.axis] : source.compositeLabel}
                  </span>
                  {/* 見出しの帯は押しても下の波形へ通す作りなので、ホバーを受けるこの字だけ受け取る。 */}
                  <span
                    className={`font-mono tabular-nums text-secondary${compressedNote !== undefined ? ' pointer-events-auto' : ''}`}
                    title={compressedNote}
                  >
                    {scaleTexts[key] ?? '—'}
                  </span>
                </div>
              )}
              <canvas
                ref={(el) => {
                  if (el === null) canvasRefs.current.delete(key)
                  else canvasRefs.current.set(key, el)
                }}
                // 畳んだ絵は目盛りの帯（`AXIS_BAND_PX` = 15px）込みで 55px。展開した段は 1 段あたりその 7 割ほどで、
                // 目盛りの帯は一番下の段だけに取る。
                className={`block w-full ${
                  lanes.length === 1
                    ? 'h-[55px] roomy:h-[71px]'
                    : isLast
                      ? 'h-[43px] roomy:h-[54px]'
                      : 'h-[28px] roomy:h-[39px]'
                }`}
              />
            </div>
          )
        })}
      </div>
    </div>
  )
}

function sameTexts(a: Readonly<Record<string, string | null>>, b: Readonly<Record<string, string | null>>): boolean {
  const ka = Object.keys(a)
  if (ka.length !== Object.keys(b).length) return false
  return ka.every((k) => a[k] === b[k])
}
