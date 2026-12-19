/**
 * 読み込んだ波形（K-NET/KiK-net）の時刻を日本時間で書く。
 *
 * 波形の発生時刻は日本時間の数字の並び（`YYYYMMDDHHMMSS`）で持ち、記録の時刻は epoch ms で持つ。
 * 端末のタイムゾーンで読まない（電文・波形とも日本時間の時刻なので、端末が別の地域でも同じ表記にする）。
 */

const JST_OFFSET_MS = 9 * 60 * 60 * 1000
const pad = (n: number): string => String(n).padStart(2, '0')

/** epoch ms を日本時間の `HH:MM:SS` で書く */
export function formatJstHms(ms: number): string {
  const d = new Date(ms + JST_OFFSET_MS)
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

/** epoch ms を日本時間の `YYYY/MM/DD HH:MM` で書く */
export function formatJstYmdHm(ms: number): string {
  const d = new Date(ms + JST_OFFSET_MS)
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
}

/** epoch ms を日本時間の `YYYY/MM/DD` で書く */
export function formatJstYmd(ms: number): string {
  const d = new Date(ms + JST_OFFSET_MS)
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())}`
}

/** 日本時間の `YYYYMMDDHHMMSS` を epoch ms にする。形が違えば null */
export function jstTimestampToMs(ts: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(ts)
  if (!m) return null
  const [, y, mo, d, h, mi, s] = m.map(Number)
  return Date.UTC(y, mo - 1, d, h, mi, s) - JST_OFFSET_MS
}
