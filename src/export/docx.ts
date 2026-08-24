/**
 * Word (.docx) の書き出し。
 *
 * .docx は zip の中に XML を並べたもの。必要な最小構成は次の 4 つで、
 * これだけで Word / Pages / Google ドキュメントが開ける。
 *
 *   [Content_Types].xml            … どの拡張子がどの種類かの対応表
 *   _rels/.rels                    … 文書の入口がどれかを示す関係定義
 *   word/document.xml              … 本文
 *   word/_rels/document.xml.rels   … 本文からの参照（空でも置く）
 *
 * 外部ライブラリ（docx など数百KB）は足さない。オフライン方針では
 * バンドルに載る全バイトが端末の容量と起動時間になる。
 *
 * **styles.xml は同梱しない。** 代わりに見出しの体裁を段落ごとに直接指定する。
 * スタイル定義を持たずに `<w:pStyle w:val="Heading1"/>` だけ書くと、
 * 参照先が無いので Word は既定の書式で描く。つまり見出しが本文と同じ見た目になり、
 * 「章立てのない一枚の平文」が出てくる。
 */

import { formatDateTime, formatTimecode, fileStamp, sanitizeFileName } from '../core/format'
import { MARKER_LABELS, type Meeting } from '../core/types'
import { orderSegments } from '../core/segments'
import type { ShareableFile } from './share'
import { buildZip } from './zip'

/** XML に入れてはいけない文字を逃がす。 */
function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * XML に置けない文字を落とす。
 *
 * 1 文字でも混じると Word は文書全体を「読み取れない内容」として開かない。
 * 落とすのは次の 3 つ。
 *
 *   - 制御文字（タブ・改行・復帰は許されるので残す）
 *   - 対になっていないサロゲート。絵文字が途中で切れた文字列などで生じ、
 *     UTF-8 に符号化できないため書き出し自体が壊れる
 *   - U+FFFE / U+FFFF（XML 1.0 が明示的に禁じている）
 *
 * 正規表現ではなく 1 文字ずつ見る。「前の文字が高位サロゲートでなければ」と
 * いう条件を正規表現で書くと、孤立した下位サロゲートが連続したときに
 * 2 つ目以降が残る（一致は重ならないため、直前の文字を条件に入れると
 * その文字ごと消費して次の判定の起点がずれる）。
 * 後読みを使えば書けるが、対応していない実行環境では
 * **読み込み時の構文エラーとなり、アプリ全体が起動しなくなる**。
 */
function stripInvalid(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)

    // 制御文字（タブ・改行・復帰は残す）
    if (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue
    if (code === 0xfffe || code === 0xffff) continue

    // 高位サロゲート: 直後が下位なら 2 文字で 1 つの字として通す
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!
        i += 1
      }
      continue
    }

    // 対になっていない下位サロゲート
    if (code >= 0xdc00 && code <= 0xdfff) continue

    out += text[i]!
  }
  return out
}


function safe(text: string): string {
  return escapeXml(stripInvalid(text))
}

// ---------------------------------------------------------------------------
// 段落
// ---------------------------------------------------------------------------

type Level = 'title' | 'heading' | 'body' | 'note'

/**
 * 文字の体裁。w:sz は「ハーフポイント」なので、36 なら 18pt。
 * 要素の並びは規格で決まっている（b → color → sz → szCs）。
 */
const RUN_PROPS: Record<Level, string> = {
  title: '<w:rPr><w:b/><w:sz w:val="36"/><w:szCs w:val="36"/></w:rPr>',
  heading: '<w:rPr><w:b/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>',
  body: '',
  note: '<w:rPr><w:color w:val="666666"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>',
}

/**
 * 段落の体裁。
 *
 * 見出しには keepNext を付ける。付けないと見出しだけがページ末尾に残り、
 * 中身が次のページへ送られる。並びは規格どおり keepNext → spacing。
 */
const PARA_PROPS: Record<Level, string> = {
  title: '<w:pPr><w:keepNext/><w:spacing w:after="120"/></w:pPr>',
  heading: '<w:pPr><w:keepNext/><w:spacing w:before="240" w:after="80"/></w:pPr>',
  body: '',
  note: '<w:pPr><w:spacing w:before="240"/></w:pPr>',
}

function paragraph(text: string, level: Level = 'body'): string {
  // 空段落は行送りとして使う
  const run = text ? `<w:r>${RUN_PROPS[level]}<w:t xml:space="preserve">${safe(text)}</w:t></w:r>` : ''
  return `<w:p>${PARA_PROPS[level]}${run}</w:p>`
}

/** 時刻などの前置きを太字にした 1 行。 */
function paragraphWithLead(lead: string, body: string): string {
  return (
    '<w:p><w:r><w:rPr><w:b/></w:rPr>' +
    `<w:t xml:space="preserve">${safe(lead)}</w:t></w:r>` +
    `<w:r><w:t xml:space="preserve">${safe(body)}</w:t></w:r></w:p>`
  )
}

// ---------------------------------------------------------------------------
// 固定の部品
// ---------------------------------------------------------------------------

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`

const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

/**
 * 本文からの参照。いまは何も参照しないが、空でも置いておく。
 * 無い構成を受け付けない読み手があるため、数百バイトで避けられる危険は避ける。
 */
const DOCUMENT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`

// ---------------------------------------------------------------------------
// 本文
// ---------------------------------------------------------------------------

export function buildDocumentXml(meeting: Meeting): string {
  const body: string[] = []

  body.push(paragraph(meeting.title, 'title'))
  body.push(
    paragraph(
      `${formatDateTime(meeting.startedAt)}　${meeting.durationMs > 0 ? formatTimecode(meeting.durationMs) : ''}`,
    ),
  )

  /*
   * まとめ（抽出型サマリー）を先頭に置く。
   * 受け取った人が最初に読むのは「何が決まって、誰が何をするか」。
   */
  if (meeting.summary) {
    const s = meeting.summary
    const section = (heading: string, items: string[]) => {
      if (items.length === 0) return
      body.push(paragraph(heading, 'heading'))
      for (const item of items) body.push(paragraph(`・${item}`))
    }
    section('議題', s.topics)
    section('決定事項', s.decisions)
    if (s.todos.length > 0) {
      body.push(paragraph('ToDo', 'heading'))
      for (const todo of s.todos) {
        const tags = [todo.assignee, todo.due].filter(Boolean).join(' / ')
        // 担当者と期限は先に出す（一覧として拾い読みできるようにする）
        if (tags) body.push(paragraphWithLead(`□　${tags}　`, todo.text))
        else body.push(paragraph(`□　${todo.text}`))
      }
    }
    section('保留・持ち帰り', s.pending)
  }

  // 打刻（種別ごと）
  const kinds = [...new Set(meeting.markers.map((m) => m.kind))]
  for (const kind of kinds) {
    const items = meeting.markers.filter((m) => m.kind === kind)
    if (items.length === 0) continue
    body.push(paragraph(`${MARKER_LABELS[kind]}（打刻）`, 'heading'))
    for (const marker of items) {
      body.push(
        paragraphWithLead(`${formatTimecode(marker.atMs)}　`, marker.note?.trim() || '（メモなし）'),
      )
    }
  }

  if (meeting.notes?.trim()) {
    body.push(paragraph('メモ', 'heading'))
    for (const line of meeting.notes.trim().split('\n')) body.push(paragraph(line))
  }

  body.push(paragraph('発言記録', 'heading'))
  const segments = orderSegments(meeting.segments)
  if (segments.length === 0) {
    body.push(paragraph('文字起こしはまだ行われていません。'))
  } else {
    /*
     * 話者が付いていなければ話者欄を出さない。
     * 出すと全行が「話者不明」で始まり、本文が読みにくくなる。
     */
    const hasSpeakers = segments.some((segment) => segment.speakerKey)
    for (const segment of segments) {
      const speaker = hasSpeakers
        ? (meeting.participants.find((p) => p.speakerKey === segment.speakerKey)?.displayName ??
            segment.speakerKey ??
            '話者不明')
        : ''
      const lead = hasSpeakers
        ? `${formatTimecode(segment.startMs)}　${speaker}：`
        : `${formatTimecode(segment.startMs)}　`
      body.push(paragraphWithLead(lead, segment.text))
    }
  }

  body.push(
    paragraph(
      `Minute Taker v${__APP_VERSION__} で作成（音声は端末内でのみ処理されています）`,
      'note',
    ),
  )

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${body.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body>
</w:document>`
}

export function buildDocx(meeting: Meeting): Blob {
  const zip = buildZip([
    // [Content_Types].xml は先頭に置く（OPC の決まり）
    { path: '[Content_Types].xml', content: CONTENT_TYPES },
    { path: '_rels/.rels', content: ROOT_RELS },
    { path: 'word/document.xml', content: buildDocumentXml(meeting) },
    { path: 'word/_rels/document.xml.rels', content: DOCUMENT_RELS },
  ])
  return new Blob([zip], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  })
}

export function prepareDocxExport(meeting: Meeting): ShareableFile {
  return {
    blob: buildDocx(meeting),
    fileName: `${sanitizeFileName(meeting.title, '議事録')}_${fileStamp(meeting.startedAt)}.docx`,
  }
}
