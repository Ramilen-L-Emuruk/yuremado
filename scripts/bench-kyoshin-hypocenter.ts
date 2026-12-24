/**
 * 揺れ検知からの震源推定（`src/utils/kyoshinHypocenterTracker.ts`）を、過去の窓で採点する。手元の控えだけを読み、配信元へは投げない。
 *
 * 使い方:
 *   npx tsx scripts/bench-kyoshin-hypocenter.ts [--jobs=N] [--limit=N] [--out=<窓ごとの結果の JSON>]
 *
 * 窓（どれもメインの checkout の `.cache/` の下）:
 * - 評価台 `scripts/kyoshin-bench/windows.json`（フレームは `kyoshin-bench/`）。2026-08-01 より前は門を選んだ「学習」、以後は「8月」
 * - `hypo-bench-extra/`（平常の日の秒の控え `kyoshin-quiet-days/` から切り出した窓）。2026 年は「2026年9〜10月」、2024-01 は「能登直後」
 * - `hypo-bench-fetched/`（2025-09〜2026-04 の速報の出なかった地震を取った窓。取った道具 `fetchWindows.mjs` も同じ所）
 * 速報（EEW）が出たかの札は、各置き場の `eew-labels.json`（評価台のぶんは `hypo-research/results/eew-labels.json`）。DMDATA の控えから作った。
 *
 * 数えるもの:
 * - **当たり**: 震源リストにある地震の窓のうち、速報が出なかったもの（札で covered かつ eew でない）。その地震の束
 *   （震源から規模に応じた距離の中で、地震の 3 秒前以降にできた最初の束）が初めて門を通ったときの推定で、
 *   本当の震央から 150 km 以内の観測点すべての S 波の届く時刻の差が 3 秒以内なら当たり。震央 30 km・発生時刻 3 秒も並べる
 * - **空振り**: すべての窓のすべての束について、初めて門を通った推定が、震源リストのどの地震（60 km・10 秒）にも当てはまらないもの
 *
 * 選ぶのに使っていない普段の窓（8月・2026年9〜10月・取得）の合計が、門の当たりの割合の根拠になる（docs/spec/kyoshin-detection-v3-design.md）。
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { cacheDir } from './lib/cacheDir.mjs'
import { readCatalogEvents, type CatalogEvent } from './lib/hypocenterCatalogEvents'
import { createEnsembleTracker } from '../src/utils/kyoshinEnsembleTracker'
import { createEnsembleDetector } from '../src/utils/kyoshinEnsembleDetector'
import { createHypocenterTracker, type HypoStep } from '../src/utils/kyoshinHypocenterTracker'
import { HYPO_ORIGIN_BIAS_SEC, type DepthPriorLookup } from '../src/utils/kyoshinHypocenter'
import { buildDepthPriorTable, depthPriorLookup, DEPTH_PRIOR_YEARS } from '../src/utils/kyoshinDepthPrior'
import { travelTimeSec, TT_MAX_DISTANCE_KM } from '../src/utils/travelTime'
import { haversineKm } from '../src/utils/geo'
import type { QuietTables } from '../src/utils/kyoshinQuietTables'

/** フレームの時刻は日本時間の数字を UTC として読んだもの。震源リストは UTC */
const JST_MS = 9 * 3600_000
/** 当たりとみなす S 波の差（秒）と、それを見る観測点の範囲（本当の震央から km） */
const HIT_S_SEC = 3
const HIT_RADIUS_KM = 150
/** 空振りの判定: 震源リストの地震とこの距離・時刻の中なら当てはまる */
const MATCH_KM = 60
const MATCH_SEC = 10

interface WQuake { time: string; name: string; lat: number; lng: number; mag: number; depth: number; maxScale: number }
interface WindowDef { label: string; start: string; seconds: number; category: string; quakes: WQuake[] }
interface Frame { ms: number; indices: number[]; cfg: string }
interface Label { covered: boolean; eew: boolean }

interface Job { w: WindowDef; frameDir: string; set: string }

interface FirstPass { atSec: number; lat: number; lng: number; depthKm: number; originSec: number; n: number; rmsSec: number; uncSec: number; matched: boolean }
interface WindowResult {
  label: string
  set: string
  category: string
  reason: string | null
  dets: number
  /** 門を通った束ごとの最初の推定 */
  shown: FirstPass[]
  /** 震源リストの地震の窓だけ: その地震の束を見つけたか・初めて門を通った推定の採点 */
  quake: null | { name: string; mag: number; found: boolean; pass: null | (FirstPass & { sErrSec: number; epiKm: number; dtSec: number; delaySec: number; visibleSec: number }) }
}

// ------------------------------------------------------------
// 窓を 1 本測る（並列の係の中でも呼ぶ）
// ------------------------------------------------------------

const catalogCache = new Map<number, CatalogEvent[]>()
function catalogYear(year: number): CatalogEvent[] {
  let c = catalogCache.get(year)
  if (!c) {
    c = readCatalogEvents(cacheDir('hypocenter-catalog'), year) ?? []
    catalogCache.set(year, c)
  }
  return c
}

const priorCache = new Map<number, DepthPriorLookup>()
/** 地震の年より前の 5 年で作った深さの手がかり（先の地震を見ない） */
function priorFor(year: number): DepthPriorLookup {
  let p = priorCache.get(year)
  if (!p) {
    const events: CatalogEvent[] = []
    for (let y = year - DEPTH_PRIOR_YEARS; y < year; y++) for (const e of catalogYear(y)) events.push(e)
    p = depthPriorLookup(buildDepthPriorTable(events, year - DEPTH_PRIOR_YEARS, year - 1))
    priorCache.set(year, p)
  }
  return p
}

/** "YYYY/MM/DD hh:mm:ss"（日本時間）→ フレームと同じ尺度のミリ秒 */
function frameMsOf(s: string): number {
  const m = s.match(/(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})/)
  if (!m) throw new Error(`時刻が読めません: ${s}`)
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
}

/** 窓の地震（分の精度）に当たる震源リストの地震 */
function truthFor(q: WQuake): (CatalogEvent & { frameMs: number }) | null {
  const real0 = frameMsOf(q.time) - JST_MS
  let best: CatalogEvent | null = null
  let bestScore = Infinity
  for (const c of catalogYear(new Date(real0).getUTCFullYear())) {
    const dt = c.timeMs - real0
    if (dt < -5_000 || dt > 65_000) continue
    const km = haversineKm(c.lat, c.lng, q.lat, q.lng)
    if (km > 40) continue
    const dm = Number.isFinite(c.mag) && Number.isFinite(q.mag) ? Math.abs(c.mag - q.mag) : 1
    const score = km / 10 + dm * 2
    if (score < bestScore) { bestScore = score; best = c }
  }
  return best ? { ...best, frameMs: best.timeMs + JST_MS } : null
}

function catalogMatch(originFrameMs: number, lat: number, lng: number): boolean {
  const real = originFrameMs - JST_MS
  const y = new Date(real).getUTCFullYear()
  for (const c of catalogYear(y)) {
    if (Math.abs(c.timeMs - real) > MATCH_SEC * 1000) continue
    if (haversineKm(c.lat, c.lng, lat, lng) <= MATCH_KM) return true
  }
  return false
}

/** その地震の束を探す範囲（km）。規模と深さで広げる */
function relatedKm(depth: number, mag: number): number {
  return depth >= 100 ? 800 : mag >= 6 ? 2000 : mag >= 5 ? 500 : mag >= 4 ? 250 : mag >= 3 ? 150 : 100
}

const sitesCache = new Map<string, [number, number][]>()
function sitesOf(dir: string, cfg: string): [number, number][] | null {
  const k = `${dir}|${cfg}`
  if (sitesCache.has(k)) return sitesCache.get(k)!
  const p = `${dir}/sites_${cfg}.json`
  if (!existsSync(p)) return null
  const s = JSON.parse(readFileSync(p, 'utf8')) as [number, number][]
  sitesCache.set(k, s)
  return s
}

function measureWindow(job: Job, tables: QuietTables): WindowResult {
  const { w, frameDir, set } = job
  const res: WindowResult = { label: w.label, set, category: w.category, reason: null, dets: 0, shown: [], quake: null }
  const p = `${frameDir}/${w.label}.json`
  if (!existsSync(p)) { res.reason = 'フレームが無い'; return res }
  const frames = (JSON.parse(readFileSync(p, 'utf8')) as Frame[]).filter(f => f && Array.isArray(f.indices)).sort((a, b) => a.ms - b.ms)
  if (frames.length < 30) { res.reason = 'フレームが 30 秒に足りない'; return res }
  const st = sitesOf(frameDir, frames[0].cfg)
  if (!st) { res.reason = '観測点の並びが無い'; return res }
  const t0 = frames[0].ms
  const year = Number(w.start.slice(0, 4))

  const q = ['catalog', 'positive', 'major'].includes(w.category) ? w.quakes[0] : undefined
  const truth = q ? truthFor(q) : null
  const truthDepth = truth && Number.isFinite(truth.depthKm) ? truth.depthKm : 10
  const truthOriginSec = truth ? (truth.frameMs - t0) / 1000 : NaN
  const relKm = truth ? relatedKm(truthDepth, truth.mag) : 0
  if (q) res.quake = { name: q.name, mag: q.mag, found: false, pass: null }
  if (q && !truth) res.reason = '震源リストに当たる地震が無い'

  const ens = createEnsembleTracker(st, createEnsembleDetector(st, tables))
  const hypo = createHypocenterTracker(st, priorFor(year))
  const created = new Map<string, { sec: number; epi: [number, number] }>()
  const firstPass = new Map<string, FirstPass>()
  let quakeDetId: string | null = null
  /** 束ごとに、推定を画面へ出していた秒数（窓の終わりで打ち切り） */
  const visibleSec = new Map<string, number>()
  const onStep = (s: HypoStep): void => {
    if (!s.passed || firstPass.has(s.detectionId)) return
    const originSec = s.solution.originSec - t0 / 1000 - HYPO_ORIGIN_BIAS_SEC
    firstPass.set(s.detectionId, {
      atSec: (s.atMs - t0) / 1000, lat: s.solution.lat, lng: s.solution.lng, depthKm: s.solution.depthKm, originSec,
      n: s.solution.n, rmsSec: s.solution.rmsSec, uncSec: s.solution.uncSec,
      matched: catalogMatch(t0 + originSec * 1000, s.solution.lat, s.solution.lng),
    })
  }
  for (const f of frames) {
    const values = Int8Array.from(f.indices)
    const dets = ens.push({ ms: f.ms, values })
    const tSec = (f.ms - t0) / 1000
    for (const d of dets) {
      if (created.has(d.id)) continue
      created.set(d.id, { sec: tSec, epi: d.epicenter })
      if (truth && quakeDetId === null && tSec >= truthOriginSec - 3 && haversineKm(d.epicenter[0], d.epicenter[1], truth.lat, truth.lng) <= relKm) quakeDetId = d.id
    }
    for (const e of hypo.push({ ms: f.ms, values }, dets, onStep)) visibleSec.set(e.detectionId, (visibleSec.get(e.detectionId) ?? 0) + 1)
  }
  res.dets = created.size
  res.shown = [...firstPass.values()]
  if (res.quake && truth && quakeDetId !== null) {
    res.quake.found = true
    const fp = firstPass.get(quakeDetId)
    if (fp) {
      let sErr = 0
      for (const [la, lo] of st) {
        const dT = haversineKm(la, lo, truth.lat, truth.lng)
        if (dT > HIT_RADIUS_KM) continue
        const ta = truthOriginSec + travelTimeSec('S', dT, truthDepth)
        const dE = haversineKm(la, lo, fp.lat, fp.lng)
        const te = dE > TT_MAX_DISTANCE_KM ? NaN : fp.originSec + travelTimeSec('S', dE, fp.depthKm)
        if (Number.isFinite(ta) && Number.isFinite(te)) sErr = Math.max(sErr, Math.abs(ta - te))
      }
      res.quake.pass = {
        ...fp, sErrSec: sErr, epiKm: haversineKm(fp.lat, fp.lng, truth.lat, truth.lng), dtSec: fp.originSec - truthOriginSec, delaySec: fp.atSec - truthOriginSec,
        visibleSec: visibleSec.get(quakeDetId) ?? 0,
      }
    }
  }
  return res
}

// ------------------------------------------------------------
// 窓を集める・並列に流す
// ------------------------------------------------------------

function readJson<T>(path: string): T {
  if (!existsSync(path)) throw new Error(`${path} がありません`)
  return JSON.parse(readFileSync(path, 'utf8')) as T
}

interface Collected { jobs: Job[]; labels: Map<string, Label> }

/** 窓と速報の札を集める。札に無い窓は「速報の有無が分からない」ので当たりの数から外す */
function collect(): Collected {
  const jobs: Job[] = []
  const labels = new Map<string, Label>()
  const add = (rec: Record<string, Label>) => { for (const [k, v] of Object.entries(rec)) labels.set(k, v) }
  const benchDir = cacheDir('kyoshin-bench')
  for (const w of readJson<{ windows: WindowDef[] }>('scripts/kyoshin-bench/windows.json').windows) {
    jobs.push({ w, frameDir: benchDir, set: w.start < '20260801' ? '学習(5〜7月)' : '8月' })
  }
  add(readJson(`${cacheDir('hypo-research')}/results/eew-labels.json`))
  const extraDir = cacheDir('hypo-bench-extra')
  for (const w of readJson<{ windows: WindowDef[] }>(`${extraDir}/windows.json`).windows) {
    const set = w.label.startsWith('ex-2026') ? '2026年9〜10月' : w.label.startsWith('ex-202401') ? '能登直後(2024-01)' : 'その他の平常の日'
    jobs.push({ w, frameDir: extraDir, set })
  }
  add(readJson(`${extraDir}/eew-labels.json`))
  const fetchedDir = cacheDir('hypo-bench-fetched')
  for (const w of readJson<{ windows: WindowDef[] }>(`${fetchedDir}/windows.json`).windows) jobs.push({ w, frameDir: fetchedDir, set: '取得(2025-09〜2026-04)' })
  add(readJson(`${fetchedDir}/eew-labels.json`))
  return { jobs, labels }
}

interface WorkerInit { tables: QuietTables }

function runWorker(): void {
  const port = parentPort
  if (!port) throw new Error('並列の係として起動されていません')
  const { tables } = workerData as WorkerInit
  port.on('message', (m: { i: number; job: Job } | null) => {
    if (m === null) { port.close(); return }
    port.postMessage({ i: m.i, result: measureWindow(m.job, tables) })
  })
}

async function measureAll(jobs: Job[], tables: QuietTables, n: number, onDone: () => void): Promise<WindowResult[]> {
  const out: WindowResult[] = new Array(jobs.length)
  if (n <= 1) {
    jobs.forEach((j, i) => { out[i] = measureWindow(j, tables); onDone() })
    return out
  }
  let next = 0
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, (_, k) => new Promise<void>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { tables } satisfies WorkerInit })
    const give = (): void => {
      if (next >= jobs.length) { worker.postMessage(null); return }
      const i = next++
      worker.postMessage({ i, job: jobs[i] })
    }
    worker.on('message', (m: { i: number; result: WindowResult }) => { out[m.i] = m.result; onDone(); give() })
    worker.on('error', reject)
    worker.on('exit', code => (code === 0 ? resolve() : reject(new Error(`並列の係 ${k} が終了コード ${code} で止まりました`))))
    give()
  })))
  const missing = out.findIndex(r => r === undefined)
  if (missing !== -1) throw new Error(`窓 ${jobs[missing].w.label} の結果が並列の係から返っていません`)
  return out
}

// ------------------------------------------------------------
// 集計
// ------------------------------------------------------------

/** Wilson の 95% 下限 */
function wilsonLower(hit: number, n: number): number {
  if (n === 0) return 0
  const z = 1.96
  const p = hit / n
  return (p + (z * z) / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n)
}

function scoreRows(rows: WindowResult[]) {
  let shown = 0, hitS = 0, hitEpi = 0, found = 0, neverVisible = 0
  const delays: number[] = []
  const visible: number[] = []
  for (const r of rows) {
    if (r.quake?.found) found++
    const p = r.quake?.pass
    if (!p) continue
    shown++
    if (p.sErrSec <= HIT_S_SEC) hitS++
    if (p.epiKm <= 30 && Math.abs(p.dtSec) <= 3) hitEpi++
    delays.push(p.delaySec)
    visible.push(p.visibleSec)
    if (p.visibleSec === 0) neverVisible++
  }
  delays.sort((a, b) => a - b)
  visible.sort((a, b) => a - b)
  const pct = (a: number, b: number) => (b ? +((100 * a) / b).toFixed(1) : null)
  return {
    窓: rows.length,
    束あり: found,
    出せた: shown,
    '出せた%': pct(shown, rows.length),
    'S波±3秒%': pct(hitS, shown),
    '下限95%': shown ? +(100 * wilsonLower(hitS, shown)).toFixed(1) : null,
    '震央30km時刻3秒%': pct(hitEpi, shown),
    出すまで中央秒: delays.length ? +delays[delays.length >> 1].toFixed(1) : null,
    // 門を通ってから、S 波の円が検知の広がりを越えて消すまで（窓の終わりで打ち切り）。0 は門を通った秒に既に越えていたもの
    出していた中央秒: visible.length ? visible[visible.length >> 1] : null,
    すぐ消えた: neverVisible,
  }
}

function defaultJobs(): number {
  return Math.max(1, availableParallelism())
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const opt = (name: string) => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3)
  for (const a of argv) if (!/^--(jobs|limit|out)=/.test(a)) throw new Error(`知らない引数です: ${a}（--jobs=N・--limit=N・--out=<ファイル>）`)
  const jobsArg = opt('jobs')
  const nJobs = jobsArg === undefined ? defaultJobs() : Number(jobsArg)
  if (!Number.isInteger(nJobs) || nJobs < 1) throw new Error(`--jobs は 1 以上の整数です: ${jobsArg}`)
  const tables = readJson<QuietTables>('public/data/kyoshin-quiet-tables.json')
  const { jobs, labels } = collect()
  const limit = opt('limit') === undefined ? jobs.length : Number(opt('limit'))
  const todo = jobs.slice(0, limit)
  console.log(`窓 ${todo.length} 本・並列の係 ${nJobs}（論理 CPU ${availableParallelism()}）`)
  const started = Date.now()
  let done = 0
  const rows = await measureAll(todo, tables, nJobs, () => { if (++done % 100 === 0) console.error(`進み具合 ${done}/${todo.length}`) })
  console.log(`かかった時間 ${((Date.now() - started) / 1000).toFixed(1)} 秒`)
  const out = opt('out')
  if (out) writeFileSync(out, JSON.stringify(rows))

  const reasons: Record<string, number> = {}
  for (const r of rows) if (r.reason) reasons[r.reason] = (reasons[r.reason] ?? 0) + 1
  if (Object.keys(reasons).length) console.log('測れなかった窓', reasons)

  const noEew = (r: WindowResult) => r.quake !== null && r.reason === null && labels.get(r.label)?.covered === true && labels.get(r.label)?.eew === false
  const sets = ['学習(5〜7月)', '8月', '2026年9〜10月', '取得(2025-09〜2026-04)', '能登直後(2024-01)']
  const table: Record<string, ReturnType<typeof scoreRows>> = {}
  for (const s of sets) table[s] = scoreRows(rows.filter(r => r.set === s && noEew(r)))
  const held = ['8月', '2026年9〜10月', '取得(2025-09〜2026-04)']
  table['選ぶのに使っていない普段の窓（合計）'] = scoreRows(rows.filter(r => held.includes(r.set) && noEew(r)))
  console.log('\n当たり（震源リストの地震で速報が出なかった窓。初めて門を通った推定）')
  console.table(table)

  const fal: Record<string, { 窓: number; 束: number; 出した: number; 当てはまらない: number; '%': number | null }> = {}
  for (const r of rows) {
    const k = `${r.set === '能登直後(2024-01)' ? '能登直後' : '普段'}・${r.category}`
    const c = (fal[k] ??= { 窓: 0, 束: 0, 出した: 0, 当てはまらない: 0, '%': null })
    c.窓++
    c.束 += r.dets
    c.出した += r.shown.length
    c.当てはまらない += r.shown.filter(s => !s.matched).length
  }
  for (const c of Object.values(fal)) c['%'] = c.出した ? +((100 * c.当てはまらない) / c.出した).toFixed(1) : null
  console.log(`\n空振り（すべての束。初めて門を通った推定が震源リストの地震〔${MATCH_KM} km・${MATCH_SEC} 秒〕に当てはまらない）`)
  console.table(fal)
}

if (isMainThread) {
  main().catch(err => { console.error(err); process.exit(1) })
} else {
  runWorker()
}
