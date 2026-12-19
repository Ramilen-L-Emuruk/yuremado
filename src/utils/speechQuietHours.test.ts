import { describe, expect, it } from 'vitest'
import { isSpeechQuietAt, nextSpeechQuietBoundary, speechActiveAt } from './speechQuietHours'
import { ALL_WEEKDAYS } from './timeSignal'

const at = (h: number, m: number, day = 16) => new Date(2026, 11, day, h, m, 0, 0).getTime()
const night = { ttsQuietEnabled: true, ttsQuietStartMin: 22 * 60, ttsQuietEndMin: 7 * 60, ttsQuietDays: ALL_WEEKDAYS }

describe('isSpeechQuietAt', () => {
  it('正: 日をまたぐ時間帯の中は止める（始まりを含む）', () => {
    expect(isSpeechQuietAt(at(22, 0), night)).toBe(true)
    expect(isSpeechQuietAt(at(3, 30), night)).toBe(true)
  })
  it('対照: 終わりの時刻と時間帯の外は止めない', () => {
    expect(isSpeechQuietAt(at(7, 0), night)).toBe(false)
    expect(isSpeechQuietAt(at(21, 59), night)).toBe(false)
  })
  it('安全弁: 切っていれば時間帯の中でも止めない・始まりと終わりが同じなら空', () => {
    expect(isSpeechQuietAt(at(23, 0), { ...night, ttsQuietEnabled: false })).toBe(false)
    expect(isSpeechQuietAt(at(23, 0), { ...night, ttsQuietEndMin: 22 * 60 })).toBe(false)
  })
})

describe('speechActiveAt', () => {
  it('読み上げが入で時間帯の外だけ読む', () => {
    expect(speechActiveAt(at(12, 0), { ...night, ttsEnabled: true })).toBe(true)
    expect(speechActiveAt(at(23, 0), { ...night, ttsEnabled: true })).toBe(false)
    expect(speechActiveAt(at(12, 0), { ...night, ttsEnabled: false })).toBe(false)
  })
})

describe('nextSpeechQuietBoundary', () => {
  it('時間帯の外からは次の始まり、中からは次の終わりを返す', () => {
    expect(nextSpeechQuietBoundary(at(12, 0), night)).toBe(at(22, 0))
    expect(nextSpeechQuietBoundary(at(23, 0), night)).toBe(at(7, 0, 17))
    expect(nextSpeechQuietBoundary(at(3, 0), night)).toBe(at(7, 0))
  })
  it('境ちょうどの時刻からは、その次の境を返す', () => {
    expect(nextSpeechQuietBoundary(at(22, 0), night)).toBe(at(7, 0, 17))
  })
  it('曜日を 1 つも選んでいなければ境は無く、時間帯にも入らない', () => {
    expect(nextSpeechQuietBoundary(at(12, 0), { ...night, ttsQuietDays: 0 })).toBeNull()
    expect(isSpeechQuietAt(at(23, 0), { ...night, ttsQuietDays: 0 })).toBe(false)
  })
  it('切っている・空の時間帯なら境は無い', () => {
    expect(nextSpeechQuietBoundary(at(12, 0), { ...night, ttsQuietEnabled: false })).toBeNull()
    expect(nextSpeechQuietBoundary(at(12, 0), { ...night, ttsQuietEndMin: 22 * 60 })).toBeNull()
  })
})
