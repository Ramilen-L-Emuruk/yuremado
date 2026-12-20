import type React from 'react'
import { useMessages } from '../i18n/I18nProvider'
import { DisclosureCaret, Reveal } from './EarthquakeTab/quakeMotion'

/** 「気象庁からの補足」の中身の 1 まとまり。`heading` が無いまとまりは見出しを立てない。 */
export interface JmaNotesGroup {
  readonly key: string
  readonly heading?: string
  /** 1 文 1 行に割った文（→ `utils/jmaCommentGroups.ts` の `splitJmaSentences`） */
  readonly lines: readonly string[]
}

/**
 * 「気象庁からの補足」の畳んだ行と、開いたときの中身。
 *
 * **地震情報・長周期地震動観測情報・津波情報で同じ部品を使う**（地震カードは 2026-11-01 選択「畳んで、読み上げで開く
 * (Recommended)」。津波タブは 2026-12-20 ユーザー選択「流し込む (Recommended)」で、重ねる面からこの形へそろえた）。
 * 中身は 1 文 1 行で、見出しは呼ぶ側が決めて `heading` に入れる。`extra` は中身の末尾に足すもの（長周期の
 * 詳細ページへのリンク）。
 *
 * 開閉は `<div role="button">` で作る（震度一覧の行と同じ作法）。畳んだ行を押しても外側（カードの選択）へは伝えない。
 * 開いた中身を押したときに外側へ伝えるかは、呼ぶ側が決める。
 */
export function JmaNotesFold({ open, onToggle, groups, extra, entryProps }: {
  open: boolean
  onToggle: () => void
  groups: readonly JmaNotesGroup[]
  extra?: React.ReactNode
  /** 畳んだ行に付ける印（`data-*` など。テストと寸法の測定が引く） */
  entryProps?: Record<string, string | boolean>
}) {
  const q = useMessages().quake
  // 見出しと中身の間は中身の側の上の余白で取る（親の gap にすると、縮み終えた瞬間にその分だけ下が詰まる）
  return (
    <div className="flex flex-col">
      <div
        {...entryProps}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); onToggle() }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); onToggle() } }}
        className="cursor-pointer rounded bg-panel px-2.5 py-1.5 text-secondary hover:text-white"
        style={{ fontSize: 'var(--qk-fs)' }}
      >
        {q.jmaNotes} <DisclosureCaret open={open} />
      </div>
      <Reveal open={open} data-jma-notes="" className="mt-1.5 flex w-full flex-col gap-2 rounded-lg bg-panel px-3 py-2 text-xs leading-relaxed text-secondary roomy:text-sm">{() => (<>
          {groups.map(g => (
            <div key={g.key} className="flex flex-col gap-0.5">
              {g.heading && <div data-jma-heading="" className="font-semibold text-[#cfd6dd]">{g.heading}</div>}
              {/* 自由付加文は全角空白で桁を揃えた表が入るので、行の中の空白を保つ */}
              {g.lines.map((line, i) => <div key={i} data-jma-line="" style={{ whiteSpace: 'pre-wrap' }}>{line}</div>)}
            </div>
          ))}
          {extra}
        </>)}</Reveal>
    </div>
  )
}
