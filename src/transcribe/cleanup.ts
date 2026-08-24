/**
 * 認識結果の後始末。
 *
 * Whisper は、無音や短い断片に対して **実在しない語** を返す。学習データに
 * 多い定型句（動画の締めの挨拶など）が出るほか、同じ語のループに入って
 * 同じ行が延々と並ぶこともある。生成側の抑制（repetition_penalty）で
 * 減らせるが、ゼロにはならない。ここは最後の網。
 *
 * ## 消しすぎない
 *
 * **発言を誤って消すと二度と戻らない。** 一方、幻聴が残っても読めば分かる。
 * よって全ての判断は「疑わしければ残す」側へ倒す。具体的には
 *
 *   - 定型句は **本文がまるごと一致** したときだけ落とす。部分一致では落とさない
 *     （「ご視聴ありがとうございました、と司会が言った」は本物の発言）
 *   - 「ありがとうございました」単体は **落とさない**。会議の締めで普通に出る
 *   - 畳むのは **隣り合った同じ本文** だけ。時間が離れた同じ相槌は別の発言
 *
 * ## ここでやらないこと
 *
 * 1 つの本文の中で同じ語が繰り返される形（「テストテストテスト…」）は
 * 触らない。本当に繰り返した発言と区別できず、消すと数が合わなくなる。
 * これは生成側の repetition_penalty で防ぐ担当。
 */

/** 後始末の対象。会議の発言でも字幕でも使えるよう、最小限だけ要求する。 */
export interface CleanupSegment {
  startMs: number
  endMs: number
  text: string
}

/**
 * 幻聴として落とす定型句。
 *
 * 動画の書き起こしが学習データに多いことに由来する。**会議では出ない**
 * ものだけを挙げる。判断に迷うもの（「ありがとうございました」
 * 「よろしくお願いします」）は入れない。会議で普通に発される。
 */
const HALLUCINATION_PHRASES: readonly string[] = [
  'ご視聴ありがとうございました',
  'ご視聴ありがとうございます',
  'ご視聴いただきありがとうございました',
  'ご視聴いただきありがとうございます',
  '最後までご視聴いただきありがとうございました',
  'ご覧いただきありがとうございました',
  'ご覧いただきありがとうございます',
  'チャンネル登録お願いします',
  'チャンネル登録をお願いします',
  '高評価とチャンネル登録をお願いします',
  '高評価チャンネル登録お願いします',
  '次回もお楽しみに',
  'また次回お会いしましょう',
  'thanks for watching',
  'thank you for watching',
  'please subscribe',
  'subscribe to my channel',
]

/**
 * 比べるための正規化。
 *
 * 幻聴は句読点や記号の付き方が毎回わずかに違う。そこを揃えないと
 * 一覧に挙げた語がすり抜ける。**畳み込みの判定にも同じ関数を使う**
 * （別々に書くと、片方だけ直したときに挙動がずれる）。
 */
export function normalizeForCompare(text: string): string {
  return (
    text
      .trim()
      .toLowerCase()
      /*
       * 記号と空白だけを落とす。全角スペースも含める。
       *
       * **長音記号「ー」と「〜」は落とさない。** 語の一部であって記号ではない。
       * 落とすと「メール」と「メル」が同じ語になり、隣り合ったときに
       * 片方が消える。畳み込みは発言を 1 つ減らす操作なので、
       * 同じかどうかの判定は厳しい側に倒す。
       */
      .replace(/[\s、。，．,.!！?？…・「」『』（）()\-―"'`]/g, '')
  )
}

const NORMALIZED_PHRASES = new Set(HALLUCINATION_PHRASES.map(normalizeForCompare))

/** その本文が、丸ごと幻聴の定型句か。 */
export function isHallucination(text: string): boolean {
  const key = normalizeForCompare(text)
  if (key.length === 0) return true
  return NORMALIZED_PHRASES.has(key)
}

/**
 * 隣り合っているとみなす間隔。
 *
 * ループで出た行は前の行に張り付いて返る。一方、人が同じ相槌を
 * 繰り返す場合は必ず間が空く。0.8 秒は「息継ぎより短い」目安。
 */
const ADJACENT_GAP_MS = 800

export interface CleanupResult<T extends CleanupSegment> {
  segments: T[]
  /** 定型句として落とした件数。 */
  droppedPhrases: number
  /** 畳み込みで消えた件数。 */
  collapsedRepeats: number
}

/**
 * 幻聴を落とし、隣り合った同じ本文を 1 つに畳む。
 *
 * 畳んだときは **時間の範囲を広げて引き継ぐ**。捨てるだけだと、その間の
 * 音声に対応する発言が無くなり、再生位置から本文を引けなくなる。
 *
 * 何度掛けても結果が変わらない（べき等）。呼び出し側が区間ごとに
 * 積み増しながら繰り返し掛けても安全にしてある。
 */
export function cleanupSegments<T extends CleanupSegment>(input: readonly T[]): CleanupResult<T> {
  const segments: T[] = []
  let droppedPhrases = 0
  let collapsedRepeats = 0

  for (const segment of input) {
    if (isHallucination(segment.text)) {
      droppedPhrases += 1
      continue
    }

    const last = segments[segments.length - 1]
    if (
      last &&
      normalizeForCompare(last.text) === normalizeForCompare(segment.text) &&
      segment.startMs - last.endMs <= ADJACENT_GAP_MS
    ) {
      // 同じ本文が張り付いて続いた。時間だけ伸ばして 1 件にまとめる
      segments[segments.length - 1] = { ...last, endMs: Math.max(last.endMs, segment.endMs) }
      collapsedRepeats += 1
      continue
    }

    segments.push(segment)
  }

  return { segments, droppedPhrases, collapsedRepeats }
}
