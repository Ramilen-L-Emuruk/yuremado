/**
 * 再生のリアルタイム震度が、いま何から来ているかの状態。
 *
 * 設定の窓の「再生中の状態」の行と、録画の道具が読む `window.__replay.kyoshin()` が同じものを見る
 * （→ docs/spec/recording-interface-spec.md）。録画の前に、取得元・読み込みの成否・観測点数・記録の期間・
 * 外した観測点・いまが記録の範囲内かを確かめるために置く。
 */
import type { LocalKyoshinLoadReport, LocalKyoshinRange } from '../services/kyoshinLocalArchiveSource'

/** 記録 1 区間（ISO 文字列。両端を含む） */
export interface KyoshinStatusRange {
  start: string
  end: string
}

export interface KyoshinStatusEvent {
  /** 発生時刻（日本時間、`YYYYMMDDHHMMSS`） */
  originTimeJst: string
  stationCount: number
  /** 外した観測点の数。読み込んだときに数えていなければ null */
  excludedStations: number | null
  start: string | null
  end: string | null
}

export interface KyoshinReplayStatus {
  /** 設定で選んでいる取得元。`imported` は「再生の揺れを読み込んだ波形だけで出す」を入れている */
  source: 'imported' | 'default'
  /** 再生中か */
  replaying: boolean
  /**
   * いま実際に使っている供給。`imported` は読み込んだ波形すべて、`archive` は収録済みの地震に紐づく波形
   * （`archiveId`）、`default` はそれ以外（ライブと、波形の無い再生）
   */
  supply: 'imported' | 'archive' | 'default'
  archiveId: string | null
  /** 手元の波形の読み込み。手元の波形を使っていなければ null。読み終える前は `loading` */
  load: 'loading' | 'found' | 'none' | 'failed' | null
  stationCount: number | null
  frameCount: number | null
  ranges: KyoshinStatusRange[]
  events: KyoshinStatusEvent[]
  /** 外した観測点の合計。数えていない波形が混じれば null */
  excludedStations: number | null
  /** 画面に出ている震度の時刻（再生の時刻から放出の遅れを引いたもの）が記録の範囲内か。手元の波形を読み終えていなければ null */
  inRange: boolean | null
  /** 再生の時刻（ISO） */
  now: string
}

const iso = (ms: number): string => new Date(ms).toISOString()

/**
 * 状態の行に出す区間を選ぶ。いまを含む区間、無ければ次に来る区間、それも無ければ最後の区間。
 * 区間が無ければ null。
 */
export function pickStatusRange(ranges: readonly LocalKyoshinRange[], dataMs: number): { range: LocalKyoshinRange; inRange: boolean } | null {
  if (ranges.length === 0) return null
  const containing = ranges.find((r) => r.startMs <= dataMs && dataMs <= r.endMs)
  if (containing) return { range: containing, inRange: true }
  const next = ranges.find((r) => r.startMs > dataMs)
  return { range: next ?? ranges[ranges.length - 1], inRange: false }
}

export function kyoshinReplayStatus(args: {
  importedOnly: boolean
  replaying: boolean
  localArchiveId: string | null
  allImportedId: string
  load: LocalKyoshinLoadReport | null
  nowMs: number
  /** 再生で震度を放出するときの遅れ（ms）。画面の震度の時刻は再生の時刻よりこれだけ前 */
  releaseLagMs: number
}): KyoshinReplayStatus {
  const { importedOnly, replaying, localArchiveId, allImportedId, load, nowMs, releaseLagMs } = args
  const supply = localArchiveId == null ? 'default' : localArchiveId === allImportedId ? 'imported' : 'archive'
  const base: KyoshinReplayStatus = {
    source: importedOnly ? 'imported' : 'default',
    replaying,
    supply,
    archiveId: supply === 'archive' ? localArchiveId : null,
    load: localArchiveId == null ? null : load == null ? 'loading' : load.kind,
    stationCount: null,
    frameCount: null,
    ranges: [],
    events: [],
    excludedStations: null,
    inRange: null,
    now: iso(nowMs),
  }
  if (localArchiveId == null || load == null || load.kind !== 'found') return base
  const events = load.events.map((e) => ({
    originTimeJst: e.originTimeJst,
    stationCount: e.stationCount,
    excludedStations: e.excludedStations,
    start: e.startMs == null ? null : iso(e.startMs),
    end: e.endMs == null ? null : iso(e.endMs),
  }))
  const excluded = load.events.length > 0 && load.events.every((e) => e.excludedStations != null)
    ? load.events.reduce((sum, e) => sum + (e.excludedStations ?? 0), 0)
    : null
  return {
    ...base,
    stationCount: load.stationCount,
    frameCount: load.frameCount,
    ranges: load.ranges.map((r) => ({ start: iso(r.startMs), end: iso(r.endMs) })),
    events,
    excludedStations: excluded,
    inRange: pickStatusRange(load.ranges, nowMs - releaseLagMs)?.inRange ?? false,
  }
}
