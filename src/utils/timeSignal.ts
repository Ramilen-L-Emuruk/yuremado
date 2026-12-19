// 時報の純粋な計算。次に鳴らす時刻・鳴らさない時間帯・読み上げの文・音と声を置く時刻を決める。
// 鳴らすのは `hooks/useTimeSignal.ts`、音そのものは `utils/alertSound.ts` の `scheduleTimeSignalSound`。
//
// 決めたこと（いずれも 2026-11-04 ユーザー選択）:
// - 時刻は `serverNow()`（リプレイ中は再生時刻）。時計がまだ合っていなくても端末の時計で鳴らす
// - 間隔は 1 時間・30 分・15 分・10 分・5 分。既定は切
// - 音は「ピッ・ピッ・ピッ・ポーン」「ポーン」「チャイム」「鳴らさない」
// - 順番は「音が先（既定）」「読み上げが先」。どちらでも時刻の合図（ポーン・チャイムの頭）は境の時刻ちょうど
// - 読み上げの文は 4 形。既定は「15時30分です」。時刻の読み方は 24 時間制（既定）と 12 時間制
// - 鳴らさない時間帯は始まりと終わりを分まで決める（日をまたいでよい）
// - 他の読み上げの最中に境が来たら「音だけ鳴らす（既定）」か「鳴らさない」

/** 間隔（分）。60 を割り切る値だけ（境が毎時同じ分に揃う）。 */
export type TimeSignalIntervalMin = 60 | 30 | 15 | 10 | 5
export const TIME_SIGNAL_INTERVALS: readonly TimeSignalIntervalMin[] = [60, 30, 15, 10, 5]

export type TimeSignalSound = 'pips' | 'pon' | 'chime' | 'none'
export const TIME_SIGNAL_SOUNDS: readonly TimeSignalSound[] = ['pips', 'pon', 'chime', 'none']

export type TimeSignalOrder = 'soundFirst' | 'speechFirst'
export const TIME_SIGNAL_ORDERS: readonly TimeSignalOrder[] = ['soundFirst', 'speechFirst']

/** 読み上げの文の形。`oshirase`「15時30分をお知らせします」・`desu`「15時30分です」・`narimashita`「15時30分になりました」・`bare`「15時30分」 */
export type TimeSignalPhrase = 'oshirase' | 'desu' | 'narimashita' | 'bare'
export const TIME_SIGNAL_PHRASES: readonly TimeSignalPhrase[] = ['oshirase', 'desu', 'narimashita', 'bare']

export type TimeSignalClock = '24h' | '12h'
export const TIME_SIGNAL_CLOCKS: readonly TimeSignalClock[] = ['24h', '12h']

/** 他の読み上げの最中に境が来たとき。`soundOnly` は音だけ鳴らして読み上げを省く、`skip` はその回を飛ばす */
export type TimeSignalWhileSpeaking = 'soundOnly' | 'skip'
export const TIME_SIGNAL_WHILE_SPEAKING: readonly TimeSignalWhileSpeaking[] = ['soundOnly', 'skip']

/** 1 日の分（0〜1439）。 */
export const MINUTES_PER_DAY = 24 * 60

/** 0 時からの分を `<input type="time">` の値（`HH:MM`）にする */
export function minuteToTimeValue(m: number): string {
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** `<input type="time">` の値（`HH:MM`。秒が付いていれば捨てる）を 0 時からの分にする。読めなければ null */
export function timeValueToMinute(v: string): number | null {
  const m = /^(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(v)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  return h < 24 && min < 60 ? h * 60 + min : null
}

/**
 * `nowMs` より**後**の最初の境（epoch ms）。境は端末の現地時刻で、毎時 0 分から `intervalMin` ごと。
 *
 * ちょうど境の時刻を渡すと次の境を返す（鳴らしたばかりの境をもう一度選ばない）。
 */
export function nextSignalAt(nowMs: number, intervalMin: TimeSignalIntervalMin): number {
  const d = new Date(nowMs)
  d.setSeconds(0, 0)
  const m = d.getMinutes()
  d.setMinutes(m - (m % intervalMin) + intervalMin)
  // 夏時間の切り替わりで現地の時計が戻ると、組んだ時刻が `nowMs` 以前になりうる
  while (d.getTime() <= nowMs) d.setMinutes(d.getMinutes() + intervalMin)
  return d.getTime()
}

/** 曜日の集まり。日曜を 1 の位（bit 0）、土曜を bit 6 に置いた 7 ビット（`Date.getDay()` の番号と同じ並び） */
export type WeekdayMask = number

/** すべての曜日（既定。曜日を選べるようにする前と同じく毎日効く） */
export const ALL_WEEKDAYS: WeekdayMask = 0b1111111

/** 曜日の集まりとして読めない値を、すべての曜日に直す（0 は「どの曜日も選んでいない」として残す） */
export function ensureWeekdayMask(v: unknown): WeekdayMask {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= ALL_WEEKDAYS ? v : ALL_WEEKDAYS
}

/**
 * `atMs` が鳴らさない時間帯に入るか。始まりは含み、終わりは含まない（22:00〜7:00 なら 22:00 は鳴らさず 7:00 は鳴らす）。
 * 始まりと終わりが同じなら、時間帯は空（いつでも鳴らす）。
 * 曜日は**始まりの曜日**で数える（2026-12-19 ユーザー選択「始まりの曜日 (Recommended)」）。22:00〜7:00 で金曜だけを選ぶと、
 * 金曜 22:00 から土曜 7:00 までが時間帯。日をまたいだ後ろ側（0:00〜7:00）は前の日の曜日で見る
 */
export function isInQuietHours(atMs: number, startMin: number, endMin: number, days: WeekdayMask): boolean {
  if (startMin === endMin) return false
  const d = new Date(atMs)
  const m = d.getHours() * 60 + d.getMinutes()
  const today = d.getDay()
  const on = (day: number) => (days & (1 << day)) !== 0
  if (startMin < endMin) return m >= startMin && m < endMin && on(today)
  if (m >= startMin) return on(today)
  if (m < endMin) return on((today + 6) % 7)
  return false
}

/**
 * 日本語の時刻の読み（時と分から）。正時は分を読まない（「15時」）。12 時間制は 0〜11 時に午前・午後を付ける（正午は「午後0時」）。
 * 日本語の読み上げの語表（`i18n/speech/ja.ts` の `timeSignal`）が使う
 */
export function japaneseClockText(hour: number, minute: number, clock: TimeSignalClock): string {
  const h = clock === '24h' ? `${hour}時` : `${hour < 12 ? '午前' : '午後'}${hour % 12}時`
  return minute === 0 ? h : `${h}${minute}分`
}

/**
 * 読み上げる文。`say` は読み上げの言語の語表の時報の文（`SpeechWords['timeSignal']['say']`）で、時刻は端末の現地時刻で渡す。
 * 設定の窓の選択肢も同じ関数で組む（2026-11-18 ユーザー選択「時刻を数字で書く (Recommended)」の時報の形）
 */
export function timeSignalSpeechText(
  atMs: number,
  clock: TimeSignalClock,
  phrase: TimeSignalPhrase,
  say: (phrase: TimeSignalPhrase, hour: number, minute: number, clock: TimeSignalClock) => string,
): string {
  const d = new Date(atMs)
  return say(phrase, d.getHours(), d.getMinutes(), clock)
}

/**
 * 音の形（秒）。`leadSec` は合図の前に鳴り始める長さ、`tailSec` は合図から鳴り終わるまで。
 * **`alertSound.ts` の `scheduleTimeSignalSound` と揃えること**（あちらがこの表を読んで音を置く）。
 */
export const TIME_SIGNAL_SOUND_SHAPE: Record<TimeSignalSound, { leadSec: number; tailSec: number }> = {
  // 57・58・59 秒にピッ、00 秒ちょうどにポーン（電話の時報 117 と同じ並び）
  pips: { leadSec: 3, tailSec: 1.2 },
  pon: { leadSec: 0, tailSec: 1.2 },
  // 4 音を 0.3 秒ごとに。最後の音の余韻まで
  chime: { leadSec: 0, tailSec: 1.6 },
  none: { leadSec: 0, tailSec: 0 },
}

/** 音と声の間（秒）。 */
export const TIME_SIGNAL_SPEECH_GAP_SEC = 0.3

/**
 * 声を出し始める時刻（境からの秒。負なら境より前）。
 *
 * - 音が先: 音が鳴り終わってから間を置いて読む（音なしなら境ちょうどに読み始める）
 * - 読み上げが先: 音が鳴り始める間の手前で読み終わるよう、読み上げの長さから逆算する（音なしなら境で読み終わる）
 */
export function speechStartOffsetSec(sound: TimeSignalSound, order: TimeSignalOrder, speechDurSec: number): number {
  const shape = TIME_SIGNAL_SOUND_SHAPE[sound]
  if (order === 'soundFirst') {
    return sound === 'none' ? 0 : shape.tailSec + TIME_SIGNAL_SPEECH_GAP_SEC
  }
  const gap = sound === 'none' ? 0 : TIME_SIGNAL_SPEECH_GAP_SEC
  return -shape.leadSec - gap - speechDurSec
}

/**
 * 境のどれだけ前から支度するか（ms）。音を先に予約しておくため。
 * **タブが裏に回ったときのタイマーの間引き（Chrome は 1 分に 1 回まで）より長く取る** —— 短いと、
 * 時計を見る刻みが支度の窓を飛び越え、その境は支度されないまま過ぎる。
 */
export const TIME_SIGNAL_PREPARE_MS = 75_000

/**
 * 読み上げが先の順で、声の長さとして見込む上限（秒）。この長さでも音の前に読み終われる時刻に先に合成し、
 * 実際の長さから始める時刻を決める。いちばん長い文（「午前11時55分をお知らせします」）で 3 秒前後（未実測）
 */
export const TIME_SIGNAL_MAX_SPEECH_SEC = 4

/**
 * 支度しているうちに時計がこれ以上動いたら、予約を取り直す（リプレイの頭出し・時計の較正のし直し）。
 */
export const TIME_SIGNAL_RESYNC_TOLERANCE_MS = 250

/**
 * 声を出すはずの時刻からこれ以上遅れて起きたら、その回の声は出さない（裏に回ったタブでタイマーが間引かれたとき）。
 * 遅れて読むと、過ぎた時刻を告げることになる。
 */
export const TIME_SIGNAL_LATE_SPEECH_MS = 2_000
