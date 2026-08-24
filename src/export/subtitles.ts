/**
 * 字幕形式（SRT / VTT）の書き出し。
 *
 * 会議の録画に字幕を載せる、動画編集ソフトへ持ち込む、といった用途向け。
 * 発言と時刻さえあれば作れるので、話者の識別（Phase 3）を待たずに出せる。
 */

import { fileStamp, sanitizeFileName } from '../core/format'
import type { Meeting, Segment } from '../core/types'
import { orderSegments } from '../core/segments'
import type { ShareableFile } from './share'

export type SubtitleFormat = 'srt' | 'vtt'

/**
 * 字幕の時刻表記。
 *
 * SRT は `00:00:01,500`（カンマ）、VTT は `00:00:01.500`（ピリオド）。
 * ここを取り違えると、多くの再生ソフトが「字幕が無い」として黙って無視する。
 */
function timestamp(ms: number, format: SubtitleFormat): string {
  const clamped = Math.max(0, Math.round(ms))
  const hours = Math.floor(clamped / 3_600_000)
  const minutes = Math.floor((clamped % 3_600_000) / 60_000)
  const seconds = Math.floor((clamped % 60_000) / 1000)
  const millis = clamped % 1000
  const pad = (value: number, width = 2) => String(value).padStart(width, '0')
  const separator = format === 'srt' ? ',' : '.'
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}${separator}${pad(millis, 3)}`
}

/** 話者名（付いていれば）。 */
function speakerOf(meeting: Meeting, segment: Segment): string | undefined {
  if (!segment.speakerKey) return undefined
  const found = meeting.participants.find((p) => p.speakerKey === segment.speakerKey)
  return found?.displayName ?? segment.speakerKey
}

interface Cue {
  start: number
  end: number
  text: string
  /** 並べ替えても話者を取り違えないよう、元の発言を持ち歩く。 */
  segment: Segment
}

/**
 * 表示できる字幕にそろえる。
 *
 * 終了が開始以前だと表示されない実装が多いので、最低 500ms は確保する。
 * 次の発言と重なる場合は手前で切る（重なると読めなくなる）。
 */
function normalize(segments: readonly Segment[]): Cue[] {
  const sorted = orderSegments(segments)
  return sorted.map((segment, index) => {
    const next = sorted[index + 1]
    let end = Math.max(segment.endMs, segment.startMs + 500)
    if (next && end > next.startMs) end = Math.max(segment.startMs + 1, next.startMs)
    return { start: segment.startMs, end, text: segment.text.trim(), segment }
  })
}

/**
 * 字幕の本文として安全な形にする。
 *
 * VTT は本文を HTML に近い規則で読むため、`<` から始まる並びをタグとして
 * 解釈する。認識結果に `<` が混じると、そこから先が表示されなくなる。
 * SRT にはこの規則が無いので触らない（余計な &amp; がそのまま見えてしまう）。
 *
 * 改行は 1 つの字幕の中では認められるが、空行は字幕の区切りになる。
 * 空行が混じると以降のすべてがずれるので潰す。
 */
function safeCueText(text: string, format: SubtitleFormat): string {
  const collapsed = text.replace(/\r?\n\s*\r?\n+/g, '\n').trim()
  if (format === 'srt') return collapsed
  return collapsed.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function buildSubtitles(meeting: Meeting, format: SubtitleFormat): string {
  const segments = (meeting.segments ?? []).filter((s) => s.text.trim())
  const lines: string[] = []

  if (format === 'vtt') {
    lines.push('WEBVTT', '')
  }

  normalize(segments).forEach((cue, index) => {
    const speaker = speakerOf(meeting, cue.segment)
    const body = safeCueText(cue.text, format)

    // SRT は通し番号が必要。VTT では任意だが、あっても害はないので揃える
    lines.push(String(index + 1))
    lines.push(`${timestamp(cue.start, format)} --> ${timestamp(cue.end, format)}`)
    lines.push(speaker ? `${safeCueText(speaker, format)}: ${body}` : body)
    lines.push('')
  })

  return lines.join('\n')
}

export function prepareSubtitleExport(meeting: Meeting, format: SubtitleFormat): ShareableFile {
  const content = buildSubtitles(meeting, format)
  const name = `${sanitizeFileName(meeting.title, '字幕')}_${fileStamp(meeting.startedAt)}.${format}`
  return {
    blob: new Blob([content], {
      // charset を明示しないと、環境によっては文字化けする
      type: format === 'srt' ? 'application/x-subrip;charset=utf-8' : 'text/vtt;charset=utf-8',
    }),
    fileName: name,
  }
}
