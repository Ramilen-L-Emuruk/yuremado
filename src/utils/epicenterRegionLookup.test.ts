import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { epicenterRegionLookup, type EpicenterRegionTable } from './epicenterRegionLookup'

const TABLE = JSON.parse(readFileSync('public/data/epicenter-regions.json', 'utf8')) as EpicenterRegionTable

describe('epicenterRegionLookup', () => {
  const l = epicenterRegionLookup(TABLE)
  it('正: 陸の地震も海の地震も、いまの震央地名を引く', () => {
    expect(l.lookup(32.45, 130.55)).toBe('熊本県熊本地方')
    expect(l.lookup(32.0, 132.0)).toBe('日向灘')
    expect(l.lookup(29.3, 129.6)).toBe('トカラ列島近海')
  })
  it('対照: 区域は世界を覆う（遠地の名前も引ける）が、地球の外の座標では null', () => {
    expect(l.lookup(0, 0)).toBe('アフリカ西部')
    expect(l.lookup(100, 0)).toBeNull()
  })
  it('安全弁: 区域が重なるときは並びで先の区域を採る', () => {
    const t: EpicenterRegionTable = {
      version: 1, source: 'test', scale: 1, names: ['先', '後'],
      regions: [[0, [0, 0, 2, 0, 2, 2, 0, 2]], [1, [1, 1, 3, 1, 3, 3, 1, 3]]],
    }
    expect(epicenterRegionLookup(t).lookup(1.5, 1.5)).toBe('先')
    expect(epicenterRegionLookup(t).lookup(2.5, 2.5)).toBe('後')
  })
  it('形が違う表は投げる', () => {
    expect(() => epicenterRegionLookup({ ...TABLE, version: 2 as 1 })).toThrow()
  })
})
