// 長期震源カタログの年ファイル（`.cache/hypocenter-catalog/<年>.json`）を、深さまで含めて地震の並びに読む。
// 発生時刻・位置・M だけでよければ `scripts/catalogOriginTime.ts` の `loadCatalogYear` を使う。
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

export interface CatalogEvent {
  /** 発生時刻（UTC のミリ秒） */
  timeMs: number
  lat: number
  lng: number
  /** 深さ（km）。決まっていなければ NaN */
  depthKm: number
  /** M。決まっていなければ NaN */
  mag: number
}

interface RawYear {
  count: number
  startMs: number
  coordScale: number
  depthScale: number
  magScale: number
  timeScale: number
  t: number[]
  lat: number[]
  lng: number[]
  dep: (number | null)[]
  mag: (number | null)[]
}

/** 年ファイルを読む。ファイルが無ければ null。列の長さ・刻みが崩れていれば投げる（別の地震の値を組み合わせない） */
export function readCatalogEvents(catalogDir: string, year: number): CatalogEvent[] | null {
  const path = join(catalogDir, `${year}.json`)
  if (!existsSync(path)) return null
  const raw = JSON.parse(readFileSync(path, 'utf8')) as RawYear
  for (const key of ['t', 'lat', 'lng', 'dep', 'mag'] as const) {
    if (!Array.isArray(raw[key]) || raw[key].length !== raw.count) throw new Error(`震源カタログ ${year}: ${key} の長さが count と一致しません`)
  }
  for (const key of ['startMs', 'coordScale', 'depthScale', 'magScale', 'timeScale'] as const) {
    if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key]) || (key !== 'startMs' && raw[key] <= 0)) {
      throw new Error(`震源カタログ ${year}: ${key} が不正です`)
    }
  }
  const out: CatalogEvent[] = new Array(raw.count)
  for (let i = 0; i < raw.count; i++) {
    const d = raw.dep[i]
    const m = raw.mag[i]
    out[i] = {
      timeMs: raw.startMs + (raw.t[i] * 1000) / raw.timeScale,
      lat: raw.lat[i] / raw.coordScale,
      lng: raw.lng[i] / raw.coordScale,
      depthKm: d === null ? NaN : d / raw.depthScale,
      mag: m === null ? NaN : m / raw.magScale,
    }
  }
  return out
}
