// 読み込んだ波形（K-NET・KiK-net・海底観測網）のうち、地図の下端に出す観測点を選ぶ。
//
// **距離の帯ごとに 1 点ずつ**（2026-12-20 ユーザー選択「距離の帯ごと (Recommended)」・点の数「5 点」）。再生なので、再生している
// 地震の記録全体が先に分かっている。その記録でいちばん大きい段の点を起点にし、起点からの距離の帯（{@link IMPORTED_WAVE_BANDS_KM}）
// ごとに、その帯でいちばん大きい段の点を選ぶ。番号は近い帯から 1, 2, … と振り、同じ地震の再生中は変えない
// （波形を保存していないと分かった点だけは外して選び直す。記録が重なる別の地震へ移ったら、その地震で選び直す）。
// 強さだけで上位を取ると震源の近くの似た点ばかりになる（同日ユーザー「同じようなところ3つ見てもしょうがないよね。」）ので、
// 離れた場所を混ぜる。点の無い帯は飛ばす（番号は詰める）。
//
// **手で指定した観測点があれば、それを指定の順に出す**（同日ユーザー選択「足す (Recommended)」）。

/**
 * 起点からの距離の帯（km・下端を含み上端を含まない）。帯の間は空けてある（隣の帯の点どうしが近づきすぎないように）。
 * 12/18 の記録で数えて示した値（同日ユーザー選択）。
 */
export const IMPORTED_WAVE_BANDS_KM: readonly (readonly [number, number])[] = [
  [0, 50],
  [100, 200],
  [250, 400],
  [500, 800],
  [800, Infinity],
]

export interface ImportedWaveCandidate {
  readonly code: string
  readonly lat: number
  readonly lon: number
  /** 再生している地震の記録でいちばん大きいリアルタイム震度（その地震の記録が無い点は -Infinity。帯の点には選ばない）。 */
  readonly peak: number
}

export interface SelectedImportedStation {
  readonly code: string
  readonly number: number
}

/** 2 点の間の大円距離（km）。 */
export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = Math.PI / 180
  const dLat = (b.lat - a.lat) * r
  const dLon = (b.lon - a.lon) * r
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)))
}

/** 強い順（同じ段なら観測点コードの順。並びを毎回同じにする）。 */
function byPeak(a: ImportedWaveCandidate, b: ImportedWaveCandidate): number {
  return b.peak - a.peak || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
}

/**
 * 出す観測点を選ぶ。`hasWave` が偽の点（波形を保存していない）は選ばない。`manual` が空でなければ、その順に、
 * 候補にある点だけを出す（無い点は飛ばす）。
 */
export function selectImportedStations(
  candidates: readonly ImportedWaveCandidate[],
  hasWave: (code: string) => boolean,
  manual: readonly string[],
): SelectedImportedStation[] {
  const usable = candidates.filter((c) => hasWave(c.code))
  if (manual.length > 0) {
    const known = new Set(usable.map((c) => c.code))
    const picked = [...new Set(manual)].filter((code) => known.has(code))
    return picked.map((code, i) => ({ code, number: i + 1 }))
  }
  const ranked = usable.filter((c) => Number.isFinite(c.peak)).sort(byPeak)
  if (ranked.length === 0) return []
  const origin = ranked[0]
  const out: SelectedImportedStation[] = []
  for (const [lo, hi] of IMPORTED_WAVE_BANDS_KM) {
    const best = ranked.find((c) => {
      const d = distanceKm(origin, c)
      return d >= lo && d < hi
    })
    if (best !== undefined) out.push({ code: best.code, number: out.length + 1 })
  }
  return out
}
