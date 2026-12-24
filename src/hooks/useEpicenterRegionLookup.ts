import { useEffect, useState } from 'react'
import type { EpicenterRegionLookup } from '../utils/epicenterRegionLookup'
import { loadEpicenterRegionLookup } from '../utils/epicenterRegionLoader'
import { log } from '../utils/logger'

/**
 * 震央地名の区域の表を、`enabled` が真になってから取りに行って返す（読み終えるまでと、取れなかったときは null）。
 * 使うのは揺れ検知から推定した震源（開発者タブのベータ）の地名だけなので、ベータを切っている間は取りに行かない。
 * 取得は `loadEpicenterRegionLookup` が 1 本にまとめるので、何か所から呼んでも 1 回しか取らない。
 */
export function useEpicenterRegionLookup(enabled: boolean): EpicenterRegionLookup | null {
  const [lookup, setLookup] = useState<EpicenterRegionLookup | null>(null)
  /** 取れなかった回数。増えると取り直す（`RETRY_MS` おき） */
  const [failures, setFailures] = useState(0)
  useEffect(() => {
    if (!enabled || lookup) return
    let alive = true
    let retry: ReturnType<typeof setTimeout> | null = null
    loadEpicenterRegionLookup().then(
      (l) => { if (alive) setLookup(l) },
      (err: unknown) => {
        log.warn('[kyoshin] 震央地名の区域の表を読めず、推定した震源を地名なしで出す（間を置いて取り直す）', err)
        if (alive) retry = setTimeout(() => setFailures(n => n + 1), RETRY_MS)
      },
    )
    return () => {
      alive = false
      if (retry) clearTimeout(retry)
    }
  }, [enabled, lookup, failures])
  return lookup
}

/** 取れなかったときに取り直すまでの間（ミリ秒） */
const RETRY_MS = 30_000
