// 防災科研の WIN32 のダウンロードに付くチャネル表（`.ch`）の読み取り。
//
// 1 行が 1 チャネルで、空白区切り。使う列（0 始まり）:
//   0 チャネル ID（16 進）・3 観測点コード・4 成分・6 AD のビット数・7 感度（V / 入力の単位）・8 入力の単位（m/s/s・m/s など）・
//   11 増幅（dB）・12 1 カウントの電圧（V）・13 緯度・14 経度・15 高さ（m）
// 16 列目以降（観測点名など）は日本語を含むが使わない。文字コード（EUC-JP・Shift_JIS）に関わらず、使う列はどれも ASCII。
// `#` で始まる行と空行は飛ばす。

export interface ChannelInfo {
  channelId: number
  station: string
  component: string
  adBits: number
  /** 感度（V / 入力の単位） */
  sensitivity: number
  /** 入力の単位（加速度なら `m/s/s`） */
  unit: string
  gainDb: number
  /** 1 カウントの電圧（V） */
  lsb: number
  latitude: number
  longitude: number
  altitude: number
}

export interface ChannelTable {
  channels: Map<number, ChannelInfo>
  /** 列が足りない・数として読めないので飛ばした行の数（コメントと空行は数えない） */
  skippedLines: number
}

/** チャネル表のバイト列を読む（使う列が ASCII なので、文字コードは latin1 として読めば足りる）。読めない行は飛ばして数える */
export function parseChannelTable(bytes: Uint8Array): ChannelTable {
  const text = new TextDecoder('latin1').decode(bytes)
  const out = new Map<number, ChannelInfo>()
  let skippedLines = 0
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const t = line.split(/\s+/)
    if (t.length < 16) { skippedLines++; continue }
    const channelId = parseInt(t[0], 16)
    const info: ChannelInfo = {
      channelId,
      station: t[3],
      component: t[4],
      adBits: Number(t[6]),
      sensitivity: Number(t[7]),
      unit: t[8],
      gainDb: Number(t[11]),
      lsb: Number(t[12]),
      latitude: Number(t[13]),
      longitude: Number(t[14]),
      altitude: Number(t[15]),
    }
    if (!Number.isFinite(channelId) || !Number.isFinite(info.sensitivity) || !Number.isFinite(info.lsb)
      || !Number.isFinite(info.latitude) || !Number.isFinite(info.longitude) || info.sensitivity === 0) {
      skippedLines++
      continue
    }
    out.set(channelId, info)
  }
  return { channels: out, skippedLines }
}

/**
 * カウントを gal にする倍率。防災科研の換算式 `gal = count × LSB / (感度 × 10^(増幅dB/20)) × 100`
 * （入力の単位が m/s/s のときの式。Hi-net の FAQ Q08）
 */
export function galPerCount(info: ChannelInfo): number {
  return (info.lsb / (info.sensitivity * 10 ** (info.gainDb / 20))) * 100
}
