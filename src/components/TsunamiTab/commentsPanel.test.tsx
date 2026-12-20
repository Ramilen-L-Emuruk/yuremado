// @vitest-environment jsdom
//
// バナーの行動指示の行から開く付加文の面（→ docs/spec/tsunami-spec.md §9
// 「気象庁が書いた文は、行動指示の行から開く」）を固定する。
//
// ここは**描いてみないと確かめられない**ことばかり集まっている —— 行が入口を兼ねるか、
// 開いた面がいつ閉じるか、取消しの表示中に押せてしまわないか。どれも型検査も
// `evacuationActionLine` のユニットテストも素通りする。
//
// **ここで捕まえられないもの。** 「閉じる」判定の前回値を ref で持つと、React が捨てた
// レンダーでも ref の書き換えだけが残り、描き直したときに閉じそこねる。その形は
// 実機（dev サーバー）では再現したが、このテストは通ってしまった。**レンダーの取り消しが
// 絡む欠陥はここでは出ない**ので、実機での確認を省かないこと。
import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { TsunamiTab } from './index'
import type { JMATsunami, TsunamiArea } from '../../types/earthquake'
import { NO_TSUNAMI_VALUE_MARKS } from '../../utils/tsunami'

afterEach(cleanup)

// jsdom は ResizeObserver を持たない。バナーとパネルの実寸は callback ref で測っているので、
// 何もしない実装を置いて描画だけ通す（高さは 0 のままで、この面の開閉には影響しない）。
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = NoopResizeObserver as unknown as typeof ResizeObserver

// 実電文の原文（2024-01-01 能登半島地震 16:12 の VTSE41）。1 行目が文として完結している側。
const WARN_SENTENCE = 'ただちに避難してください。\n　\n＜津波警報＞\n津波による被害が発生します。'
// 実電文の原文（同 20:30 の VTSE41）。1 行目が節の見出しで、行動指示には採れない側。
const WARN_HEADING = '＜津波警報＞\n津波による被害が発生します。'
// 面が開いているかは、行動指示の行に出ない 2 行目以降で見分ける。
const BODY_ONLY = '津波による被害が発生します。'

function makeTsunami(overrides: Partial<JMATsunami> = {}): JMATsunami {
  const areas: TsunamiArea[] = [
    { code: '100', name: '岩手県', grade: 'Warning', immediate: true, maxHeight: { description: '3m', value: 3.0 } },
  ]
  return {
    kind: 'tsunami',
    id: 'test-tsunami-1',
    eventId: '20260420165000',
    time: '2026-04-20T16:50:00Z',
    cancelled: false,
    issue: { source: 'テスト', time: '2026-04-20T16:50:00Z', type: 'Focus' },
    areas,
    warningComments: [{ key: 'VTSE41', text: WARN_SENTENCE }],
    ...overrides,
  }
}

const renderTab = (tsunamis: JMATsunami[]) => render(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={tsunamis} isVisible />)

describe('バナーから開く付加文の面', () => {
  // 正: 行動指示の行が入口を兼ね、押すと気象庁の文が出る。
  it('行動指示の行を押すと付加文が開く', () => {
    const { container } = renderTab([makeTsunami()])
    // 行には固定付加文の 1 行目が出ている（アプリの文ではない）
    expect(screen.getByText('ただちに避難してください。')).toBeTruthy()
    expect(container.textContent).not.toContain(BODY_ONLY)

    fireEvent.click(screen.getByRole('button'))
    expect(container.textContent).toContain(BODY_ONLY)
  })

  // 対照: 1 行目が節の見出しの報では、行はアプリの文へ戻る。それでも入口ではある。
  it('1 行目が見出しならアプリの文を出し、それでも開ける', () => {
    const { container } = renderTab([makeTsunami({ warningComments: [{ key: 'VTSE41', text: WARN_HEADING }] })])
    // アプリの文は等級ごとに違う（`fallbackEvacuationAction`）。この報の最高等級は津波警報。
    expect(screen.getByText('ただちに高台や避難ビルなど安全な場所へ避難してください。')).toBeTruthy()
    expect(container.textContent).not.toContain(BODY_ONLY)

    fireEvent.click(screen.getByRole('button'))
    expect(container.textContent).toContain(BODY_ONLY)
  })

  // 正: 満潮時刻や観測の続報は数分おきに届く。そのたびに閉じると読んでいる途中で毎回消える。
  it('等級が動かない続報では開いたまま', () => {
    const { container, rerender } = renderTab([makeTsunami()])
    fireEvent.click(screen.getByRole('button'))
    expect(container.textContent).toContain(BODY_ONLY)

    // 報が進み、観測点だけが増えた続報（区域と等級は同じ）
    const next = makeTsunami({
      id: 'test-tsunami-2',
      time: '2026-04-20T16:56:00Z',
      observations: [{ name: '久慈港', height: { value: 0.3, description: '0.3m' } }],
    })
    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[next]} isVisible />)
    expect(container.textContent).toContain(BODY_ONLY)
  })

  // 正: 小さい番号の地震が加わって番号の組が伸びても（`B` → `A B`）、番号が重なる同じ津波なので閉じない。
  // 最小の番号を鍵にすると、ここで鍵が `B` から `A` へ動いて閉じていた。
  it('小さい番号が加わっても、同じ津波の等級が動かなければ開いたまま', () => {
    const { container, rerender } = renderTab([makeTsunami({ eventId: '20260420165000' })])
    fireEvent.click(screen.getByRole('button'))
    expect(container.textContent).toContain(BODY_ONLY)

    const switched = makeTsunami({ id: 'test-tsunami-2', time: '2026-04-20T16:56:00Z', eventId: '20260420160000 20260420165000' })
    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[switched]} isVisible />)
    expect(container.textContent).toContain(BODY_ONLY)
  })

  // 正（2026-12-20 ユーザー選択「流し込む (Recommended)」で覆した）: 中身はバナーの中へ流し込み、区域の一覧を覆わない。
  // 等級が動いた報でも、別の津波へ入れ替わっても閉じず、その報の文に差し替わる。
  it('区域の等級が動いた続報でも開いたまま', () => {
    const { container, rerender } = renderTab([makeTsunami()])
    fireEvent.click(screen.getByRole('button'))
    expect(container.textContent).toContain(BODY_ONLY)

    const upgraded = makeTsunami({
      id: 'test-tsunami-2',
      time: '2026-04-20T16:56:00Z',
      areas: [{ code: '100', name: '岩手県', grade: 'MajorWarning', immediate: true, maxHeight: { description: '5m', value: 5.0 } }],
    })
    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[upgraded]} isVisible />)
    expect(container.textContent).toContain(BODY_ONLY)
  })

  it('番号の重ならない別の津波へ入れ替わっても開いたまま、その報の文に差し替わる', () => {
    const { container, rerender } = renderTab([makeTsunami({ eventId: '20260420165000' })])
    fireEvent.click(screen.getByRole('button'))
    expect(container.textContent).toContain(BODY_ONLY)

    const otherText = 'ただちに避難してください。\n　\n＜大津波警報＞\n大きな津波が襲い甚大な被害が発生します。'
    const other = makeTsunami({ id: 'test-tsunami-9', time: '2026-04-20T18:00:00Z', eventId: '20260420175500', warningComments: [{ key: 'VTSE41', text: otherText }] })
    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[other]} isVisible />)
    expect(container.textContent).toContain('大きな津波が襲い甚大な被害が発生します。')
    expect(container.textContent).not.toContain(BODY_ONLY)
  })

  // 正（2026-10-21 ユーザー選択「開けるようにする (Recommended)」で覆した）: 取消・解除の表示中も開ける。
  // 面の先頭には取消の理由を置き、その下に取消前の文を並べる（2026-10-24 ユーザー選択「取消・解除の文も面に入れる」）。
  it('取消しの表示中も開け、取消の理由を先頭に、取消前の文をその下に出す', () => {
    const reason = '先ほどの津波警報を取り消します。'
    const { container } = renderTab([makeTsunami({ cancelled: true, cancelReason: 'retracted', cancelText: reason, cancelledAt: new Date('2026-04-20T18:00:00Z') })])
    expect(container.textContent).not.toContain(BODY_ONLY)
    fireEvent.click(screen.getByRole('button'))
    const text = container.textContent ?? ''
    expect(text).toContain(BODY_ONLY)
    // 理由はバナーにも出ているので、面の側（2 つ目）が本文より前にあることを見る
    expect(text.lastIndexOf(reason)).toBeLessThan(text.indexOf(BODY_ONLY))
  })

  // 対照: 開くものが 1 つも無い取消は入口にしない（押せる見た目だけ与えない）
  it('対照: 取消の理由も取消前の文も無い取消しの表示では入口にしない', () => {
    renderTab([makeTsunami({ cancelled: true, cancelledAt: new Date('2026-04-20T18:00:00Z'), bodyText: undefined, warningComments: undefined, freeText: undefined })])
    expect(screen.queryByRole('button')).toBeNull()
  })

  // 正: 区域の一覧に重ねる取消の覆い（z-10）は、一覧の箱（`isolate`）の中に閉じる。閉じないと、DOM で後ろにある覆いが
  // 巻いて上へ貼りついたバナー（同じ z-10）の上へ被さる。
  it('取消の覆いは、バナーを含まない箱の中で重なりを閉じる', () => {
    const { container } = renderTab([makeTsunami({ cancelled: true, cancelReason: 'retracted', cancelledAt: new Date('2026-04-20T18:00:00Z') })])
    const overlay = container.querySelector<HTMLElement>('.bg-black\\/70')
    expect(overlay).not.toBeNull()
    const box = overlay!.parentElement!
    expect(box.classList.contains('isolate')).toBe(true)
    // 安全弁: 閉じる箱にバナー（入口の行を持つ）が入っていたら、バナーごと覆いの下になる
    expect(box.querySelector('[data-comments-entry]')).toBeNull()
    expect(container.querySelector('[data-comments-entry]')).not.toBeNull()
  })
})

// 狭い画面でバナーを流したときの 1 行の帯（→ `bannerStickMode`）。隠している間に影がタブの上端へ覗かないこと。
describe('バナーの代わりに出す帯', () => {
  afterEach(() => {
    // 片付けを先に済ませてから寸法の差し替えを戻す（戻した本物でアンマウント時の処理が走らないように）
    cleanup()
    vi.restoreAllMocks()
  })

  /**
   * 寸法を差し替えて帯の形にする。パネルの高さ 400・バナーの高さ 300（4 割の 160 を超える）・帯の高さ 30。
   * `bannerBottom` はバナーの下端の位置。帯を出すかは「バナーの下端 − パネルの上端」が帯の高さ以下かで決まるので、
   * 帯以外の要素は上端を 0 に揃える（パネルの上端を 0 にするため。高さと下端の辻褄は合わせない）。
   */
  function renderBand(bannerBottom: number) {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isBand = this.getAttribute('role') === 'button' && this.hasAttribute('aria-hidden')
      const height = isBand ? 30 : 300
      const bottom = isBand ? 30 : bannerBottom
      return { x: 0, y: 0, left: 0, right: 300, width: 300, top: 0, bottom, height, toJSON: () => ({}) } as DOMRect
    })
    const { container } = renderTab([makeTsunami()])
    const band = container.querySelector<HTMLElement>('[role="button"][aria-hidden]')
    expect(band).not.toBeNull()
    return band!
  }

  // 正: バナーが見えている間は帯を隠す。押し出すだけでなく `invisible` を付ける（影が上端に覗かない）。
  it('隠している間は invisible を付ける', () => {
    const band = renderBand(300)
    expect(band.getAttribute('aria-hidden')).toBe('true')
    expect(band.classList.contains('invisible')).toBe(true)
  })

  // 対照: バナーが上へ抜けたら帯を出す。出している間は visibility を明示せず、タブの `invisible` を受け継ぐ。
  it('出している間は invisible も visible も付けない', () => {
    const band = renderBand(0)
    expect(band.getAttribute('aria-hidden')).toBe('false')
    expect(band.classList.contains('invisible')).toBe(false)
    expect(band.classList.contains('visible')).toBe(false)
  })

  // 安全弁: 引っ込む動きの間は見えたままにする（visibility を遷移に入れていないと、押した瞬間に消えて動きが見えない）
  it('visibility を出し入れの遷移に入れる', () => {
    const band = renderBand(300)
    expect(band.className).toContain('transition-[transform,visibility]')
  })
})

// 読み上げに合わせた自動展開（→ docs/spec/audio-tts-spec.md §6「読み上げに合わせて気象庁の文を開く」）。
//
// **バナー 4 種と同じフック（`useAutoOpenWhileSpeaking`）に寄せてある。** 自前で組んでいた頃は
// 「手で開き直したら読み終わりで閉じない」が抜けており、利用者が開いた面を読み終わりで閉じていた。
// フックの単体テストとは別に、**この画面で実際に繋がっていること**をここで固定する。
describe('読み上げに合わせて気象庁の文を開く', () => {
  const renderWithSpeech = (speaking: boolean, tsunamis = [makeTsunami()]) =>
    render(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={tsunamis} isVisible speakingTelegramText={speaking} />)

  // 正: 読み始めで開き、読み終わりで閉じる
  it('読み始めで開き、読み終わりで閉じる', () => {
    const { container, rerender } = renderWithSpeech(false)
    expect(container.textContent).not.toContain(BODY_ONLY)

    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[makeTsunami()]} isVisible speakingTelegramText />)
    expect(container.textContent).toContain(BODY_ONLY)

    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[makeTsunami()]} isVisible speakingTelegramText={false} />)
    expect(container.textContent).not.toContain(BODY_ONLY)
  })

  // 安全弁: **手で開き直したものは、読み終わりで閉じない。**
  // 自前実装だったときに抜けていた分岐（自動で開く → 手で閉じる → 手で開き直す → 読み終わり）。
  it('読み上げ中に手で開き直したら、読み終わりで閉じない', () => {
    const { container, rerender } = renderWithSpeech(true)
    expect(container.textContent).toContain(BODY_ONLY)

    // 手で閉じる → 手で開き直す
    fireEvent.click(screen.getAllByRole('button')[0])
    expect(container.textContent).not.toContain(BODY_ONLY)
    fireEvent.click(screen.getAllByRole('button')[0])
    expect(container.textContent).toContain(BODY_ONLY)

    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[makeTsunami()]} isVisible speakingTelegramText={false} />)
    expect(container.textContent).toContain(BODY_ONLY)
  })

  // 安全弁: 読み上げ中に手で閉じたら、その読み上げのあいだは開き直さない
  it('読み上げ中に手で閉じたら、そのまま閉じたままにする', () => {
    const { container, rerender } = renderWithSpeech(true)
    fireEvent.click(screen.getAllByRole('button')[0])
    expect(container.textContent).not.toContain(BODY_ONLY)

    // 同じ読み上げが続いても開き直さない
    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[makeTsunami()]} isVisible speakingTelegramText />)
    expect(container.textContent).not.toContain(BODY_ONLY)
  })

  // 対照: 利用者が手で開いていたものは、読み終わりで閉じない
  it('読み上げの前から手で開いていたものは、読み終わりで閉じない', () => {
    const { container, rerender } = renderWithSpeech(false)
    fireEvent.click(screen.getAllByRole('button')[0])
    expect(container.textContent).toContain(BODY_ONLY)

    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[makeTsunami()]} isVisible speakingTelegramText />)
    rerender(<TsunamiTab tsunamiValueMarks={NO_TSUNAMI_VALUE_MARKS} tsunamis={[makeTsunami()]} isVisible speakingTelegramText={false} />)
    expect(container.textContent).toContain(BODY_ONLY)
  })
})
