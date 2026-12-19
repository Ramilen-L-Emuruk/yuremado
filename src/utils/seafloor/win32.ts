// 防災科研の連続波形の WIN32 形式（海底観測網 S-net・DONET・N-net のダウンロードで届く 1 分ファイル `.cnt`）の読み取り。
//
// 形式は防災科研の「WIN32 Data File Format」（Hi-net の説明書き）のとおり:
//   - ファイルの頭 4 バイト（形式 0x00・版 0x00・予約 0x0000）
//   - 1 秒ごとの区切り: 開始時刻（BCD 8 バイト `YYYYMMDDhhmmssxx`、日本時間）・時間長（32 ビット、0.1 秒単位で 10 固定）・
//     その秒のデータの長さ（32 ビット、バイト数）
//   - チャネルごとの区切り: 組織 ID（8 ビット）・網 ID（8 ビット）・チャネル ID（16 ビット）・1 サンプルの大きさ（4 ビット。
//     0: 4 ビット、1: 8 ビット、2: 16 ビット、3: 24 ビット、4: 32 ビット）・サンプル数（12 ビット）・最初の値（32 ビット）・
//     2 番目以降は前の値との差（1 サンプルの大きさで符号付き。4 ビットのときは奇数個なら末尾に 0 を 4 ビット足す）
// どれもビッグエンディアン。
//
// 読み取りが正しいことは、防災科研の公式の道具（`dewin_32`）の出力とカウント値で突き合わせ済み
// （2026-12-18 北海道東方沖の 6 系列・代表点 90 通りで完全一致。突き合わせの記録は動画の作業場の sources）。

/** 1 チャネルぶんの記録。秒ごとに持つ（抜けた秒は無いまま。つなぎ方は呼ぶ側が決める） */
export interface Win32Channel {
  /** チャネル ID（16 ビット） */
  channelId: number
  /** 1 秒あたりのサンプル数 */
  samplingHz: number
  /** 秒の頭の時刻（epoch ms）→ その秒のカウント値 */
  seconds: ReadonlyMap<number, Int32Array>
}

/** 読み取りに失敗した理由。呼ぶ側が利用者向けの文に直し、この文は記録（ログ）に残す */
export class Win32FormatError extends Error {
  /** `parseWin32Files` に渡した並びの中で、失敗したファイルの位置 */
  fileIndex = -1

  constructor(message: string, readonly offset: number) {
    super(message)
    this.name = 'Win32FormatError'
  }
}

type PerChannel = Map<number, { samplingHz: number; seconds: Map<number, Int32Array> }>

function sameValues(a: Int32Array, b: Int32Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** BCD 8 バイトの `YYYYMMDDhhmmssxx`（日本時間）を epoch ms にする。BCD でなければ null */
function bcdTimeToMs(bytes: Uint8Array, at: number): number | null {
  let digits = ''
  for (let i = 0; i < 8; i++) {
    const b = bytes[at + i]
    const hi = b >> 4
    const lo = b & 0x0f
    if (hi > 9 || lo > 9) return null
    digits += String(hi) + String(lo)
  }
  const y = Number(digits.slice(0, 4))
  const mo = Number(digits.slice(4, 6))
  const d = Number(digits.slice(6, 8))
  const h = Number(digits.slice(8, 10))
  const mi = Number(digits.slice(10, 12))
  const s = Number(digits.slice(12, 14))
  // 範囲の外の値は `Date.UTC` が黙って繰り上げ、別の時刻になる。日付として読めないものは BCD でないのと同じに扱う
  // 年が 0〜99 だと `Date.UTC` は 1900 年代に読み替えるので、それより前の年も読めないものとして扱う
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null
  const ms = Date.UTC(y, mo - 1, d, h, mi, s)
  if (new Date(ms).getUTCDate() !== d) return null
  return ms - 9 * 3600_000
}

/** 1 サンプルの大きさの符号（0〜4）をバイト数にする（4 ビットは 0.5） */
function widthBytes(code: number): number {
  return code === 0 ? 0.5 : code
}

function readSigned(bytes: Uint8Array, at: number, width: number): number {
  let v = 0
  for (let i = 0; i < width; i++) v = v * 256 + bytes[at + i]
  const bits = width * 8
  return v >= 2 ** (bits - 1) ? v - 2 ** bits : v
}

/**
 * WIN32 の 1 分ファイルを 1 本読み、チャネルごとの秒のサンプルを `perChannel` へ積む。`wanted` に無いチャネルは
 * 区切りの形だけ確かめて値は展開しない（S-net は使わない加速度計 2 の成分を同じファイルに持ち、全部展開すると記憶を食う）
 */
function readWin32File(bytes: Uint8Array, perChannel: PerChannel, wanted: ReadonlySet<number> | null): void {
  if (bytes.length < 4 || bytes[0] !== 0 || bytes[1] !== 0) {
    throw new Win32FormatError('WIN32 の頭の 4 バイトが形式 0・版 0 ではありません', 0)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 4
  while (pos < bytes.length) {
    if (pos + 16 > bytes.length) throw new Win32FormatError('1 秒の区切りの頭が途中で切れています', pos)
    const secMs = bcdTimeToMs(bytes, pos)
    if (secMs === null) throw new Win32FormatError('1 秒の区切りの時刻が BCD ではありません', pos)
    const duration = view.getUint32(pos + 8)
    if (duration !== 10) throw new Win32FormatError(`1 秒の区切りの時間長が 10 ではありません（${duration}）`, pos)
    const size = view.getUint32(pos + 12)
    const start = pos + 16
    const end = start + size
    if (end > bytes.length) throw new Win32FormatError('1 秒の区切りのデータが途中で切れています', pos)
    let p = start
    while (p < end) {
      if (p + 10 > end) throw new Win32FormatError('チャネルの区切りの頭が途中で切れています', p)
      const channelId = view.getUint16(p + 2)
      const desc = view.getUint16(p + 4)
      const code = desc >> 12
      const n = desc & 0x0fff
      if (code > 4 || n === 0) throw new Win32FormatError(`チャネル ${channelId.toString(16)} のサンプルの大きさか数が不正です`, p)
      let v = view.getInt32(p + 6)
      p += 10
      const w = widthBytes(code)
      const deltaBytes = code === 0 ? Math.ceil((n - 1) / 2) : (n - 1) * w
      if (p + deltaBytes > end) throw new Win32FormatError(`チャネル ${channelId.toString(16)} のサンプルが途中で切れています`, p)
      if (wanted !== null && !wanted.has(channelId)) {
        p += deltaBytes
        continue
      }
      const values = new Int32Array(n)
      values[0] = v
      for (let j = 1; j < n; j++) {
        let delta: number
        if (code === 0) {
          const byte = bytes[p + ((j - 1) >> 1)]
          const nib = (j - 1) % 2 === 0 ? byte >> 4 : byte & 0x0f
          delta = nib < 8 ? nib : nib - 16
        } else {
          delta = readSigned(bytes, p + (j - 1) * w, w)
        }
        v += delta
        values[j] = v
      }
      p += deltaBytes
      let entry = perChannel.get(channelId)
      if (!entry) {
        entry = { samplingHz: n, seconds: new Map() }
        perChannel.set(channelId, entry)
      }
      if (entry.samplingHz !== n) {
        throw new Win32FormatError(`チャネル ${channelId.toString(16)} の 1 秒のサンプル数が途中で変わっています（${entry.samplingHz} → ${n}）`, p)
      }
      const prev = entry.seconds.get(secMs)
      if (prev) {
        // 1 分ファイルの境目の秒が 2 つのファイルに入っていても、中身が同じなら同じ記録として捨てる
        if (sameValues(prev, values)) continue
        throw new Win32FormatError(`チャネル ${channelId.toString(16)} の同じ秒が中身の違う形で 2 度あります`, p)
      }
      entry.seconds.set(secMs, values)
    }
    if (p !== end) throw new Win32FormatError('1 秒の区切りの長さとチャネルの区切りの合計が合いません', pos)
    pos = end
  }
}

/**
 * WIN32 の 1 分ファイルを 1 本以上読み、チャネルごとに秒の値を集めて返す（ファイルの順は問わない）。
 * `wanted` を渡すと、そのチャネルだけを展開する。
 * 形式が崩れていれば {@link Win32FormatError} を投げる（`fileIndex` に失敗したファイルの位置を入れる）。
 */
export function parseWin32Files(files: readonly Uint8Array[], wanted: ReadonlySet<number> | null = null): Map<number, Win32Channel> {
  const perChannel: PerChannel = new Map()
  files.forEach((bytes, fileIndex) => {
    try {
      readWin32File(bytes, perChannel, wanted)
    } catch (e) {
      if (e instanceof Win32FormatError) e.fileIndex = fileIndex
      throw e
    }
  })
  const out = new Map<number, Win32Channel>()
  for (const [channelId, { samplingHz, seconds }] of perChannel) out.set(channelId, { channelId, samplingHz, seconds })
  return out
}

/** 続いている秒のまとまり（抜けた秒の前後で区切る）。`startMs` は最初の秒の頭、`seconds` は秒の数 */
export interface SecondRun {
  startMs: number
  seconds: number
}

/** 秒の頭の時刻の並び（昇順）を、1 秒ずつ続いているまとまりに分ける */
export function contiguousRuns(times: readonly number[]): SecondRun[] {
  const runs: SecondRun[] = []
  for (const t of times) {
    const last = runs[runs.length - 1]
    if (last && t === last.startMs + last.seconds * 1000) last.seconds++
    else runs.push({ startMs: t, seconds: 1 })
  }
  return runs
}
