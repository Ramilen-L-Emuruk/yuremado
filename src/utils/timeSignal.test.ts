import { describe, expect, it } from 'vitest'
import {
  TIME_SIGNAL_SOUND_SHAPE, TIME_SIGNAL_SPEECH_GAP_SEC,
  ALL_WEEKDAYS, ensureWeekdayMask, isInQuietHours, minuteToTimeValue, nextSignalAt, speechStartOffsetSec, japaneseClockText, timeSignalSpeechText, timeValueToMinute,
} from './timeSignal'
import { jaSpeech } from '../i18n/speechWords'

// 日時は現地時刻で組む（境も現地時刻で決まるので、CI の時間帯によらず同じに通る）
const at = (h: number, m: number, s = 0, ms = 0) => new Date(2026, 10, 4, h, m, s, ms).getTime()

describe('nextSignalAt', () => {
  it('毎正時なら次の正時', () => {
    expect(nextSignalAt(at(15, 12, 34), 60)).toBe(at(16, 0))
  })
  it('15 分ごとなら次の 15 分の刻み', () => {
    expect(nextSignalAt(at(15, 12, 34), 15)).toBe(at(15, 15))
    expect(nextSignalAt(at(15, 59, 59, 999), 15)).toBe(at(16, 0))
  })
  it('ちょうど境の時刻なら、その境ではなく次の境（鳴らしたばかりの境を選び直さない）', () => {
    expect(nextSignalAt(at(15, 30), 30)).toBe(at(16, 0))
    expect(nextSignalAt(at(15, 30), 5)).toBe(at(15, 35))
  })
  it('境の 1ms 前なら、その境', () => {
    expect(nextSignalAt(at(15, 29, 59, 999), 30)).toBe(at(15, 30))
  })
  it('日をまたぐ', () => {
    expect(nextSignalAt(at(23, 58), 10)).toBe(new Date(2026, 10, 5, 0, 0).getTime())
  })
})

describe('isInQuietHours', () => {
  const start = 22 * 60
  const end = 7 * 60
  const all = ALL_WEEKDAYS
  it('日をまたぐ時間帯: 始まりは含み、終わりは含まない', () => {
    expect(isInQuietHours(at(22, 0), start, end, all)).toBe(true)
    expect(isInQuietHours(at(3, 0), start, end, all)).toBe(true)
    expect(isInQuietHours(at(6, 59), start, end, all)).toBe(true)
    expect(isInQuietHours(at(7, 0), start, end, all)).toBe(false)
    expect(isInQuietHours(at(21, 59), start, end, all)).toBe(false)
  })
  it('日をまたがない時間帯', () => {
    expect(isInQuietHours(at(12, 30), 12 * 60, 13 * 60, all)).toBe(true)
    expect(isInQuietHours(at(13, 0), 12 * 60, 13 * 60, all)).toBe(false)
    expect(isInQuietHours(at(11, 59), 12 * 60, 13 * 60, all)).toBe(false)
  })
  it('始まりと終わりが同じなら空（いつでも鳴らす）', () => {
    expect(isInQuietHours(at(8, 0), 8 * 60, 8 * 60, all)).toBe(false)
    expect(isInQuietHours(at(20, 0), 8 * 60, 8 * 60, all)).toBe(false)
  })

  // 2026-11-04 は水曜（getDay 3）。木曜 = 4
  const wed = 1 << 3
  const thu = (h: number, m: number) => new Date(2026, 10, 5, h, m).getTime()
  it('正: 日をまたぐ時間帯は始まりの曜日で数える（水曜を選ぶと、水曜 22:00〜木曜 7:00）', () => {
    expect(isInQuietHours(at(23, 0), start, end, wed)).toBe(true)
    expect(isInQuietHours(thu(3, 0), start, end, wed)).toBe(true)
  })
  it('対照: 選んだ曜日の朝（前の晩の続き）と、選んでいない曜日の夜は時間帯の外', () => {
    // 水曜 3:00 は火曜の晩の続き。火曜は選んでいない
    expect(isInQuietHours(at(3, 0), start, end, wed)).toBe(false)
    expect(isInQuietHours(thu(23, 0), start, end, wed)).toBe(false)
  })
  it('安全弁: 日をまたがない時間帯はその日の曜日だけで見る・どの曜日も選ばなければ空', () => {
    expect(isInQuietHours(at(12, 30), 12 * 60, 13 * 60, wed)).toBe(true)
    expect(isInQuietHours(thu(12, 30), 12 * 60, 13 * 60, wed)).toBe(false)
    expect(isInQuietHours(at(23, 0), start, end, 0)).toBe(false)
  })
})

describe('ensureWeekdayMask', () => {
  it('7 ビットに収まる整数はそのまま・読めない値はすべての曜日', () => {
    expect(ensureWeekdayMask(0)).toBe(0)
    expect(ensureWeekdayMask(0b0111110)).toBe(0b0111110)
    expect(ensureWeekdayMask(undefined)).toBe(ALL_WEEKDAYS)
    expect(ensureWeekdayMask(128)).toBe(ALL_WEEKDAYS)
    expect(ensureWeekdayMask(1.5)).toBe(ALL_WEEKDAYS)
    expect(ensureWeekdayMask('3')).toBe(ALL_WEEKDAYS)
  })
})

describe('japaneseClockText', () => {
  it('24 時間制。正時は分を読まない', () => {
    expect(japaneseClockText(15, 30, '24h')).toBe('15時30分')
    expect(japaneseClockText(15, 0, '24h')).toBe('15時')
    expect(japaneseClockText(0, 5, '24h')).toBe('0時5分')
  })
  it('12 時間制。正午は午後0時、0 時は午前0時', () => {
    expect(japaneseClockText(15, 30, '12h')).toBe('午後3時30分')
    expect(japaneseClockText(12, 0, '12h')).toBe('午後0時')
    expect(japaneseClockText(0, 0, '12h')).toBe('午前0時')
    expect(japaneseClockText(11, 55, '12h')).toBe('午前11時55分')
  })
})

describe('timeSignalSpeechText', () => {
  const ja = jaSpeech.timeSignal.say
  it('4 つの文の形（日本語の語表）', () => {
    expect(timeSignalSpeechText(at(15, 30), '24h', 'oshirase', ja)).toBe('15時30分をお知らせします')
    expect(timeSignalSpeechText(at(15, 30), '24h', 'desu', ja)).toBe('15時30分です')
    expect(timeSignalSpeechText(at(15, 30), '24h', 'narimashita', ja)).toBe('15時30分になりました')
    expect(timeSignalSpeechText(at(15, 30), '24h', 'bare', ja)).toBe('15時30分')
  })
  it('日本語の語表の時刻だけの形は、時刻の読み（japaneseClockText）と同じ', () => {
    for (const [h, m] of [[0, 0], [0, 5], [11, 55], [12, 0], [15, 30], [23, 59]] as const) {
      for (const clock of ['24h', '12h'] as const) {
        expect(timeSignalSpeechText(at(h, m), clock, 'bare', ja)).toBe(japaneseClockText(h, m, clock))
      }
    }
  })
})

describe('speechStartOffsetSec', () => {
  it('音が先: 音の余韻が終わって間を置いてから読む', () => {
    expect(speechStartOffsetSec('pips', 'soundFirst', 1.5))
      .toBeCloseTo(TIME_SIGNAL_SOUND_SHAPE.pips.tailSec + TIME_SIGNAL_SPEECH_GAP_SEC)
  })
  it('音が先でも音なしなら、境ちょうどに読み始める', () => {
    expect(speechStartOffsetSec('none', 'soundFirst', 1.5)).toBe(0)
  })
  it('読み上げが先: ピッの鳴り始めの間の手前で読み終わる', () => {
    const start = speechStartOffsetSec('pips', 'speechFirst', 1.5)
    expect(start + 1.5).toBeCloseTo(-TIME_SIGNAL_SOUND_SHAPE.pips.leadSec - TIME_SIGNAL_SPEECH_GAP_SEC)
  })
  it('読み上げが先で音なしなら、境ちょうどに読み終わる', () => {
    expect(speechStartOffsetSec('none', 'speechFirst', 1.5)).toBeCloseTo(-1.5)
  })
})

describe('minuteToTimeValue / timeValueToMinute', () => {
  it('分と HH:MM を往復する（境の 0 時と 23 時 59 分）', () => {
    expect(minuteToTimeValue(0)).toBe('00:00')
    expect(minuteToTimeValue(23 * 60 + 59)).toBe('23:59')
    expect(timeValueToMinute('00:00')).toBe(0)
    expect(timeValueToMinute('23:59')).toBe(23 * 60 + 59)
    expect(timeValueToMinute(minuteToTimeValue(22 * 60))).toBe(22 * 60)
  })
  it('秒が付いていれば捨てる', () => {
    expect(timeValueToMinute('07:30:15')).toBe(7 * 60 + 30)
    expect(timeValueToMinute('07:30:15.250')).toBe(7 * 60 + 30)
  })
  it('読めない値は null（空・範囲外・形が違う）', () => {
    expect(timeValueToMinute('')).toBeNull()
    expect(timeValueToMinute('24:00')).toBeNull()
    expect(timeValueToMinute('12:60')).toBeNull()
    expect(timeValueToMinute('7:30')).toBeNull()
  })
})
