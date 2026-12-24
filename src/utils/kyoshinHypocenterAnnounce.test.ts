import { describe, expect, it } from 'vitest'
import {
  estimatePlaceName, hypocenterDepthRoundedKm, hypocenterPhrase, localizeEstimatePlaceName, takeConfirmedSpeech, takeNewHypocenters,
} from './kyoshinHypocenterAnnounce'
import type { HypocenterEstimate } from './kyoshinHypocenterTracker'
import type { EpicenterRegionLookup } from './epicenterRegionLookup'
import type { PlaceNameKind, PlaceNameLookup } from '../i18n/placeNames'
import { JA_SPEECH_TEXT } from './ttsText'
import { ja } from '../i18n/messages/ja'
import { en } from '../i18n/messages/en'

/** 経度 140 度より西は「西区域」、東は「東区域」、北緯 30 度より南はどこにも入らない架空の引き方 */
const LOOKUP: EpicenterRegionLookup = {
  size: 2,
  lookup: (lat, lng) => (lat < 30 ? null : lng < 140 ? '西区域' : '東区域'),
}

const est = (over: Partial<HypocenterEstimate> = {}): HypocenterEstimate => ({
  detectionId: 'e1', lat: 35.5, lng: 139.5, depthKm: 12, originMs: 0, stations: 8, rmsSec: 0.3, uncSec: 1, estimatedAtMs: 1000, ...over,
})

/** 表に載せた名前だけ訳す引き方（`has` が真の名前だけ置き換える） */
const lookup = (table: Partial<Record<PlaceNameKind, Record<string, string>>>): PlaceNameLookup =>
  Object.assign((kind: PlaceNameKind, name: string) => table[kind]?.[name] ?? name, {
    has: (kind: PlaceNameKind, name: string) => table[kind]?.[name] !== undefined,
  })

describe('推定した震源の深さの丸め', () => {
  it('正: 10 km 刻みの最も近い値にする（15 は 20、14 は 10）', () => {
    expect(hypocenterDepthRoundedKm(15)).toBe(20)
    expect(hypocenterDepthRoundedKm(14)).toBe(10)
    expect(hypocenterDepthRoundedKm(87)).toBe(90)
  })
  it('対照: 下限の 10 km より浅い推定は 10 km にする（0・4・5 のどれも「約0km」にしない）', () => {
    expect(hypocenterDepthRoundedKm(0)).toBe(10)
    expect(hypocenterDepthRoundedKm(4)).toBe(10)
    expect(hypocenterDepthRoundedKm(5)).toBe(10)
  })
  it('安全弁: ちょうど刻みの値は動かさない', () => {
    expect(hypocenterDepthRoundedKm(10)).toBe(10)
    expect(hypocenterDepthRoundedKm(40)).toBe(40)
  })
})

// 2026-12-25 ユーザー回答「震央地名にする (Recommended)」
describe('推定した震源の地名（3 つの出口が通る 1 つの関数）', () => {
  it('正: 震央地名の表で引いた名前', () => {
    expect(estimatePlaceName(est({ lng: 140.5 }), LOOKUP)).toBe('東区域')
  })
  it('対照: 表をまだ読み終えていなければ null（地名を言わない）', () => {
    expect(estimatePlaceName(est(), null)).toBeNull()
  })
  it('安全弁: どの区域にも入らなければ null（最寄りの名前で埋めない）', () => {
    expect(estimatePlaceName(est({ lat: 25 }), LOOKUP)).toBeNull()
  })
  it('画面の言語へは震央地名の表（`epi`）で引き、無ければ日本語のまま。区域名の表（`area`）は見ない', () => {
    const place = lookup({ area: { 東区域: 'East Area (subregion)' }, epi: { 西区域: 'West Region' } })
    expect(localizeEstimatePlaceName('西区域', place)).toBe('West Region')
    expect(localizeEstimatePlaceName('東区域', place)).toBe('東区域')
  })
})

describe('推定した震源の文面（2026-12-25 ユーザー回答「「推定震源、〇〇」でどう？」「深さを添える (Recommended)」）', () => {
  const withName = hypocenterPhrase(est({ depthKm: 15 }), LOOKUP)
  const noName = hypocenterPhrase(est({ depthKm: 4 }), null)

  it('正: 地名がある — カード・読み上げ・通知', () => {
    expect(withName).toEqual({ regionName: '西区域', depthKm: 20 })
    expect(ja.realtime.detection.hypocenter(withName.regionName, withName.depthKm)).toBe('推定震源、西区域・深さ約20km')
    expect(JA_SPEECH_TEXT.kyoshinHypocenterText(withName)).toBe('推定震源、西区域、深さ約20キロメートル。')
    expect(ja.alertText.kyoshinHypocenterTitle).toBe('推定震源（ベータ）')
    expect(ja.alertText.kyoshinHypocenterBody(withName.regionName, withName.depthKm)).toBe('西区域・深さ約20km')
  })
  it('対照: 地名が無い — 地名の句だけを落とす', () => {
    expect(noName).toEqual({ regionName: null, depthKm: 10 })
    expect(ja.realtime.detection.hypocenter(null, noName.depthKm)).toBe('推定震源・深さ約10km')
    expect(JA_SPEECH_TEXT.kyoshinHypocenterText(noName)).toBe('推定震源、深さ約10キロメートル。')
    expect(ja.alertText.kyoshinHypocenterBody(null, noName.depthKm)).toBe('深さ約10km')
  })
  it('安全弁: 英語の画面でも同じ形（地名あり・なし）', () => {
    expect(en.realtime.detection.hypocenter('West', 20)).toBe('Estimated hypocenter: West, depth about 20 km')
    expect(en.realtime.detection.hypocenter(null, 10)).toBe('Estimated hypocenter: depth about 10 km')
    expect(en.alertText.kyoshinHypocenterBody('West', 20)).toBe('West, depth about 20 km')
  })
})

describe('知らせるのは推定ごとに 1 回', () => {
  it('正: 初めて出た推定だけを返す', () => {
    const announced = new Set<string>()
    const a = est()
    expect(takeNewHypocenters([a], announced)).toEqual([a])
    expect(takeNewHypocenters([a], announced)).toEqual([])
    const b = est({ detectionId: 'e2', estimatedAtMs: 3000 })
    expect(takeNewHypocenters([a, b], announced)).toEqual([b])
  })
  it('対照: 出なくなった推定の記憶は捨てる（リプレイで同じ地震を再生し直すとまた知らせる）', () => {
    const announced = new Set<string>()
    const a = est()
    takeNewHypocenters([a], announced)
    takeNewHypocenters([], announced)
    expect(announced.size).toBe(0)
    expect(takeNewHypocenters([a], announced)).toEqual([a])
  })
  it('安全弁: 束の名前が同じでも、解を出した時刻が違えば別の推定（検知器を作り直して名前が振り直された）', () => {
    const announced = new Set<string>()
    takeNewHypocenters([est()], announced)
    const renamed = est({ estimatedAtMs: 99_000 })
    expect(takeNewHypocenters([renamed], announced)).toEqual([renamed])
  })
})

describe('推定した震源の読み上げは、束が確かな段に上がってから', () => {
  it('正: 確かな段の束の分を取り出し、待ちから消す', () => {
    const pending = new Map([['e0', 'A']])
    expect(takeConfirmedSpeech(pending, [{ id: 'e0', confidence: 'confirmed' }])).toEqual(['A'])
    expect(pending.size).toBe(0)
  })
  it('対照: 可能性の段の束の分は待たせたまま', () => {
    const pending = new Map([['e0', 'A']])
    expect(takeConfirmedSpeech(pending, [{ id: 'e0', confidence: 'likely' }])).toEqual([])
    expect(pending.get('e0')).toBe('A')
  })
  it('安全弁: 束が消えた分は読まずに捨てる', () => {
    const pending = new Map([['e0', 'A'], ['e1', 'B']])
    expect(takeConfirmedSpeech(pending, [{ id: 'e1', confidence: 'likely' }])).toEqual([])
    expect([...pending.keys()]).toEqual(['e1'])
  })
})
