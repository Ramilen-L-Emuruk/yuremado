import { describe, it, expect } from 'vitest'
import {
  bannerStickMode,
  BANNER_STICK_MAX_RATIO,
} from './overlayHeight'

// バナーを大きいまま貼り付けるか、流して帯にするか（→ docs/spec/tsunami-spec.md §9「スクロールの自動制御」）。
describe('bannerStickMode', () => {
  // 正: 幅 390×844 のパネルは 380px。バナーが 4 割（152px）を超えるなら帯にする。
  it('見える高さの 4 割を超えるなら帯にする', () => {
    expect(bannerStickMode(380, 300)).toBe('band')
    expect(bannerStickMode(380, 380 * BANNER_STICK_MAX_RATIO + 1)).toBe('band')
  })

  // 対照: 境界ちょうどまでは大きいまま貼る。広い画面（パネル 900px）でバナー 300px なら貼る。
  it('4 割までなら大きいまま貼り付ける', () => {
    expect(bannerStickMode(380, 380 * BANNER_STICK_MAX_RATIO)).toBe('stick')
    expect(bannerStickMode(900, 300)).toBe('stick')
  })

  // 安全弁: 測る前（0）は大きいまま貼る側へ倒す。表示直後の数フレームだけ帯へ切り替わって見えないように。
  it('まだ測れていなければ大きいまま貼り付ける', () => {
    expect(bannerStickMode(0, 300)).toBe('stick')
    expect(bannerStickMode(380, 0)).toBe('stick')
  })
})
