// 揺れ検知からの震源推定が使う「深さの手がかり」の表（public/data/kyoshin-depth-prior.json）を作る。
//
//   npx tsx scripts/build-kyoshin-depth-prior.ts               # 去年までの 5 年
//   npx tsx scripts/build-kyoshin-depth-prior.ts --to=2025     # 2021〜2025 年
//
// 入力は手元の長期震源カタログ（`.cache/hypocenter-catalog/<年>.json`。`npm run build-hypocenter-catalog` が作る）。
// 配信元へは投げない。表の形と作り方は `src/utils/kyoshinDepthPrior.ts`。
// 評価台（`scripts/bench-kyoshin-hypocenter.ts`）は、この表ではなく地震の年より前の 5 年でその場で作る（先の地震を見ない）。
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { requireHypocenterCatalogDir } from './lib/hypocenterCatalogDir'
import { readCatalogEvents, type CatalogEvent } from './lib/hypocenterCatalogEvents'
import { buildDepthPriorTable, DEPTH_PRIOR_YEARS } from '../src/utils/kyoshinDepthPrior'

const OUT = 'public/data/kyoshin-depth-prior.json'

function main(): void {
  const argv = process.argv.slice(2)
  for (const a of argv) if (!/^--to=\d{4}$/.test(a)) throw new Error(`知らない引数です: ${a}（--to=年）`)
  const toArg = argv.find(a => a.startsWith('--to='))
  const to = toArg ? Number(toArg.slice(5)) : new Date().getUTCFullYear() - 1
  const from = to - DEPTH_PRIOR_YEARS + 1
  const dir = requireHypocenterCatalogDir()
  const events: CatalogEvent[] = []
  for (let y = from; y <= to; y++) {
    const ev = readCatalogEvents(dir, y)
    if (!ev) throw new Error(`長期震源カタログの ${y} 年がありません（${dir}）。npm run build-hypocenter-catalog で作ってください`)
    for (const e of ev) events.push(e)
  }
  const table = buildDepthPriorTable(events, from, to)
  const json = JSON.stringify(table)
  writeFileSync(OUT, `${json}\n`)
  const withDepth = events.filter(e => Number.isFinite(e.depthKm)).length
  console.log(`${from}〜${to} 年の地震 ${events.length} 件（深さあり ${withDepth} 件）から箱 ${Object.keys(table.bins).length} 個を ${OUT} へ書いた（${(json.length / 1024).toFixed(0)} KiB）`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (err) {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  }
}
