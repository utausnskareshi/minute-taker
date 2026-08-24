/**
 * 議事録テキストの生成。
 *
 * 文字起こしがまだ無い会議でも
 * 「録音の情報 + 打刻（決定事項・ToDo など）」の一覧として成立する。
 * 会議直後に Slack やメールへ貼れる形になるので、そのまま使える。
 * segments（発言記録）が入れば本文が自動で埋まる。
 *
 * Word (docx.ts) / PDF (print.ts) / 字幕 (subtitles.ts) はここを土台にせず、
 * それぞれ別の生成器を持つ（求められる構造が違うため）。
 */

import {
  fileStamp,
  formatBytes,
  formatDateTime,
  formatDurationOrUnknown,
  formatTime,
  formatTimecode,
  sanitizeFileName,
} from '../core/format'
import type { Marker, MarkerKind, Meeting } from '../core/types'
import type { ShareableFile } from './share'
import { orderSegments } from '../core/segments'

export type MinutesFormat = 'markdown' | 'text' | 'json'

const MINUTES_HEADING: Record<MarkerKind, string> = {
  decision: '決定事項',
  todo: 'ToDo',
  important: '重要な発言',
  pending: '保留・持ち帰り',
  topic: '議題',
}

/**
 * 発言本文を 1 行へ潰す。
 *
 * 保存時にも潰しているが（TranscriptSection の saveEdit）、**それ以前に
 * 保存された本文**と、復元したバックアップの中身には改行が残りうる。
 * 読み物の構造を壊すのはここだけなので、出す直前にも掛ける。
 *
 * メモ（meeting.notes）には掛けない。あちらは複数行を意図して許している欄。
 * JSON 版にも掛けない。あれは保存されている状態の写しで、
 * 書き出して読み込むと中身が変わることになる。
 */
function inlineText(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/[ \t]+/g, ' ').trim()
}

/** マーカーを種別ごとにまとめる。 */
function groupMarkers(markers: Marker[]): Map<MarkerKind, Marker[]> {
  const order: MarkerKind[] = ['topic', 'decision', 'todo', 'pending', 'important']
  const grouped = new Map<MarkerKind, Marker[]>()
  for (const kind of order) {
    const items = markers.filter((m) => m.kind === kind).sort((a, b) => a.atMs - b.atMs)
    if (items.length > 0) grouped.set(kind, items)
  }
  return grouped
}

function meetingPeriod(meeting: Meeting): string {
  const start = formatDateTime(meeting.startedAt)
  // 長さが判定できなかった取り込み音声は endedAt = startedAt になるため、
  // 「02:49 〜 02:49」という無意味な範囲を出さないようにする
  if (!meeting.endedAt || meeting.endedAt <= meeting.startedAt) return start
  /*
   * 日付をまたいだら終了側にも日付を出す。
   *
   * 「2026/08/07 23:50 〜 00:30」は、受け取った人には
   * **23 時間前に終わった記録**に読める。所要時間の行と突き合わせないと
   * 正しい範囲が分からず、突き合わせても「日付が 1 日ずれているのでは」
   * という疑いが残る。
   */
  const sameDay =
    new Date(meeting.startedAt).toDateString() === new Date(meeting.endedAt).toDateString()
  return `${start} 〜 ${sameDay ? formatTime(meeting.endedAt) : formatDateTime(meeting.endedAt)}`
}

function audioDescription(meeting: Meeting): string {
  const parts: string[] = []
  parts.push(meeting.audio.container.toUpperCase())
  parts.push(formatBytes(meeting.audio.totalBytes))
  if (meeting.audio.partCount > 1) parts.push(`${meeting.audio.partCount} パート`)
  return parts.join(' / ')
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

export function buildMinutesMarkdown(meeting: Meeting): string {
  const lines: string[] = []

  lines.push(`# ${meeting.title}`, '')
  lines.push(`- **日時**: ${meetingPeriod(meeting)}`)
  lines.push(`- **所要時間**: ${formatDurationOrUnknown(meeting.durationMs)}`)

  if (meeting.participants.length > 0) {
    lines.push(`- **参加者**: ${meeting.participants.map((p) => p.displayName).join('、')}`)
  }
  if (meeting.tags.length > 0) {
    lines.push(`- **タグ**: ${meeting.tags.join('、')}`)
  }
  lines.push(`- **録音**: ${audioDescription(meeting)}`)
  lines.push('')

  /*
   * まとめ（抽出型サマリー）は本文の先頭に置く。
   *
   * 議事録を受け取った人が最初に読むのは「何が決まって、誰が何をするか」で、
   * 発言記録はその裏付け。順番を逆にすると、長い書き起こしを読み飛ばした
   * 先にしか結論が無いことになる。
   */
  if (meeting.summary) {
    const s = meeting.summary
    const section = (heading: string, items: string[]) => {
      if (items.length === 0) return
      lines.push(`## ${heading}`, '')
      for (const item of items) lines.push(`- ${item}`)
      lines.push('')
    }

    section('議題', s.topics)
    section('決定事項', s.decisions)

    if (s.todos.length > 0) {
      lines.push('## ToDo', '')
      for (const todo of s.todos) {
        const tags = [todo.assignee, todo.due].filter(Boolean).join(' / ')
        lines.push(`- [ ] ${todo.text}${tags ? ` — **${tags}**` : ''}`)
      }
      lines.push('')
    }

    section('保留・持ち帰り', s.pending)
  }

  // マーカーから抽出した項目
  const grouped = groupMarkers(meeting.markers)
  if (grouped.size > 0) {
    for (const [kind, items] of grouped) {
      lines.push(`## ${MINUTES_HEADING[kind]}（打刻）`, '')
      for (const marker of items) {
        const note = marker.note?.trim()
        const label = note ? note : '（メモなし）'
        lines.push(`- \`${formatTimecode(marker.atMs)}\` ${label}`)
      }
      lines.push('')
    }
  }

  if (meeting.notes?.trim()) {
    lines.push('## メモ', '', meeting.notes.trim(), '')
  }

  // 発言記録（文字起こしを実行した会議だけ）
  const segments = orderSegments(meeting.segments)
  if (segments.length > 0) {
    lines.push('## 発言記録', '')

    const nameOf = (speakerKey?: string): string => {
      if (!speakerKey) return '話者不明'
      const found = meeting.participants.find((p) => p.speakerKey === speakerKey)
      return found?.displayName ?? speakerKey
    }

    /*
     * 話者の識別をまだ実行していない会議では、どの発言にも話者が付かない。
     * そのとき見出しを出すと「**話者不明**」が 1 つだけ載って、
     * 識別に失敗したように見える。誰も分からないなら見出し自体を出さない。
     */
    const hasSpeakers = segments.some((seg) => seg.speakerKey)

    let lastSpeaker: string | undefined
    for (const seg of segments) {
      if (hasSpeakers) {
        const speaker = nameOf(seg.speakerKey)
        if (speaker !== lastSpeaker) {
          if (lastSpeaker !== undefined) lines.push('')
          lines.push(`**${speaker}**`)
          lastSpeaker = speaker
        }
      }
      lines.push(`- \`${formatTimecode(seg.startMs)}\` ${inlineText(seg.text)}`)
    }
    lines.push('')
  } else {
    lines.push('## 発言記録', '')
    lines.push('> 文字起こしはまだ行われていません。')
    lines.push('')
  }

  lines.push('---', '')
  lines.push(`*Minute Taker v${__APP_VERSION__} で作成（音声は端末内でのみ処理されています）*`)

  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// プレーンテキスト
// ---------------------------------------------------------------------------

export function buildMinutesText(meeting: Meeting): string {
  const lines: string[] = []
  const rule = '='.repeat(40)

  lines.push(rule, meeting.title, rule, '')
  lines.push(`日時    : ${meetingPeriod(meeting)}`)
  lines.push(`所要時間: ${formatDurationOrUnknown(meeting.durationMs)}`)
  if (meeting.participants.length > 0) {
    lines.push(`参加者  : ${meeting.participants.map((p) => p.displayName).join('、')}`)
  }
  // Markdown 版には出るのにこちらには無かった。同じ会議から作る 2 つの読み物で
  // 載る情報が違うと、受け取った側は「欠けたのか、元から無いのか」を判断できない
  if (meeting.tags.length > 0) {
    lines.push(`タグ    : ${meeting.tags.join('、')}`)
  }
  lines.push(`録音    : ${audioDescription(meeting)}`)
  lines.push('')

  // まとめを先頭に置く（受け取った人が最初に読むのは結論）
  if (meeting.summary) {
    const s = meeting.summary
    const section = (heading: string, items: string[]) => {
      if (items.length === 0) return
      lines.push(`【${heading}】`)
      for (const item of items) lines.push(`  ・${item}`)
      lines.push('')
    }
    section('議題', s.topics)
    section('決定事項', s.decisions)
    if (s.todos.length > 0) {
      lines.push('【ToDo】')
      for (const todo of s.todos) {
        const tags = [todo.assignee, todo.due].filter(Boolean).join(' / ')
        lines.push(`  □ ${todo.text}${tags ? `（${tags}）` : ''}`)
      }
      lines.push('')
    }
    section('保留・持ち帰り', s.pending)
  }

  const grouped = groupMarkers(meeting.markers)
  for (const [kind, items] of grouped) {
    lines.push(`【${MINUTES_HEADING[kind]}（打刻）】`)
    for (const marker of items) {
      lines.push(`  ${formatTimecode(marker.atMs)}  ${marker.note?.trim() || '（メモなし）'}`)
    }
    lines.push('')
  }

  if (meeting.notes?.trim()) {
    lines.push('【メモ】', meeting.notes.trim(), '')
  }

  const segments = orderSegments(meeting.segments)
  if (segments.length > 0) {
    lines.push('【発言記録】')
    // 話者分離が入っていなければ話者欄を出さない。
    // 出すと全行が「話者不明: 」で始まり、本文が読みにくくなる。
    const hasSpeakers = segments.some((seg) => seg.speakerKey)
    for (const seg of segments) {
      if (hasSpeakers) {
        const found = meeting.participants.find((p) => p.speakerKey === seg.speakerKey)
        const speaker = found?.displayName ?? seg.speakerKey ?? '話者不明'
        lines.push(`  ${formatTimecode(seg.startMs)}  ${speaker}: ${inlineText(seg.text)}`)
      } else {
        lines.push(`  ${formatTimecode(seg.startMs)}  ${inlineText(seg.text)}`)
      }
    }
    lines.push('')
  } else {
    // 断りを出さないと、発言記録の欄が丸ごと消えて
    // 「そういう会議だった」のか「書き出しが欠けた」のか区別できない
    lines.push('【発言記録】', '  文字起こしはまだ行われていません。', '')
  }

  lines.push(rule)
  lines.push(`Minute Taker v${__APP_VERSION__}`)

  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// JSON（完全なデータ。再取り込み・バックアップ用）
// ---------------------------------------------------------------------------

/**
 * データとしての書き出し（バックアップ・再取り込み用）。
 *
 * **ここだけは発言を並べ替えない。** 読み物ではなく保存されている状態の写しで、
 * 並べ替えると「書き出して読み込むと中身が変わる」ことになる。
 * 読み物（Markdown / テキスト / Word / 印刷 / 字幕）は orderSegments を通す。
 */
export function buildMinutesJson(meeting: Meeting): string {
  return JSON.stringify(
    {
      format: 'minute-taker/meeting',
      formatVersion: 1,
      appVersion: __APP_VERSION__,
      exportedAt: new Date().toISOString(),
      meeting,
    },
    null,
    2,
  )
}

// ---------------------------------------------------------------------------
// 書き出し
// ---------------------------------------------------------------------------

const EXTENSIONS: Record<MinutesFormat, string> = {
  markdown: 'md',
  text: 'txt',
  json: 'json',
}

const MIME_TYPES: Record<MinutesFormat, string> = {
  // charset を明示しないと Windows で文字化けする環境がある
  markdown: 'text/markdown;charset=utf-8',
  text: 'text/plain;charset=utf-8',
  json: 'application/json;charset=utf-8',
}

export function buildMinutes(meeting: Meeting, format: MinutesFormat): string {
  switch (format) {
    case 'markdown':
      return buildMinutesMarkdown(meeting)
    case 'text':
      return buildMinutesText(meeting)
    case 'json':
      return buildMinutesJson(meeting)
  }
}

export function prepareMinutesExport(meeting: Meeting, format: MinutesFormat): ShareableFile {
  const content = buildMinutes(meeting, format)
  const name = `${sanitizeFileName(meeting.title, '議事録')}_${fileStamp(meeting.startedAt)}`

  /*
   * BOM (U+FEFF) はプレーンテキストにのみ付ける。
   *
   *   text : Windows のメモ帳や Excel での文字化けを防ぐため付ける
   *   md   : 付けない。CommonMark の見出しは行頭に # が必要で、U+FEFF は
   *          空白として扱われないため、BOM を読み捨てない処理系
   *          （marked / markdown-it など）では 1 行目の「# 会議名」が
   *          見出しではなく段落になってしまう
   *   json : 仕様上付けないほうが安全
   *
   * 値の側は不可視文字をソースに直接書かないようエスケープで記述している。
   */
  const bom = format === 'text' ? '\uFEFF' : ''

  return {
    blob: new Blob([bom + content], { type: MIME_TYPES[format] }),
    fileName: `${name}.${EXTENSIONS[format]}`,
  }
}
