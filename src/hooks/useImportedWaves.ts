// 読み込んだ波形（K-NET・KiK-net・海底観測網）の生の加速度を、地図の下端の波形に出す。
//
// **再生中に、読み込んだ波形が再生の時刻のリアルタイム震度を出しているときだけ動く**（2026-12-20 ユーザー選択「K-NET に替える
// (Recommended)」。出している間は公開観測点の段の代わりになる）。出すのは揺れているとき（揺れ検知か緊急地震速報がある）で、
// 収まってからも公開観測点と同じく 60 秒は出したまま。
//
// 出す観測点の選び方は `utils/importedWaveSelection.ts`（距離の帯ごとに 1 点・手で指定した点があればそれ）。
// 単位は加速度 gal のまま（2026-12-20 ユーザー選択「加速度 gal のまま (Recommended)」）。
// 波形は端末（`utils/kyoshinImportDb.ts` の `waveforms`）から、**再生している地震の、出す観測点の分だけ**を読む。

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SiteCoords } from '../services/kyoshin'
import { prepareStationWaveform, sliceStationWaveform, type PreparedStationWaveform } from '../utils/knet/stationWaveform'
import { countImportedWaveforms, readImportedWaveform } from '../utils/kyoshinImportDb'
import { selectImportedStations, type ImportedWaveCandidate } from '../utils/importedWaveSelection'
import { kyoshinPointRegionName } from '../utils/kyoshinRegionName'
import { log } from '../utils/logger'
import type { SeismoWaveWindow } from '../utils/seismoWaveBuffer'
import { getSubRegionsCache, onSubRegionsLoaded, type SubRegion } from '../utils/subregions'
import { serverNow } from '../utils/clock'

/** 揺れが収まってから段を引っ込めるまで（ms）。公開観測点・自作地震計と同じ。 */
const LINGER_MS = 60_000

/** 途絶を見直す間隔（ms）。 */
const STALE_CHECK_MS = 2_000

export interface ImportedWaveStation {
  readonly code: string
  readonly number: number
  /** 観測点のある一次細分区域の名前（日本語。区域の外・区域の表を読めていなければ `null`）。見出しで画面の言語に訳す。 */
  readonly regionJa: string | null
  readonly lat: number
  readonly lon: number
  /** 再生の時刻に記録が無い（記録の前・後）。線を薄くし、見出しに「記録なし」を出す。 */
  readonly stale: boolean
}

export interface ImportedWaves {
  /**
   * 再生している地震に波形を保存してあるか（数え終えるまでは真として扱う）。真の間は公開観測点の段を出さない。
   * 偽になるのは、その地震を波形を保存する前の版で読み込んだとき（読み込み直すと波形が入る）。
   */
  readonly active: boolean
  /** 出すか（揺れていて、波形のある観測点を 1 点でも読めた）。 */
  readonly visible: boolean
  readonly stations: readonly ImportedWaveStation[]
  /** その観測点の加速度（gal・平均を引いたもの）。`fromMs` より前と画面の震度の時刻より後は写さない。 */
  readonly readWave: (code: string, fromMs: number | null) => SeismoWaveWindow | null
}

type Loaded =
  | { readonly kind: 'ok'; readonly wave: PreparedStationWaveform }
  /** その地震の、その観測点の波形が保存されていない */
  | { readonly kind: 'none' }
  /** 読み取りに失敗した（段は出さないが、選び直しはしない） */
  | { readonly kind: 'failed' }

function useLoadedSubRegions(): SubRegion[] | null {
  const [data, setData] = useState<SubRegion[] | null>(getSubRegionsCache)
  useEffect(() => onSubRegionsLoaded(setData), [])
  return data
}

export function useImportedWaves(params: {
  /** 動かすか（再生中で、読み込んだ波形が再生の時刻のリアルタイム震度を出している）。 */
  enabled: boolean
  /** 再生している地震（再生の時刻を記録の期間に含む、読み込んだ地震）の `importId`。無ければ `null`。 */
  importId: string | null
  /** 観測点コード（震度の並びと同じ順）。 */
  stationCodes: readonly string[] | null
  /** 観測点の座標（震度の並びと同じ順）。 */
  sites: SiteCoords
  /** 再生している地震の記録での、観測点コード → いちばん大きいリアルタイム震度。 */
  peaks: Readonly<Record<string, number>> | null
  /** 手で指定した観測点コード（空なら選び方に任せる）。 */
  manualCodes: readonly string[]
  /** 揺れているか（揺れ検知か緊急地震速報がある）。 */
  shaking: boolean
  /**
   * 画面の震度の遅れ（ms）。波形もこの分だけ遅らせて写し、地図の色と同じ時刻にそろえる
   * （再生の震度は `REPLAY_RELEASE_LAG_MS` だけ遅れて出る。→ hooks/useKyoshinRealtime.ts）。
   */
  lagMs: number
  /** 再生の時刻のずれ。変わったら余韻を落とす。 */
  replayOffsetMs: number | null
}): ImportedWaves {
  const { enabled, importId, stationCodes, sites, peaks, manualCodes, shaking, lagMs, replayOffsetMs } = params
  const subregions = useLoadedSubRegions()
  const eventId = enabled ? importId : null

  // --- その地震に波形を保存してあるか（観測点を 1 つずつ読んで空振りを重ねないよう、先に 1 回だけ数える） ---
  const [savedCount, setSavedCount] = useState<{ importId: string; count: number | 'failed' } | null>(null)
  useEffect(() => {
    if (eventId === null) return
    let cancelled = false
    countImportedWaveforms(eventId)
      .then((count) => {
        if (cancelled) return
        if (count === 0) log.info(`[imported-wave] ${eventId} は波形を保存していない（波形を保存する前の版で読み込んだ記録。読み込み直すと下部の波形に出せる）。公開観測点の段のまま`)
        setSavedCount({ importId: eventId, count })
      })
      .catch((e) => {
        if (cancelled) return
        log.warn(`[imported-wave] ${eventId} の波形の数を読めなかった（公開観測点の段のまま）`, e)
        setSavedCount({ importId: eventId, count: 'failed' })
      })
    return () => {
      cancelled = true
    }
  }, [eventId])
  const counted = savedCount !== null && savedCount.importId === eventId ? savedCount.count : null
  const hasSaved = eventId !== null && (counted === null || (typeof counted === 'number' && counted > 0))

  // --- 波形の控え（地震ごと。別の地震へ移ったら捨てる） ---
  const loadedRef = useRef(new Map<string, Loaded>())
  const loadedForRef = useRef<string | null>(null)
  // 地震が変わったときに上げる。読み取りの結果は、上げる前のものなら捨てる（前の地震の波形を新しい控えへ入れない）
  const generationRef = useRef(0)
  const [loadedVersion, setLoadedVersion] = useState(0)
  if (loadedForRef.current !== eventId) {
    loadedForRef.current = eventId
    loadedRef.current = new Map()
    generationRef.current += 1
  }

  const candidates = useMemo<ImportedWaveCandidate[]>(() => {
    if (!hasSaved || stationCodes === null || stationCodes.length !== sites.length) return []
    // その地震の記録が無い点（別の地震だけに記録がある点）は -Infinity（帯の点に選ばない・手で指定すれば出す）
    return stationCodes.map((code, i) => ({ code, lat: sites[i][0], lon: sites[i][1], peak: peaks?.[code] ?? -Infinity }))
  }, [hasSaved, stationCodes, sites, peaks])

  const selected = useMemo(
    () => selectImportedStations(candidates, (code) => loadedRef.current.get(code)?.kind !== 'none', manualCodes),
    // 波形が無いと分かった点を外して選び直すため、読み終えるたびに組み直す。地震が変わったら控えが空になるので組み直す
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [candidates, manualCodes, loadedVersion, eventId],
  )

  // 手で指定した観測点のうち、再生している地震に無いもの（コードの綴り違いを含む）は記録に残す
  useEffect(() => {
    if (manualCodes.length === 0 || candidates.length === 0) return
    const known = new Set(candidates.map((c) => c.code))
    const missing = manualCodes.filter((code) => !known.has(code))
    if (missing.length > 0) log.warn(`[imported-wave] 手で指定した観測点のうち、再生している地震の記録に無いものは出さない: ${missing.join(', ')}`)
  }, [manualCodes, candidates])

  // 選んだ観測点の波形を読む（地震の間は覚えておく）
  const loadingRef = useRef(new Set<string>())
  useEffect(() => {
    if (eventId === null) return
    const generation = generationRef.current
    for (const s of selected) {
      const key = `${eventId}\u0000${s.code}`
      if (loadedRef.current.has(s.code) || loadingRef.current.has(key)) continue
      loadingRef.current.add(key)
      readImportedWaveform(eventId, s.code)
        .then((wave): Loaded => {
          if (wave === null) {
            log.debug(`[imported-wave] ${eventId} の ${s.code} は波形を保存していない`)
            return { kind: 'none' }
          }
          return { kind: 'ok', wave: prepareStationWaveform(wave) }
        })
        .catch((e): Loaded => {
          log.warn(`[imported-wave] ${eventId} の ${s.code} の波形を読めなかった（この地震の間は段を出さない）`, e)
          return { kind: 'failed' }
        })
        .then((loaded) => {
          loadingRef.current.delete(key)
          if (generation !== generationRef.current) return
          loadedRef.current.set(s.code, loaded)
          setLoadedVersion((v) => v + 1)
        })
    }
  }, [eventId, selected])

  // --- 余韻 ---
  const [lingering, setLingering] = useState(false)
  useEffect(() => {
    setLingering(false)
  }, [replayOffsetMs, enabled])
  useEffect(() => {
    if (!enabled) return
    if (shaking) {
      setLingering(true)
      return
    }
    if (!lingering) return
    const timer = setTimeout(() => setLingering(false), LINGER_MS)
    return () => clearTimeout(timer)
  }, [enabled, shaking, lingering])

  // --- 出す観測点（波形を読み終えた点だけ） ---
  const withWave = useMemo(
    () => selected.filter((s) => loadedRef.current.get(s.code)?.kind === 'ok'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selected, loadedVersion],
  )

  // --- 途絶（画面の震度の時刻に記録が無い） ---
  const [staleCodes, setStaleCodes] = useState<ReadonlySet<string>>(new Set())
  useEffect(() => {
    if (withWave.length === 0) return
    const check = () => {
      const now = serverNow() - lagMs
      const next = new Set<string>()
      for (const s of withWave) {
        const l = loadedRef.current.get(s.code)
        if (l?.kind !== 'ok') continue
        if (now < l.wave.startMs || now >= l.wave.endMs) next.add(s.code)
      }
      setStaleCodes((prev) => (prev.size === next.size && [...next].every((c) => prev.has(c)) ? prev : next))
    }
    check()
    const timer = setInterval(check, STALE_CHECK_MS)
    return () => clearInterval(timer)
  }, [withWave, lagMs])

  const coordOf = useMemo(() => new Map(candidates.map((c) => [c.code, c])), [candidates])

  const stations = useMemo<ImportedWaveStation[]>(
    () =>
      withWave.flatMap((s) => {
        const c = coordOf.get(s.code)
        if (c === undefined) return []
        const regionJa = subregions === null ? null : kyoshinPointRegionName(c.lat, c.lon, subregions)
        return [{ code: s.code, number: s.number, regionJa, lat: c.lat, lon: c.lon, stale: staleCodes.has(s.code) }]
      }),
    [withWave, coordOf, staleCodes, subregions],
  )

  const lagRef = useRef(lagMs)
  lagRef.current = lagMs
  const readWave = useCallback((code: string, fromMs: number | null): SeismoWaveWindow | null => {
    const l = loadedRef.current.get(code)
    if (l?.kind !== 'ok') return null
    return sliceStationWaveform(l.wave, fromMs ?? -Infinity, serverNow() - lagRef.current)
  }, [])

  // 選んだ点を読み終えて 1 点も出せない（読み取りの失敗・選べる点が無い・手で指定した点がどれも無い）と分かったら、
  // 公開観測点の段へ戻す。数え終えて点を選ぶまでと、読み取りの途中は替える側に置く（公開観測点を取りに行って止める往復をしない）
  const settledEmpty = typeof counted === 'number' && counted > 0 && (
    // 候補が空なのは観測点の並びがまだ揃っていない間なので、決まったとは見なさない
    (candidates.length > 0 && selected.length === 0)
    || (selected.length > 0 && selected.every((s) => loadedRef.current.has(s.code)) && withWave.length === 0)
  )
  useEffect(() => {
    if (settledEmpty && eventId !== null) log.warn(`[imported-wave] ${eventId} の下部の波形に出せる観測点が無いので、公開観測点の段のままにする`)
  }, [settledEmpty, eventId])
  // 余韻の state 更新を待つと、第一報へのカメラ移動が波形欄の無い寸法で始まる。
  const visible = enabled && (shaking || lingering) && stations.length > 0
  return { active: enabled && hasSaved && !settledEmpty, visible, stations, readWave }
}
