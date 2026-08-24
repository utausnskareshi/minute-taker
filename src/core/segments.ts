/**
 * 発言の並び。
 *
 * 表示と書き出しは必ずここを通す。
 *
 * 文字起こしは時刻の昇順に書き込むので、通常は並べ替えるまでもない。
 * ただし「通常は」に頼ると、そうでない場合に **黙って順序の壊れた議事録**が
 * 出る。読み手はそれを誤りと気付けない（時刻は書いてあるが、人は並び順を
 * 信じて読む）。取り込んだデータや将来の編集機能でも崩れうるので、
 * 出口でそろえる。
 */

import type { Segment } from './types'

export function orderSegments(segments: readonly Segment[] | undefined): Segment[] {
  if (!segments || segments.length === 0) return []
  return [...segments].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)
}
