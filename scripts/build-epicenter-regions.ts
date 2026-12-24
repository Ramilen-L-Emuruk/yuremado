// 震央地名の区域（0Quake/JMA_Region の `震央地名.geojson`・CC0）を軽くして、アプリが座標から震央地名を引く表
// （public/data/epicenter-regions.json）を作る。読むのは揺れ検知から推定した震源の名前（`src/utils/epicenterRegionLookup.ts`）。
//
//   npx tsx scripts/build-epicenter-regions.ts
//
// 区域データは長期震源カタログの生成と同じ控え（`.cache/hypocenter-cache/epicenter-region-<版>.geojson`）を読む。
// 控えが無ければ止まる（`--fetch` を付けたときだけ GitHub から 1 件取る）。版は `build-epicenter-accents.ts` の `SOURCE_REVISION`。
//
// 軽くし方: 座標を 0.001 度（約 100 m）に丸め、丸めて同じになった続きの頂点を落とす。区域の並び（重なったときに先を採る順）は変えない。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cacheDir } from './lib/cacheDir.mjs'
import { buildEpicenterRegionIndex } from './lib/epicenterRegion'
import { SOURCE_REVISION, SOURCE_URL } from './build-epicenter-accents'
import { epicenterRegionLookup, type EpicenterRegionTable } from '../src/utils/epicenterRegionLookup'

const OUT = 'public/data/epicenter-regions.json'
const SCALE = 1000

interface Feature { properties: { name: string }; geometry: { type: 'Polygon' | 'MultiPolygon'; coordinates: number[][][] | number[][][][] } }

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  for (const a of argv) if (a !== '--fetch') throw new Error(`知らない引数です: ${a}（--fetch）`)
  const cache = join(cacheDir('hypocenter-cache'), `epicenter-region-${SOURCE_REVISION.slice(0, 12)}.geojson`)
  if (!existsSync(cache)) {
    if (!argv.includes('--fetch')) throw new Error(`震央地名の区域の控えがありません（${cache}）。--fetch を付けると ${SOURCE_URL} を 1 件取ります`)
    const res = await fetch(SOURCE_URL)
    if (!res.ok) throw new Error(`震央地名の区域を取得できません: HTTP ${res.status}`)
    const text = await res.text()
    buildEpicenterRegionIndex(JSON.parse(text))
    writeFileSync(cache, text)
  }
  const geojson = JSON.parse(readFileSync(cache, 'utf8')) as { features: Feature[] }
  const original = buildEpicenterRegionIndex(geojson)
  const names: string[] = []
  const regions: EpicenterRegionTable['regions'] = []
  for (const f of geojson.features) {
    const polys = (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates) as number[][][][]
    const rings: number[][] = []
    for (const poly of polys) for (const ring of poly) {
      const flat: number[] = []
      for (const [lng, lat] of ring) {
        const x = Math.round(lng * SCALE), y = Math.round(lat * SCALE)
        if (flat.length >= 2 && flat[flat.length - 2] === x && flat[flat.length - 1] === y) continue
        flat.push(x, y)
      }
      if (flat.length >= 6) rings.push(flat)
    }
    let idx = names.indexOf(f.properties.name)
    if (idx < 0) { idx = names.length; names.push(f.properties.name) }
    regions.push([idx, ...rings])
  }
  const table: EpicenterRegionTable = { version: 1, source: `0Quake/JMA_Region@${SOURCE_REVISION.slice(0, 12)}`, scale: SCALE, names, regions }
  // **丸めた表で引いた名前が、元の区域で引いた名前と食い違う点を数える。** 0.05 度の格子で日本の周りを当て、食い違いが多ければ止まる
  const lookup = epicenterRegionLookup(table)
  let total = 0, diff = 0
  for (let lat = 20; lat <= 46; lat += 0.05) for (let lng = 122; lng <= 150; lng += 0.05) {
    const a = original.lookup(lat, lng)
    if (a === null) continue
    total++
    if (lookup.lookup(lat, lng) !== a) diff++
  }
  if (diff / Math.max(1, total) > 0.002) throw new Error(`丸めた表で名前が食い違う点が多すぎます（${diff}/${total}）`)
  const json = JSON.stringify(table)
  writeFileSync(OUT, `${json}\n`)
  console.log(`区域 ${regions.length}・名前 ${names.length} を ${OUT} へ書いた（${(json.length / 1024).toFixed(0)} KiB・格子 ${total} 点のうち名前が食い違う点 ${diff}）`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
