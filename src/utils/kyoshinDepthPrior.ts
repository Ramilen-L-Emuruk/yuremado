/**
 * 揺れ検知からの震源推定（`kyoshinHypocenter.ts`）が使う「深さの手がかり」。
 *
 * 1 秒ごとの計測震度の揺れ始めだけでは、深さと発生時刻がほとんど区別できない（深いほど遅く始まる形を、
 * 発生時刻を早めても作れる）。そこで、その場所で過去に起きた地震の深さを手がかりに、候補の深さを絞る。
 *
 * 表の作り方: 震源リストの地震を緯度・経度 `DEPTH_PRIOR_BIN_DEG` 度の箱に分け、箱ごとに、周りの 3×3 の箱の
 * 地震を合わせて `DEPTH_PRIOR_MIN_EVENTS` 件以上あれば、その深さの分位点（`DEPTH_PRIOR_QUANTILES`）を
 * 整数の km に丸め、重なりを除いて持つ。生成は `scripts/build-kyoshin-depth-prior.ts`、
 * 置き場所は `public/data/kyoshin-depth-prior.json`。評価台は地震の年より前の 5 年でその場で作る（先の地震を見ない）。
 */
import type { DepthPriorLookup } from './kyoshinHypocenter'

export const DEPTH_PRIOR_BIN_DEG = 0.2
export const DEPTH_PRIOR_MIN_EVENTS = 10
export const DEPTH_PRIOR_QUANTILES = [0.1, 0.3, 0.5, 0.7, 0.9] as const
/** 表を作るのに使う年数（作る年の前の年から遡る） */
export const DEPTH_PRIOR_YEARS = 5

export interface DepthPriorTable {
  version: 1
  binDeg: number
  minEvents: number
  quantiles: readonly number[]
  /** 使った震源リストの年（両端を含む） */
  fromYear: number
  toYear: number
  /** 箱の鍵（`binKey`）→ 候補の深さ（km・浅い順） */
  bins: Record<string, number[]>
}

/** 箱の鍵。南西の角を 0.2 度で割った整数の組 */
export function binKey(i: number, j: number): string {
  return `${i},${j}`
}

function binOf(lat: number, lng: number): [number, number] {
  return [Math.floor(lat / DEPTH_PRIOR_BIN_DEG), Math.floor(lng / DEPTH_PRIOR_BIN_DEG)]
}

/** 震源の並びから表を作る。深さが数でない地震は数えない */
export function buildDepthPriorTable(
  events: Iterable<{ lat: number; lng: number; depthKm: number }>,
  fromYear: number,
  toYear: number,
): DepthPriorTable {
  const cells = new Map<string, number[]>()
  for (const e of events) {
    if (!Number.isFinite(e.depthKm) || !Number.isFinite(e.lat) || !Number.isFinite(e.lng)) continue
    const [i, j] = binOf(e.lat, e.lng)
    const k = binKey(i, j)
    const a = cells.get(k)
    if (a) a.push(e.depthKm)
    else cells.set(k, [e.depthKm])
  }
  // 地震のある箱とその周りの箱だけが候補になる
  const candidates = new Set<string>()
  for (const k of cells.keys()) {
    const [i, j] = k.split(',').map(Number)
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) candidates.add(binKey(i + di, j + dj))
  }
  const bins: Record<string, number[]> = {}
  for (const k of [...candidates].sort()) {
    const [i, j] = k.split(',').map(Number)
    const all: number[] = []
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const a = cells.get(binKey(i + di, j + dj))
      if (a) for (const d of a) all.push(d)
    }
    if (all.length < DEPTH_PRIOR_MIN_EVENTS) continue
    all.sort((a, b) => a - b)
    const q = (p: number) => all[Math.min(all.length - 1, Math.floor(all.length * p))]
    bins[k] = [...new Set(DEPTH_PRIOR_QUANTILES.map(p => Math.round(q(p))))].sort((a, b) => a - b)
  }
  return { version: 1, binDeg: DEPTH_PRIOR_BIN_DEG, minEvents: DEPTH_PRIOR_MIN_EVENTS, quantiles: [...DEPTH_PRIOR_QUANTILES], fromYear, toYear, bins }
}

/** 表を引く関数にする。表の箱の大きさがこの部品と違えば投げる（作り直し忘れを黙って通さない） */
export function depthPriorLookup(table: DepthPriorTable): DepthPriorLookup {
  if (table.version !== 1 || table.binDeg !== DEPTH_PRIOR_BIN_DEG) {
    throw new Error(`深さの手がかりの表の形が違います（版 ${table.version}・箱 ${table.binDeg} 度）`)
  }
  return (lat, lng) => {
    const [i, j] = binOf(lat, lng)
    return table.bins[binKey(i, j)] ?? null
  }
}
