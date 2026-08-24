/**
 * 用語集（置換辞書）。
 *
 * 社名・製品名・人名は音声認識がまず取り違える。会議のたびに同じ誤りを
 * 手で直すのは現実的でないので、「この表記が出たらこう直す」を覚えておく。
 *
 * 認識前にヒントを与える方式（initial_prompt）は採らない。
 * transformers.js v4 に prompt_ids の受け口が無く、decoder_input_ids を
 * 自前で組むとタイムスタンプの復号が壊れるため（docs/ROADMAP.md 参照）。
 */

import { shortId } from '../core/ids'
import { createLogger } from '../core/logger'
import { kvGet, kvSet } from './db'

const log = createLogger('glossary')

const KEY = 'glossary'

export interface GlossaryEntry {
  id: string
  /** 認識結果に現れる誤った表記。 */
  wrong: string
  /** 置き換えたい正しい表記。 */
  correct: string
  enabled: boolean
  createdAt: number
}

/**
 * 読めなかったら投げる。
 *
 * **書き戻す土台にするときは必ずこちらを使う。** loadGlossary は読めなかった
 * ときに [] を返すので、その戻り値へ 1 件足して保存すると
 * **保存済みの用語集が丸ごと消える**。
 */
export async function loadGlossaryOrThrow(): Promise<GlossaryEntry[]> {
  const stored = await kvGet<GlossaryEntry[]>(KEY)
  return Array.isArray(stored) ? stored : []
}

export async function loadGlossary(): Promise<GlossaryEntry[]> {
  try {
    return await loadGlossaryOrThrow()
  } catch (err) {
    // 読めなくても文字起こしは続けられる（置換が効かないだけ）。
    // ただし**この戻り値を土台にして保存してはいけない**（上を使うこと）
    log.warn('用語集を読み込めませんでした', err)
    return []
  }
}

export async function saveGlossary(entries: GlossaryEntry[]): Promise<void> {
  await kvSet(KEY, entries)
  log.info('用語集を保存しました', { count: entries.length })
}

export function newEntry(wrong: string, correct: string): GlossaryEntry {
  return {
    id: shortId('gl'),
    wrong: wrong.trim(),
    correct: correct.trim(),
    enabled: true,
    createdAt: Date.now(),
  }
}

/**
 * 登録してよい組み合わせかを調べる。
 *
 * 置換後に置換前が含まれていると、適用のたびに増え続ける
 * （「AI」→「AI技術」を 2 回当てると「AI技術技術」）。
 * 文字起こしのたびに自動で当たるので、気付いたときには手遅れになる。
 */
export function validateEntry(wrong: string, correct: string): string | null {
  const from = wrong.trim()
  const to = correct.trim()

  if (!from) return '置き換える前の表記を入力してください'
  if (!to) return '置き換えた後の表記を入力してください'
  if (from === to) return '同じ表記です'
  if (to.includes(from)) {
    return '置き換えた後の表記に、前の表記が含まれています（適用するたびに増えてしまいます）'
  }
  return null
}

/**
 * 用語集を当てる。
 *
 * 置き換えた部分は読み飛ばして先へ進む（置き換え結果の中を再度探さない）。
 * 長い表記から先に当てるのは、短い表記に食われて意図しない位置で
 * 切れるのを防ぐため（「東京支店」と「東京」なら前者を先に）。
 */
export function applyGlossary(text: string, entries: readonly GlossaryEntry[]): string {
  const active = entries
    .filter((entry) => entry.enabled && entry.wrong && !entry.correct.includes(entry.wrong))
    .sort((a, b) => b.wrong.length - a.wrong.length)

  let result = text
  for (const entry of active) {
    let out = ''
    let index = 0
    for (;;) {
      const found = result.indexOf(entry.wrong, index)
      if (found < 0) {
        out += result.slice(index)
        break
      }
      out += result.slice(index, found) + entry.correct
      index = found + entry.wrong.length
    }
    result = out
  }
  return result
}
