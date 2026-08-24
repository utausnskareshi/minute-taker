/**
 * 印刷経路（PDF の代わり）。
 *
 * PDF に日本語を埋め込むには CJK フォント（10MB 前後）をアプリに抱える
 * 必要がある。印刷に流せば端末のフォントを使えるので、追加の容量はゼロで、
 * iOS / Android とも印刷画面から「PDF として保存」できる。
 *
 * 別ウィンドウは開かない。ホーム画面から起動した PWA では
 * window.open が塞がれることがあり、無反応になる。
 * いまの文書の中に印刷用の内容を差し込み、印刷のときだけ
 * そちらを見せる（styles/global.css の @media print）。
 */

import { formatDateTime, formatTimecode } from '../core/format'
import { MARKER_LABELS, type Meeting } from '../core/types'
import { orderSegments } from '../core/segments'
import { createLogger } from '../core/logger'

const log = createLogger('export')

const ROOT_ID = 'mt-print-root'
const PRINTING_CLASS = 'is-printing'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 印刷用の HTML。画面表示とは別に、紙で読みやすい形に組み直す。
 *
 * 中身を確かめられるように公開している。printMinutes は window.print() を
 * 呼ぶので、確認のために呼ぶと印刷画面が開いて操作できなくなる。
 */
export function buildPrintHtml(meeting: Meeting): string {
  const parts: string[] = []

  parts.push(`<h1>${escapeHtml(meeting.title)}</h1>`)
  parts.push(
    `<p class="print__meta">${escapeHtml(formatDateTime(meeting.startedAt))}` +
      (meeting.durationMs > 0 ? ` ／ ${formatTimecode(meeting.durationMs)}` : '') +
      '</p>',
  )

  /*
   * まとめ（抽出型サマリー）を先頭に置く。
   * 紙に出すと 1 枚目に来るので、結論から読めることが特に効く。
   */
  if (meeting.summary) {
    const s = meeting.summary
    const section = (heading: string, items: string[]) => {
      if (items.length === 0) return
      parts.push(`<h2>${escapeHtml(heading)}</h2>`, '<ul>')
      for (const item of items) parts.push(`<li>${escapeHtml(item)}</li>`)
      parts.push('</ul>')
    }
    section('議題', s.topics)
    section('決定事項', s.decisions)
    if (s.todos.length > 0) {
      parts.push('<h2>ToDo</h2>', '<ul>')
      for (const todo of s.todos) {
        const tags = [todo.assignee, todo.due].filter(Boolean).join(' / ')
        parts.push(
          `<li>☐ ${escapeHtml(todo.text)}` +
            (tags ? ` <span class="print__time">${escapeHtml(tags)}</span>` : '') +
            '</li>',
        )
      }
      parts.push('</ul>')
    }
    section('保留・持ち帰り', s.pending)
  }

  const kinds = [...new Set(meeting.markers.map((m) => m.kind))]
  for (const kind of kinds) {
    const items = meeting.markers.filter((m) => m.kind === kind)
    if (items.length === 0) continue
    parts.push(`<h2>${escapeHtml(MARKER_LABELS[kind])}（打刻）</h2>`)
    parts.push('<ul>')
    for (const marker of items) {
      parts.push(
        `<li><span class="print__time">${formatTimecode(marker.atMs)}</span>` +
          `${escapeHtml(marker.note?.trim() || '（メモなし）')}</li>`,
      )
    }
    parts.push('</ul>')
  }

  if (meeting.notes?.trim()) {
    parts.push('<h2>メモ</h2>')
    parts.push(`<p class="print__notes">${escapeHtml(meeting.notes.trim())}</p>`)
  }

  parts.push('<h2>発言記録</h2>')
  const segments = orderSegments(meeting.segments)
  if (segments.length === 0) {
    parts.push('<p>文字起こしはまだ行われていません。</p>')
  } else {
    // 話者が付いていなければ話者欄を出さない（全行が「話者不明」になる）
    const hasSpeakers = segments.some((segment) => segment.speakerKey)
    parts.push('<dl class="print__transcript">')
    for (const segment of segments) {
      const speaker = hasSpeakers
        ? (meeting.participants.find((p) => p.speakerKey === segment.speakerKey)?.displayName ??
            segment.speakerKey ??
            '話者不明')
        : ''
      parts.push(
        `<dt><span class="print__time">${formatTimecode(segment.startMs)}</span>` +
          (speaker ? escapeHtml(speaker) : '') +
          '</dt>',
      )
      parts.push(`<dd>${escapeHtml(segment.text)}</dd>`)
    }
    parts.push('</dl>')
  }

  parts.push(
    `<p class="print__footer">Minute Taker v${__APP_VERSION__} で作成` +
      '（音声は端末内でのみ処理されています）</p>',
  )

  return parts.join('')
}

/** 後片付け。印刷が終わっても差し込んだ内容を残さない。 */
function cleanup(): void {
  document.body.classList.remove(PRINTING_CLASS)
  document.getElementById(ROOT_ID)?.remove()
}

/**
 * 印刷画面を開く。
 *
 * 印刷が終わったか取り消されたかは区別できない（afterprint はどちらでも
 * 発火する）。どちらにしても差し込んだ内容は片付ける。
 */
export function printMinutes(meeting: Meeting): void {
  cleanup()

  const root = document.createElement('div')
  root.id = ROOT_ID
  root.className = 'print-root'
  root.innerHTML = buildPrintHtml(meeting)
  document.body.appendChild(root)
  document.body.classList.add(PRINTING_CLASS)

  /*
   * afterprint が来ない環境（古い Safari など）でも残さないよう、
   * 保険の後片付けを仕掛ける。印刷画面が開いている間は
   * タイマーが止まる端末があるため、時間は長めに取る。
   */
  const done = () => {
    window.removeEventListener('afterprint', done)
    clearTimeout(timer)
    cleanup()
  }
  const timer = setTimeout(done, 60_000)
  window.addEventListener('afterprint', done)

  try {
    window.print()
  } catch (err) {
    log.warn('印刷画面を開けませんでした', err)
    done()
  }
}
