// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'

// リプレイの時刻（`serverNow`）は本当の時刻から 12 時間ずらす。時間帯は本当の時刻（`liveServerNow`）で測ることを確かめる
const REPLAY_SHIFT_MS = 12 * 3600_000
vi.mock('../utils/clock', () => ({
  liveServerNow: () => Date.now(),
  serverNow: () => Date.now() + REPLAY_SHIFT_MS,
  serverDate: () => new Date(Date.now() + REPLAY_SHIFT_MS),
}))

const { useSpeechQuietHours } = await import('./useSpeechQuietHours')

const night = { ttsQuietEnabled: true, ttsQuietStartMin: 22 * 60, ttsQuietEndMin: 7 * 60, ttsQuietDays: 0b1111111 }

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 16, 21, 59, 30))
})
afterEach(() => { vi.useRealTimers() })

describe('useSpeechQuietHours', () => {
  it('正: 始まりの時刻を過ぎたら止める側へ、終わりの時刻を過ぎたら戻る', async () => {
    const r = renderHook(() => useSpeechQuietHours(night, true))
    expect(r.result.current).toBe(false)
    await advance(29_000)
    expect(r.result.current).toBe(false)
    await advance(2_000)
    expect(r.result.current).toBe(true)
    // 22:00:01 から 7:00 を少し過ぎるまで
    await advance(9 * 3600_000)
    expect(r.result.current).toBe(false)
  })

  it('正: 時計が跳んでも（スリープ復帰・較正・リプレイ）、30 秒以内に測り直す', async () => {
    vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0))
    const r = renderHook(() => useSpeechQuietHours(night, true))
    expect(r.result.current).toBe(false)
    // 境のタイマーは 22:00 に張ってあるが、時計だけ 23:00 へ跳ぶ（タイマーは進まない）
    vi.setSystemTime(new Date(2026, 11, 16, 23, 0, 0))
    await advance(30_000)
    expect(r.result.current).toBe(true)
  })

  it('対照: 時間帯を切ると、時間帯の中でもすぐ止めない側へ戻る', async () => {
    vi.setSystemTime(new Date(2026, 11, 16, 23, 0, 0))
    let s = night
    const r = renderHook(() => useSpeechQuietHours(s, true))
    expect(r.result.current).toBe(true)
    s = { ...night, ttsQuietEnabled: false }
    r.rerender()
    expect(r.result.current).toBe(false)
  })

  it('安全弁: 時刻を変えたら、その場で測り直す', async () => {
    vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0))
    let s = night
    const r = renderHook(() => useSpeechQuietHours(s, true))
    expect(r.result.current).toBe(false)
    s = { ...night, ttsQuietStartMin: 11 * 60 }
    r.rerender()
    expect(r.result.current).toBe(true)
  })

  it('正: リプレイ中（見ない）は、本当の時刻が時間帯の中でも止めない。止めたその描画から効く', async () => {
    vi.setSystemTime(new Date(2026, 11, 16, 23, 0, 0))
    let applies = false
    const r = renderHook(() => useSpeechQuietHours(night, applies))
    expect(r.result.current).toBe(false)
    applies = true
    r.rerender()
    expect(r.result.current).toBe(true)
  })

  it('対照: 再生している時刻（12 時間ずれ）ではなく、本当の時刻で測る', async () => {
    // 本当の時刻は 12:00（時間帯の外）。再生している時刻は 0:00（時間帯の中）
    vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0))
    const r = renderHook(() => useSpeechQuietHours(night, true))
    expect(r.result.current).toBe(false)
  })
})
