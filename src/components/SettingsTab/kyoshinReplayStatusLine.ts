/**
 * 設定の窓「テスト時刻設定」に出す、再生の揺れの状態の 1 行（設定「再生の揺れを読み込んだ波形だけで出す」を
 * 入れて再生している間だけ）。中身は `utils/kyoshinReplayStatus.ts` と同じ読み込みの結果から作る。
 *
 * 値はどれも数か真偽なので、変わらない間は同じ中身になる（毎秒の再描画で設定の窓を描き直さないよう、
 * 呼ぶ側はこの値の中身で memo する）。
 */
export type KyoshinReplayStatusLine =
  /** 読み込み中 */
  | { kind: 'loading' }
  /** 読み込んだ波形が 1 件も無い */
  | { kind: 'none' }
  /** 読み込んだ波形を読み出せない */
  | { kind: 'failed' }
  /** 読み込めた。`startMs`〜`endMs` は状態に出す記録の区間（いまを含む区間・次の区間・最後の区間の順に選ぶ） */
  | { kind: 'found'; stationCount: number; startMs: number; endMs: number; inRange: boolean }
