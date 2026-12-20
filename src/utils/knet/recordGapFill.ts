/**
 * 読み込んだ K-NET の記録の外の時間を、揺れ検知に渡すときだけ「その点の静かな段」で埋める。
 *
 * K-NET は揺れを感じたときだけ記録し、記録は揺れの 15 秒前から始まる。検知器は点ごとに
 * 「6〜65 秒前の値の真ん中」をふだんの段にして上がりを数える（`kyoshinOnsetFeatures.ts`）ので、
 * 記録の頭から 25 秒たつまで上がりを数えられない。そのままでは、揺れが弱く遅れて記録の始まる遠くの点ほど
 * 上がりが数えられず、検知の仲間に入らない。記録の無い間はその点は記録を始めるほど揺れていなかった（静かだった）ので、
 * 記録の頭の静かな段で埋めて渡す（2026-12-20 ユーザー選択「検知器にだけ渡す (Recommended)」）。
 *
 * 地図には渡さない。地図は記録のある間だけ色を付ける（記録に無い値を観測値として見せない）。
 */

/** 静かな段を測る、記録の頭の秒数（記録は揺れの 15 秒前から始まるので、その内側） */
export const RECORD_HEAD_SEC = 10

/**
 * 観測点ごとの静かな段（記録の頭 {@link RECORD_HEAD_SEC} 枚のいちばん低い段。記録が何本かあればそのいちばん低い段）。
 * 一度も記録の無い点は -1（埋めない）。フレームは時刻順・1 秒刻みの前提で、前の枚に値が無く今の枚に値があれば記録の頭とみなす。
 */
export function computeQuietFill(frames: readonly { indices: readonly number[] }[], siteCount: number): number[] {
  const fill = new Array<number>(siteCount).fill(-1)
  /** いまの記録の頭から数えた枚数（記録の外は -1） */
  const headPos = new Int32Array(siteCount).fill(-1)
  for (const f of frames) {
    for (let i = 0; i < siteCount; i++) {
      const v = f.indices[i]
      if (v == null || v < 0) { headPos[i] = -1; continue }
      headPos[i] = headPos[i] < 0 ? 0 : headPos[i] + 1
      if (headPos[i] < RECORD_HEAD_SEC && (fill[i] < 0 || v < fill[i])) fill[i] = v
    }
  }
  return fill
}

/**
 * 欠測（-1）の点を静かな段で埋めた並びを返す。埋めるものが無い・長さが合わない（観測点集合が切り替わる途中）ときは同じ参照を返す。
 * 全点が欠測の枚（記録の終わりの印・どの点も記録していない枚）は埋めない —— そこは誰も記録していない時間で、
 * 埋めると記録の範囲の外にまで静かな値を作ることになる。
 */
export function fillRecordGaps(indices: number[], fill: readonly number[] | null): number[] {
  if (fill == null || fill.length !== indices.length) return indices
  let anyValid = false
  for (let i = 0; i < indices.length; i++) if (indices[i] >= 0) { anyValid = true; break }
  if (!anyValid) return indices
  let out: number[] | null = null
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] >= 0 || fill[i] == null || fill[i] < 0) continue
    out ??= [...indices]
    out[i] = fill[i]
  }
  return out ?? indices
}
