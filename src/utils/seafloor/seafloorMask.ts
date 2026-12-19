// 海底の観測網の点を、揺れ検知に渡す震度の列から外す（欠測 -1 にする）。
//
// 海底の点は地図に出すだけで、揺れ検知には渡さない（2026-12-19 ユーザー選択「地図に出すだけ (Recommended)」）。
// 今の検知器は陸の観測網でしか確かめていないので、入れると検知の範囲・最寄りの地域の読み上げ・自動で寄せる位置が変わる。
// 欠測にすれば、検知器はその点を最初から無いものとして扱う（-1 は強震モニタの欠測と同じ印）。

/** 海底の点を -1 にした震度の列。外す点が無い・長さが合わない（観測点集合が切り替わる途中）ときは元の列をそのまま返す */
export function maskSeafloorIndices(indices: number[], seafloor: readonly boolean[] | null): number[] {
  if (seafloor === null || seafloor.length !== indices.length) return indices
  // 書き換える点が見つかるまでは複製しない（海底の点がみな欠測の秒は、割り当てなしで元の列を返す）
  let out: number[] | null = null
  for (let i = 0; i < indices.length; i++) {
    if (seafloor[i] && indices[i] !== -1) {
      out ??= indices.slice()
      out[i] = -1
    }
  }
  return out ?? indices
}
