// @vitest-environment jsdom
//
// 揺れ検知の「この 1 点を見せたい」要求（onShakeFocus）のテスト。
//
// この要求は**通知音を鳴らすのと同じ判定で**出す必要がある。判定を別に組むと、音は鳴るのに画は
// 動かない（またはその逆の）経路が黙って生まれる。ここで固定するのは 4 つ。
//   1. 正: レベルが上がったら、レベルを担った confirmed イベントの代表点を通知する
//   2. 対照: likely 中は通知しない（控えめな音で知らせるだけに留める）
//   3. 安全弁: 確定検知の開始では通知しない（全体を見せる初回フィットの担当）
//   4. 正: 別地点発報では、その地域自身の座標を通知する
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { useKyoshinAlerts, type KyoshinAlertsDeps } from './useKyoshinAlerts'
import { playAlertSound, playKyoshinUpdateSound } from '../utils/alertSound'
import { DEFAULTS } from './useSettings'
import { showBrowserNotification } from '../utils/notifications'
import type { AlertTitleApi } from './useAlertTitle'
import type { EEWAlert } from '../types/earthquake'
import type { TabId } from '../components/IconNav'
import { testBundle } from '../test-utils/alertBundle'

// 音の実体だけ差し替える。kyoshinLevel（震度→音レベルの境界）は本物を使う——レベルの上がり方が
// 発火の条件そのものなので、ここを模擬すると何も検証しないテストになる。
vi.mock('../utils/alertSound', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/alertSound')>()
  return { ...actual, playAlertSound: vi.fn(), playKyoshinUpdateSound: vi.fn() }
})
vi.mock('../utils/notifications', () => ({ showBrowserNotification: vi.fn(), replaceBrowserNotificationQuietly: vi.fn(), notificationWouldShow: vi.fn(() => true) }))

// useKyoshinAlerts.test.ts と同じ座標（能登＝震源側／福岡＝遠方）。
//
// **重心（lat/lng）とピーク（peak）を意図的に離して置く。** 寄り先はピーク側でなければならない
// ——重心はメンバーの平均で、広域に広がったイベントでは最も強く揺れている点から数十〜百数十 km
// ずれる（2024-01-01 16:08 能登の再生で実測: 約 140km）。
const NOTO = { lat: 37.5, lng: 137.0, index: 20, peak: { lat: 37.45, lng: 137.15 }, points: [], bundle: testBundle(37.5, 137.0) }
const FUKUOKA = { lat: 33.6, lng: 130.4, index: 12, peak: { lat: 33.58, lng: 130.35 }, points: [], bundle: testBundle(33.6, 130.4) }

const peakPoint = (index: number) => ({ key: 'peak', lat: 37.45, lng: 137.15, index })

function makeDeps(over: Partial<KyoshinAlertsDeps> = {}): KyoshinAlertsDeps {
  return {
    confirmed: false,
    candidate: false,
    updatePeak: null,
    updateObservedIndex: over.updatePeak?.stale ? -1 : over.updatePeak?.index ?? -1,
    confirmedShocks: [],
    dataTime: '',
    stalled: false,
    // 揺れ検知の通知は切ってある（notifyDetection）。ブラウザ通知はこのテストの対象外。
    settings: { ...DEFAULTS, soundEnabled: true, notifyDetection: false },
    title: { setTitle: vi.fn(), setOngoingTitle: vi.fn(), applyPriority: vi.fn() } as unknown as AlertTitleApi,
    activeEEWsRef: { current: new Map<string, EEWAlert>() },
    defaultTabRef: { current: 'earthquake' as TabId },
    setActiveTab: vi.fn(),
    revertToDefaultTab: vi.fn(),
    reonset: null,
    detectedPoints: [],
    speakDetection: () => {},
    onShakeFocus: vi.fn(),
    ...over,
  }
}

describe('useKyoshinAlerts の揺れフォーカス要求', () => {
  beforeEach(() => {
    vi.mocked(playAlertSound).mockClear()
    vi.mocked(playKyoshinUpdateSound).mockClear()
  })

  it('[正] レベルが上がったら、レベルを担ったイベントの代表点を通知する', () => {
    const onShakeFocus = vi.fn()
    // 震度3（index 11 → レベル3）で確定。初観測なので基準値を作るだけで音は鳴らない。
    const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
      initialProps: makeDeps({
        confirmed: true,
        confirmedShocks: [{ ...FUKUOKA, index: 11 }],
        updatePeak: peakPoint(11),
        onShakeFocus,
      }),
    })
    expect(playKyoshinUpdateSound).not.toHaveBeenCalled()
    expect(onShakeFocus).not.toHaveBeenCalled()

    // 震度4（index 13 → レベル4）へ上がる。弱いままの地域も残しておく——寄り先は
    // 「レベルを担った方」でなければならない。
    rerender(makeDeps({
      confirmed: true,
      confirmedShocks: [{ ...FUKUOKA, index: 11 }, { ...NOTO, index: 13 }],
      updatePeak: peakPoint(13),
      onShakeFocus,
    }))

    expect(playKyoshinUpdateSound).toHaveBeenCalledTimes(1)
    expect(onShakeFocus).toHaveBeenCalledTimes(1)
    // 重心（NOTO.lat/lng）ではなくピークへ寄せる。
    expect(onShakeFocus).toHaveBeenCalledWith(NOTO.peak)
    expect(onShakeFocus).not.toHaveBeenCalledWith({ lat: NOTO.lat, lng: NOTO.lng })
  })

  it('[正] 表示対象から外れた以前の検知点が1秒だけ上がっても鳴らさない', () => {
    const props = (index: number) => makeDeps({
      confirmed: true, confirmedShocks: [{ ...NOTO, index }], updatePeak: peakPoint(3),
    })
    const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), { initialProps: props(3) })
    rerender(props(7))
    expect(playKyoshinUpdateSound).not.toHaveBeenCalled()
  })

  it('[対照] 同じ段へ戻った1秒や欠測の保持値では鳴らず、実測が連続する2秒で1回だけ鳴る', () => {
    const props = (second: number, index: number, stale = false) => makeDeps({
      confirmed: true, confirmedShocks: [{ ...NOTO, index }],
      updatePeak: { ...peakPoint(index), stale },
      dataTime: new Date(Date.UTC(2026, 11, 31, 3, 17, second)).toISOString(),
    })
    const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), { initialProps: props(0, 7) })
    rerender(props(1, 5))
    rerender(props(2, 7))
    rerender(props(2, 8)) // 同じ秒の別レンダー。音の段は同じ。
    rerender(props(3, 7, true))
    rerender(props(4, 5))
    rerender(props(5, 7))
    rerender(props(7, 7))
    expect(playKyoshinUpdateSound).not.toHaveBeenCalled()
    // 最大の点は保持値でも、別の実測点が同じ震度1なら2秒目に数える。
    rerender({ ...props(8, 8, true), updateObservedIndex: 7 })
    rerender(props(9, 7))
    expect(playKyoshinUpdateSound).toHaveBeenCalledExactlyOnceWith(8, 1)
  })

  it('[安全弁] 以前の最高より弱くても、再び強まり続けたら2秒目に鳴らす', () => {
    const props = (second: number, index: number) => makeDeps({
      confirmed: true, updatePeak: peakPoint(index),
      dataTime: new Date(Date.UTC(2026, 11, 31, 3, 17, second)).toISOString(),
    })
    const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), { initialProps: props(0, 13) })
    rerender(props(1, 5))
    rerender(props(2, 7))
    expect(playKyoshinUpdateSound).not.toHaveBeenCalled()
    rerender(props(3, 9))
    expect(playKyoshinUpdateSound).toHaveBeenCalledExactlyOnceWith(9, 1)
  })

  it('[対照] likely 中のレベルアップでは通知しない（音だけ鳴らす）', () => {
    const onShakeFocus = vi.fn()
    const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
      initialProps: makeDeps({ candidate: true, updatePeak: peakPoint(11), onShakeFocus }),
    })

    rerender(makeDeps({ candidate: true, updatePeak: peakPoint(13), onShakeFocus }))

    expect(playKyoshinUpdateSound).toHaveBeenCalledTimes(1)
    expect(onShakeFocus).not.toHaveBeenCalled()
  })

  it('[安全弁] 確定検知の開始では通知しない（初回フィットが全体を見せる担当）', () => {
    const onShakeFocus = vi.fn()
    renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
      initialProps: makeDeps({ confirmed: true, confirmedShocks: [NOTO], onShakeFocus }),
    })

    expect(playAlertSound).toHaveBeenCalledWith('kyoshin')
    expect(onShakeFocus).not.toHaveBeenCalled()
  })

  it('[正] 同じフレームで強まりと別地点発報が重なったら、別地点の座標が最後になる', () => {
    // どちらの要求も同じ flush で出る。App 側の state には最後の要求だけが残るため、ここで
    // 「最後に渡すのはどちらか」を固定する。別地点はフル音量で「別の場所でも揺れている」ことを
    // 知らせる報せなので、同じ地震の強まりより見せる価値が高い（実装は別地点の effect を後に置く）。
    const onShakeFocus = vi.fn()
    const t0 = new Date('2026-08-23T12:00:00.000Z').getTime()
    const at = (i: number) => new Date(t0 + i * 1000).toISOString()
    const props = (i: number, shocks: typeof NOTO[]) =>
      makeDeps({ confirmed: true, confirmedShocks: shocks, updatePeak: peakPoint(shocks[0].index), dataTime: at(i), onShakeFocus })

    // 震度4（index 13 → レベル4）で確定し、遠方が登録されて持続する。
    const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
      initialProps: props(0, [{ ...NOTO, index: 13 }]),
    })
    for (let i = 1; i <= 2; i++) rerender(props(i, [{ ...NOTO, index: 13 }, FUKUOKA]))
    expect(onShakeFocus).not.toHaveBeenCalled()

    // 別地点の発報が成立するフレームで、同時に最大震度も上がる（5弱 → レベル5）。
    rerender(props(3, [{ ...NOTO, index: 15 }, FUKUOKA]))

    // 強まりと別地点の両方が要求を出し、最後は別地点。
    expect(onShakeFocus).toHaveBeenCalledTimes(2)
    expect(onShakeFocus).toHaveBeenNthCalledWith(1, NOTO.peak)
    expect(onShakeFocus).toHaveBeenNthCalledWith(2, FUKUOKA.peak)
  })

  it('[正] 別地点で揺れを検知したら、その地域自身の座標を通知する', () => {
    const onShakeFocus = vi.fn()
    const t0 = new Date('2026-08-23T12:00:00.000Z').getTime()
    const at = (i: number) => new Date(t0 + i * 1000).toISOString()
    // 最大 index は 20 のまま動かさない（レベルアップ経路と混ざらないようにする）。
    const props = (i: number, shocks: typeof NOTO[]) =>
      makeDeps({ confirmed: true, confirmedShocks: shocks, dataTime: at(i), onShakeFocus })

    const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
      initialProps: props(0, [NOTO]),
    })
    // 遠方を登録 → 持続 → 発報（useKyoshinAlerts.test.ts の stepAlertRegions と同じ 4 フレーム）。
    for (let i = 1; i <= 3; i++) rerender(props(i, [NOTO, FUKUOKA]))

    expect(playAlertSound).toHaveBeenCalledWith('kyoshin')
    expect(onShakeFocus).toHaveBeenCalledTimes(1)
    // 別地点も同じく、その地域で最大震度を記録した観測点へ寄せる（重心ではない）。
    expect(onShakeFocus).toHaveBeenCalledWith(FUKUOKA.peak)
    expect(onShakeFocus).not.toHaveBeenCalledWith({ lat: FUKUOKA.lat, lng: FUKUOKA.lng })
  })

  describe('同じ場所の 2 つ目の地震（設計書§40）', () => {
    const t0 = new Date('2026-08-23T12:00:00.000Z').getTime()
    const at = (i: number) => new Date(t0 + i * 1000).toISOString()
    const SECOND = { lat: 37.3, lng: 137.0 }
    /** 合図。`atMs` はフレームのデータ時刻（`at(i)` と同じ物差し）。印はイベント ID と時刻から作る */
    const signalAt = (i: number, focus: typeof SECOND | null = SECOND, index: number | null = 5.2) => ({ key: `evt-1@${t0 + i * 1000}`, atMs: t0 + i * 1000, focus, index })

    it('[安全弁] 再通知が待機する1秒目でも、余震の合図があれば検知音を鳴らす', () => {
      const onShakeFocus = vi.fn()
      const setActiveTab = vi.fn()
      const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
        initialProps: makeDeps({ confirmed: true, confirmedShocks: [NOTO], updatePeak: peakPoint(7), dataTime: at(0), onShakeFocus, setActiveTab }),
      })
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], updatePeak: peakPoint(5), dataTime: at(1), onShakeFocus, setActiveTab }))
      vi.mocked(playAlertSound).mockClear()
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], updatePeak: peakPoint(7), dataTime: at(2), onShakeFocus, setActiveTab, reonset: signalAt(2) }))
      expect(playKyoshinUpdateSound).not.toHaveBeenCalled()
      expect(playAlertSound).toHaveBeenCalledWith('kyoshin')
      expect(onShakeFocus).toHaveBeenLastCalledWith(SECOND)
      expect(setActiveTab).toHaveBeenLastCalledWith('realtime')
    })

    it('[安全弁] 寄せ先が引けない合図でも、音とタブ移動は出す（寄せだけ省く）', () => {
      const onShakeFocus = vi.fn()
      const setActiveTab = vi.fn()
      const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
        initialProps: makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(0), onShakeFocus, setActiveTab }),
      })
      vi.mocked(playAlertSound).mockClear()
      onShakeFocus.mockClear()
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(1), onShakeFocus, setActiveTab, reonset: signalAt(1, null) }))
      expect(playAlertSound).toHaveBeenCalledWith('kyoshin')
      expect(setActiveTab).toHaveBeenLastCalledWith('realtime')
      expect(onShakeFocus).not.toHaveBeenCalled()
    })

    it('[安全弁] 同じ合図のまま時刻だけ進んでも、作り直された同じ印の合図でも、鳴り直さない', () => {
      // 検知結果が止まっている間（時刻だけ進む）と、`useMemo` の再計算（同じ中身の新しいオブジェクト）
      const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
        initialProps: makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(0) }),
      })
      vi.mocked(playAlertSound).mockClear()
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(1), reonset: signalAt(1) }))
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(1), reonset: signalAt(1) }))
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(2), reonset: signalAt(1) }))
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(3), reonset: signalAt(1) }))
      expect(vi.mocked(playAlertSound).mock.calls.filter(([t]) => t === 'kyoshin')).toHaveLength(1)
    })

    it('[正] 印が変われば（次の合図）また鳴らす', () => {
      const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
        initialProps: makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(0) }),
      })
      vi.mocked(playAlertSound).mockClear()
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(1), reonset: signalAt(1) }))
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(2), reonset: null }))
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(70), reonset: signalAt(70) }))
      expect(vi.mocked(playAlertSound).mock.calls.filter(([t]) => t === 'kyoshin')).toHaveLength(2)
    })

    // 同じ場所の 2 つ目のブラウザ通知（2026-11-09 ユーザー選択「別の札で出す (Recommended)」）
    it('[正] 合図があれば「同じ場所で再び揺れを検知」を別の札で通知し、点が引けなければ震度を「?」にする', () => {
      const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
        initialProps: makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(0), settings: { ...makeDeps().settings, notifyEnabled: true, notifyDetection: true } }),
      })
      vi.mocked(showBrowserNotification).mockClear()
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(1), reonset: signalAt(1), settings: { ...makeDeps().settings, notifyEnabled: true, notifyDetection: true } }))
      const calls = vi.mocked(showBrowserNotification).mock.calls.filter(c => c[2] === 'kyoshin-detection-reonset')
      expect(calls).toHaveLength(1)
      expect(calls[0][0]).toBe('同じ場所で再び揺れを検知')
      expect(calls[0][1]).toMatch(/^最大リアルタイム震度 /)
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(70), reonset: signalAt(70, SECOND, null), settings: { ...makeDeps().settings, notifyEnabled: true, notifyDetection: true } }))
      const after = vi.mocked(showBrowserNotification).mock.calls.filter(c => c[2] === 'kyoshin-detection-reonset')
      expect(after[1][1]).toBe('最大リアルタイム震度 ?')
    })

    it('[対照] 合図が無ければ鳴らさない', () => {
      const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), {
        initialProps: makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(0) }),
      })
      vi.mocked(playAlertSound).mockClear()
      rerender(makeDeps({ confirmed: true, confirmedShocks: [NOTO], dataTime: at(1) }))
      expect(playAlertSound).not.toHaveBeenCalled()
    })

    it('[安全弁] 同じフレームで別地点として鳴らしていたら、重ねて鳴らさない', () => {
      const onShakeFocus = vi.fn()
      const props = (i: number, reonset: ReturnType<typeof signalAt> | null = null) =>
        makeDeps({ confirmed: true, confirmedShocks: i === 0 ? [NOTO] : [NOTO, FUKUOKA], dataTime: at(i), onShakeFocus, reonset })
      const { rerender } = renderHook((p: KyoshinAlertsDeps) => useKyoshinAlerts(p), { initialProps: props(0) })
      for (let i = 1; i <= 2; i++) rerender(props(i))
      vi.mocked(playAlertSound).mockClear()
      // 別地点の発報が成立するフレームに、2 つ目の合図も重なる
      rerender(props(3, signalAt(3)))
      expect(vi.mocked(playAlertSound).mock.calls.filter(([t]) => t === 'kyoshin')).toHaveLength(1)
      expect(onShakeFocus).toHaveBeenLastCalledWith(FUKUOKA.peak)
    })
  })
})
