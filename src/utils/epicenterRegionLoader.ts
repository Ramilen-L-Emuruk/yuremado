// 震央地名の区域の表（public/data/epicenter-regions.json）を取る。表の形と引き方は `epicenterRegionLookup.ts`。
import { fetchJsonWithTimeout } from './fetchJson'
import { epicenterRegionLookup, type EpicenterRegionLookup, type EpicenterRegionTable } from './epicenterRegionLookup'

const DATA_URL = `${import.meta.env.BASE_URL}data/epicenter-regions.json`
let inflight: Promise<EpicenterRegionLookup> | null = null

/** 表を取って引く関数を返す（初回だけ取りに行く）。失敗したら次に呼んだときに取り直す */
export function loadEpicenterRegionLookup(): Promise<EpicenterRegionLookup> {
  if (!inflight) {
    inflight = fetchJsonWithTimeout<EpicenterRegionTable>(DATA_URL, 'epicenter-regions', { trackStatus: false })
      .then(epicenterRegionLookup)
      .catch(err => {
        inflight = null
        throw err
      })
  }
  return inflight
}
