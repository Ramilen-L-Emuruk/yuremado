import { useEffect, useRef } from 'react'
// 印の位置の入れ直しは、位置の文字列が変わったときだけ（下の `signature`）
import type { GeoJSONSource } from 'maplibre-gl'
import type { FeatureCollection, Point } from 'geojson'
import { useMapGL } from './mapGLContext'
import { addOrderedLayer } from './gl/layerOrder'
import { log } from '../../utils/logger'

// 揺れ検知から推定した震源の印（開発者タブのベータ。`utils/kyoshinHypocenterTracker.ts`）。
//
// **速報の震源（×・点滅）と形で分ける。** 中抜きの輪を点滅させずに置き、薄くする（2026-12-24 ユーザー原文
// 「もちろん予測の表示時は薄く書くとか区別はする前提です。」。形・色・薄さは案）。色は速報の×と同じ赤にして、
// 「震源の印」であることは揃える。

const SRC = 'kyoshin-hypocenter'
const LYR = 'kyoshin-hypocenter'
const RING_COLOR = 'rgb(255,34,34)'
const RING_RADIUS_PX = 9
/**
 * 設定の濃さが既定の 0.5 のときの、リアルタイム震度モードの不透明度とそれ以外のモードの不透明度（速報の×の 1 と 0.4 に 0.6 を掛けた値）。
 * 輪は細いので円より少し濃くしてある。設定の濃さに比例させ、1 で頭打ち
 */
const RING_OPACITY = { full: 0.6, dimmed: 0.24 } as const

const EMPTY_FC: FeatureCollection<Point> = { type: 'FeatureCollection', features: [] }

interface Props {
  /** 推定した震源（`detectionId` は束の id）。印は震央に置く */
  points: readonly { detectionId: string; lat: number; lng: number }[]
  iconScale: number
  fullOpacity: boolean
  /** 濃さ（設定 `kyoshinHypocenterOpacity`。0.5 で `RING_OPACITY` のとおり、1 で速報の×と同じ濃さ） */
  opacity: number
}

export function KyoshinHypocenterGL({ points, iconScale, fullOpacity, opacity }: Props) {
  const map = useMapGL()
  const addedRef = useRef(false)

  useEffect(() => {
    if (!map) return
    try {
      map.addSource(SRC, { type: 'geojson', data: EMPTY_FC })
      addOrderedLayer(map, {
        id: LYR,
        type: 'circle',
        source: SRC,
        paint: {
          'circle-radius': RING_RADIUS_PX,
          // 点・バッジと同じく、傾けても画面に正対した大きさで描く（`KyoshinMaxEffectGL` と同じ理由）
          'circle-pitch-scale': 'viewport',
          'circle-color': 'rgba(0,0,0,0)',
          'circle-stroke-color': RING_COLOR,
          'circle-stroke-width': 2.5,
          'circle-stroke-opacity': RING_OPACITY.full,
        },
      })
      addedRef.current = true
    } catch (err) {
      log.error('[KyoshinHypocenterGL] 推定した震源の印のレイヤーを足せなかった', err)
    }
    return () => {
      addedRef.current = false
      if (map.getLayer(LYR)) map.removeLayer(LYR)
      if (map.getSource(SRC)) map.removeSource(SRC)
    }
  }, [map])

  // 円は 100ms ごとに作り直されて届くので、印の位置が変わったときだけ入れ直す
  const signature = points.map(p => `${p.detectionId}@${p.lat},${p.lng}`).join('|')
  const pointsRef = useRef(points)
  pointsRef.current = points
  useEffect(() => {
    if (!map || !addedRef.current) return
    const src = map.getSource(SRC) as GeoJSONSource | undefined
    src?.setData({
      type: 'FeatureCollection',
      features: pointsRef.current.map(p => ({ type: 'Feature', properties: { id: p.detectionId }, geometry: { type: 'Point', coordinates: [p.lng, p.lat] } })),
    })
  }, [map, signature])

  useEffect(() => {
    if (!map || !addedRef.current || !map.getLayer(LYR)) return
    map.setPaintProperty(LYR, 'circle-radius', RING_RADIUS_PX * iconScale)
    // 円と同じく設定の濃さに比例させる（既定の 0.5 で `RING_OPACITY`、1 で速報の× と同じ 1・0.4）
    const k = opacity / 0.5
    map.setPaintProperty(LYR, 'circle-stroke-opacity', Math.min(1, (fullOpacity ? RING_OPACITY.full : RING_OPACITY.dimmed) * k))
  }, [map, iconScale, fullOpacity, opacity])

  return null
}
