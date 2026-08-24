/**
 * サマリーの生成と、会議レコードへの書き戻し。
 *
 * 抽出そのものは extract.ts（純粋な文字処理）に置き、こちらが保存を受け持つ。
 * 分けているのは、抽出規則を Node だけで試せるようにするため
 * （npm run test:summary。IndexedDB を引き込むと試せなくなる）。
 */

import { createLogger } from '../core/logger'
import type { Summary } from '../core/types'
import { invalidateMeetings } from '../state/app'
import { getMeeting, patchMeeting } from '../storage/meetings'
import { buildSummary, isEmptySummary } from './extract'

const log = createLogger('summary')

/** 消せる項目の区分。 */
export type SummaryBucket = 'topics' | 'decisions' | 'pending' | 'todos'

/**
 * サマリーを作って保存する。
 *
 * 何も抜き出せなかった場合も保存する（結果が空であることと、
 * まだ試していないことは別の状態。空を保存しないと「押しても何も起きない」
 * ように見える）。
 */
export async function generateSummary(meetingId: string): Promise<Summary> {
  const meeting = await getMeeting(meetingId)
  if (!meeting) throw new Error('会議が見つかりません')

  const summary = buildSummary(meeting)
  await patchMeeting(meetingId, (m) => ({ ...m, summary }))
  invalidateMeetings()

  log.info('サマリーを作りました', {
    meetingId,
    topics: summary.topics.length,
    decisions: summary.decisions.length,
    todos: summary.todos.length,
    pending: summary.pending.length,
    empty: isEmptySummary(summary),
  })
  return summary
}

/**
 * 項目を 1 件消す。
 *
 * 消せることが要点。規則で拾うので拾い過ぎることがあり、
 * 直せない一覧は結局使われない。
 *
 * ## 添字で消さない
 *
 * 以前は議題・決定事項・保留を **配列の添字** で消していた。画面が渡すのは
 * 描画した時点の添字なので、消えて並びが詰まる前にもう 1 件タップすると
 * **別の項目が消える**（消してから画面が読み直すまでの間に押せてしまう）。
 * まとめは「拾い過ぎたものを消して整える」ための一覧なので、
 * 消す操作が別のものを消すのでは使えない。
 *
 * 本文そのもので引く。同じ本文は種別ごとに 1 件しか入らない
 * （summary/extract.ts の push が重複を弾いている）ので、これで一意に決まる。
 */
export async function removeSummaryItem(
  meetingId: string,
  bucket: SummaryBucket,
  /** todos は SummaryTodo.id、それ以外は項目の本文そのもの。 */
  key: string,
): Promise<void> {
  await patchMeeting(meetingId, (m) => {
    if (!m.summary) return m
    const summary: Summary = { ...m.summary }

    if (bucket === 'todos') {
      summary.todos = summary.todos.filter((todo) => todo.id !== key)
    } else {
      summary[bucket] = summary[bucket].filter((text) => text !== key)
    }
    return { ...m, summary }
  })
  invalidateMeetings()
}

/** サマリーを丸ごと捨てる。 */
export async function clearSummary(meetingId: string): Promise<void> {
  await patchMeeting(meetingId, (m) => {
    const next = { ...m }
    delete next.summary
    return next
  })
  invalidateMeetings()
}
