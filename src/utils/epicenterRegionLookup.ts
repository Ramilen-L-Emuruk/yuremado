/**
 * 座標から、いまの気象庁の震央地名を引く（揺れ検知から推定した震源の名前に使う）。
 *
 * 区域は 0Quake/JMA_Region の `震央地名.geojson`（CC0）を、`scripts/build-epicenter-regions.ts` が軽くして
 * `public/data/epicenter-regions.json` に焼いたもの。焼き方と判定の決まりは長期震源カタログの生成が使う
 * `scripts/lib/epicenterRegion.ts` と同じで、**区域が重なるときは並びで先の区域を採る**。
 *
 * 引けるのは「いまの区域でいえばどこか」で、気象庁がその地震に付けた名前ではない（推定の震源には、気象庁の名前は無い）。
 * アプリが表を取るのは `epicenterRegionLoader.ts`（ここは生成スクリプトからも読むので、取得の口を置かない）。
 */

/** 焼いた区域の形。座標は経度・緯度を `scale` 倍した整数で、輪ごとに [経度, 緯度, 経度, 緯度, …] と並べる */
export interface EpicenterRegionTable {
  version: 1
  /** 元にした区域データ（リポジトリと版） */
  source: string
  scale: number
  names: string[]
  /** [名前の番号, 輪…] の並び。並びは元の GeoJSON の順 */
  regions: [number, ...number[][]][]
}

interface Shape {
  name: string
  minLng: number
  maxLng: number
  minLat: number
  maxLat: number
  rings: Float64Array[]
}

export interface EpicenterRegionLookup {
  readonly size: number
  /** 座標を含む区域の名前。どの区域にも入らなければ null */
  lookup(lat: number, lng: number): string | null
}

/** 焼いた表から引く関数を作る。形が違えば投げる（作り直し忘れを黙って通さない） */
export function epicenterRegionLookup(table: EpicenterRegionTable): EpicenterRegionLookup {
  if (table.version !== 1 || !(table.scale > 0) || !Array.isArray(table.regions) || table.regions.length === 0) {
    throw new Error('震央地名の区域の表の形が違います')
  }
  const shapes: Shape[] = table.regions.map(([nameIdx, ...rawRings]) => {
    const name = table.names[nameIdx]
    if (typeof name !== 'string') throw new Error(`震央地名の区域の表に名前の無い区域があります（番号 ${nameIdx}）`)
    let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity
    const rings = rawRings.map(r => {
      const ring = Float64Array.from(r, v => v / table.scale)
      for (let k = 0; k < ring.length; k += 2) {
        const x = ring[k], y = ring[k + 1]
        if (x < minLng) minLng = x
        if (x > maxLng) maxLng = x
        if (y < minLat) minLat = y
        if (y > maxLat) maxLat = y
      }
      return ring
    })
    return { name, minLng, maxLng, minLat, maxLat, rings }
  })
  return {
    size: shapes.length,
    lookup(lat, lng) {
      for (const s of shapes) {
        if (lng < s.minLng || lng > s.maxLng || lat < s.minLat || lat > s.maxLat) continue
        let inside = false
        for (const ring of s.rings) {
          const n = ring.length / 2
          for (let i = 0, j = n - 1; i < n; j = i++) {
            const xi = ring[2 * i], yi = ring[2 * i + 1]
            const xj = ring[2 * j], yj = ring[2 * j + 1]
            if (yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside
          }
        }
        if (inside) return s.name
      }
      return null
    },
  }
}
