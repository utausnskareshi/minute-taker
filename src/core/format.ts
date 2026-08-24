/** 時刻・時間・サイズの表示整形。すべて日本語ロケール前提。 */

/** 12345678 → "3:25:45" / 65000 → "1:05" */
export function formatDuration(ms: number, opts: { forceHours?: boolean } = {}): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const p = (n: number) => String(n).padStart(2, '0')
  if (h > 0 || opts.forceHours) return `${h}:${p(m)}:${p(s)}`
  return `${m}:${p(s)}`
}

/** 常に hh:mm:ss 形式。タイムスタンプ表示や字幕用。 */
export function formatTimecode(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(Math.floor(total / 3600))}:${p(Math.floor((total % 3600) / 60))}:${p(total % 60)}`
}

/** 「1時間23分」のような読みやすい表記。 */
export function formatDurationJa(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total}秒`
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  if (h === 0) return `${m}分`
  return m === 0 ? `${h}時間` : `${h}時間${m}分`
}

/**
 * 長さの表示。0 のときは「長さ不明」を返す。
 *
 * 取り込んだ音声ファイルは、コンテナに長さの情報が無いと
 * 長さを判定できない（MediaRecorder が作った webm など）。
 * その場合に「0秒」と出ると壊れているように見えるため区別する。
 */
export function formatDurationOrUnknown(ms: number): string {
  return ms > 0 ? formatDurationJa(ms) : '長さ不明'
}

/** 1536000 → "1.5 MB" */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}

const dateTimeFmt = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})

const timeFmt = new Intl.DateTimeFormat('ja-JP', { hour: '2-digit', minute: '2-digit' })

const monthDayFmt = new Intl.DateTimeFormat('ja-JP', {
  month: 'long',
  day: 'numeric',
  weekday: 'short',
})

/** 年をまたいだ日付用。去年の会議が今年のものと混ざらないようにする。 */
const yearMonthDayFmt = new Intl.DateTimeFormat('ja-JP', {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
})

export function formatDateTime(ms: number): string {
  return dateTimeFmt.format(new Date(ms))
}

export function formatTime(ms: number): string {
  return timeFmt.format(new Date(ms))
}

/** 一覧の見出し用。今日／昨日は言葉で示す。 */
export function formatDateHeading(ms: number): string {
  const d = new Date(ms)
  const today = new Date()
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diffDays = Math.round((startOfDay(today) - startOfDay(d)) / 86_400_000)

  if (diffDays === 0) return '今日'
  if (diffDays === 1) return '昨日'
  // 端末の時刻がずれていると未来の日付になりうる。
  // そのまま通すと「-1日前」のような表示になるので日付で出す。
  if (diffDays > 1 && diffDays < 7) return `${diffDays}日前`
  // 年をまたぐ場合は年を出す。出さないと去年の会議が今年のものに見える。
  if (d.getFullYear() !== today.getFullYear()) return yearMonthDayFmt.format(d)
  return monthDayFmt.format(d)
}

/**
 * Windows が予約しているデバイス名。
 * この名前のファイルは作れないため、書き出し時に衝突しないよう避ける。
 */
const RESERVED_NAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
])

/**
 * コードポイント単位で切り詰める。
 *
 * String.prototype.slice は UTF-16 のコードユニット単位なので、
 * 絵文字などサロゲートペアの途中で切ると単独サロゲートが残り、
 * ファイル名として不正な文字列になる。
 */
/**
 * 文字数で切る。**サロゲートペアを割らない。**
 *
 * String.slice は UTF-16 の単位で切るので、絵文字などの途中で切ると
 * 片割れ（lone surrogate）が残る。それが Word (.docx) の XML に入ると
 * Word はファイルを開けなくなる（実際に踏んで docx 側で対策した）。
 */
export function truncateByCodePoint(value: string, max: number): string {
  const points = Array.from(value)
  return points.length <= max ? value : points.slice(0, max).join('')
}

/**
 * ファイル名に使えない文字を落とす。
 *
 * 会議名はユーザーが自由に入力できるため、そのままファイル名にすると
 * 書き出しが失敗したり、意図しないパスを指したりする。
 * 制御文字 (0x00-0x1F)、Windows で禁止されている < > : " / \ | ? *、
 * 先頭末尾のドットを取り除く。
 */
export function sanitizeFileName(name: string, fallback = 'minutes'): string {
  const illegal = /[\x00-\x1f<>:"/\\|?*]/g
  const cleaned = truncateByCodePoint(
    name
      .replace(illegal, '')
      .replace(/\s+/g, '_')
      // 先頭末尾のドットは「..」などのパス的な名前を避けるために落とす
      .replace(/^[._\s]+|[._\s]+$/g, ''),
    80,
  )

  if (!cleaned) return fallback

  // 予約デバイス名の回避。
  // 現在の呼び出し元はいずれも戻り値のあとに日時スタンプを足すため
  // 最終的なファイル名が予約名になることはないが、この関数の戻り値を
  // そのままファイル名に使う呼び出しが増えても安全なようにここで潰しておく。
  if (RESERVED_NAMES.has(cleaned.toUpperCase())) return `${cleaned}_file`
  return cleaned
}

/**
 * 会議名などの表示用テキストを正規化する。
 *
 * 改行や制御文字が混じると、Markdown の見出し構造が壊れたり
 * 一覧表示が崩れたりする。共有ターゲット経由のタイトルは
 * 他サイトから渡されうるため、保存する時点で正規化しておく。
 */
export function sanitizeTitle(name: string, fallback = '無題の会議'): string {
  const cleaned = truncateByCodePoint(
    name
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
    120,
  )
  return cleaned || fallback
}

/** 書き出しファイル名の日時部分。20260729-1430 */
export function fileStamp(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}
