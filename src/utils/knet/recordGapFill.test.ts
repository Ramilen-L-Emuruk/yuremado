import { describe, expect, it } from 'vitest'
import { computeQuietFill, fillRecordGaps, RECORD_HEAD_SEC } from './recordGapFill'

const frames = (rows: number[][]) => rows.map(indices => ({ indices }))

describe('computeQuietFill', () => {
  it('記録の頭の枚のいちばん低い段を、その点の静かな段にする', () => {
    // 点 0 は 3 枚目から記録が始まり、頭は 5,4,6 → 4。点 1 は記録が無い
    const f = computeQuietFill(frames([[-1, -1], [-1, -1], [5, -1], [4, -1], [6, -1], [9, -1]]), 2)
    expect(f).toEqual([4, -1])
  })

  it('記録の頭より後ろの低い段は数えない（揺れの後の静まりを静かな段にしない）', () => {
    const rows = Array.from({ length: RECORD_HEAD_SEC }, () => [6])
    rows.push([2])
    expect(computeQuietFill(frames(rows), 1)).toEqual([6])
  })

  it('記録が何本かあれば、どの記録の頭も見る', () => {
    expect(computeQuietFill(frames([[7], [7], [-1], [3], [8]]), 1)).toEqual([3])
  })
})

describe('fillRecordGaps', () => {
  it('正: 記録の外（-1）の点を静かな段で埋める', () => {
    expect(fillRecordGaps([-1, 8, -1], [4, 5, -1])).toEqual([4, 8, -1])
  })

  it('対照: 全点が欠測の枚（記録の終わりの印）は埋めない', () => {
    const all = [-1, -1]
    expect(fillRecordGaps(all, [4, 5])).toBe(all)
  })

  it('安全弁: 記録のある値は書き換えず、埋めるものが無ければ同じ参照を返す', () => {
    const v = [3, 8]
    expect(fillRecordGaps(v, [4, 5])).toBe(v)
    expect(fillRecordGaps(v, null)).toBe(v)
    // 観測点集合が切り替わる途中（長さが合わない）も触らない
    const w = [-1, 8]
    expect(fillRecordGaps(w, [4])).toBe(w)
  })
})
