/**
 * 無音区間の判定。
 *
 * 目的は 2 つ。
 *   1. 無音に推論を掛けない（1 区間ぶんの時間と発熱が丸ごと無駄になる）
 *   2. 無音に対して Whisper が幻の文字列を返すのを防ぐ
 *      （合成音での確認でも、無音に近い区間から実在しない語が出た）
 *
 * **判定は極端に慎重にしてある。** 発話を無音と誤って捨てると、
 * その部分は二度と出てこない。取りこぼしても「速くならない」だけなので、
 * 迷ったら無音と見なさない側に倒す。
 *
 * **vad.ts との違い。** 発話区間の検出そのものは vad.ts が担う（暗騒音を
 * 実測して基準を決める方式）。こちらは vad.ts が選んだ区間をもう一度見る
 * 保険で、通常は何も外さない。効くのは **VAD が判定を諦めて全体を
 * 1 区間として返したとき**（TranscribeController の vad.fallback）。
 * 役割が違うので両方ある。
 */

/** 判定に使う窓の長さ。20ms は音声処理で一般的な単位。 */
const FRAME_MS = 20

/**
 * 「明らかに無音」と見なす上限。
 *
 * 振幅 0.01 は約 -40dBFS。人の声が入っていればマイクが遠くても超える。
 * 自動ゲイン調整が効いた環境の暗騒音はこれを超えることがあるが、
 * その場合は「無音と判定しない」だけで害はない。
 */
const PEAK_LIMIT = 0.01
/** 実効値の上限。単発の物音だけで無音判定を外さないための併用条件。 */
const RMS_LIMIT = 0.003

export interface SilenceCheck {
  silent: boolean
  /** 最大振幅。ログに残して閾値の妥当性を後から検証できるようにする。 */
  peak: number
  /** 実効値。 */
  rms: number
}

/**
 * この区間が「明らかな無音」かを調べる。
 *
 * 全サンプルを見る。16kHz の 60 秒で 96 万点だが、単純な加算なので
 * 数ミリ秒で終わる（推論の数千分の 1）。
 */
export function checkSilence(pcm: Float32Array): SilenceCheck {
  if (pcm.length === 0) return { silent: true, peak: 0, rms: 0 }

  let peak = 0
  let sum = 0
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i]!
    const abs = v < 0 ? -v : v
    if (abs > peak) peak = abs
    sum += v * v
  }
  const rms = Math.sqrt(sum / pcm.length)

  return { silent: peak < PEAK_LIMIT && rms < RMS_LIMIT, peak, rms }
}

/**
 * 先頭と末尾の無音を削る。
 *
 * 区間の大半が無音でも、真ん中に発話があれば推論は必要になる。
 * ただし前後の無音を渡すと、そこから幻の文字列が出やすい。
 * 削った長さは呼び出し側が時刻の補正に使う。
 *
 * 削りすぎないよう、前後に余白（100ms）を残す。ぴったり切ると
 * 語頭の子音が欠ける。
 */
export function trimSilence(
  pcm: Float32Array,
  sampleRate: number,
): { pcm: Float32Array; offsetSamples: number } {
  const frame = Math.max(1, Math.round((FRAME_MS / 1000) * sampleRate))
  const margin = Math.round(0.1 * sampleRate)

  /*
   * 1 枠に満たない長さは触らない。
   *
   * 触ると末尾の走査が負の位置から始まり、切り出しの範囲が反転して
   * 空の音声を返す。短いだけで中身のある区間を失うことになる。
   */
  if (pcm.length <= frame) return { pcm, offsetSamples: 0 }

  const loud = (start: number): boolean => {
    const end = Math.min(pcm.length, start + frame)
    for (let i = start; i < end; i++) {
      const v = pcm[i]!
      if (v > PEAK_LIMIT || v < -PEAK_LIMIT) return true
    }
    return false
  }

  /*
   * どの枠も基準を超えなかった場合は削らない。
   *
   * checkSilence は「振幅が小さくても実効値が大きい」音（一定の唸りなど）を
   * 無音と見なさない。その場合ここでは削る場所が見つからないが、空を返しては
   * いけない。**音声の無い区間を推論に渡すと、そこで処理全体が失敗する。**
   */
  let first = 0
  while (first < pcm.length && !loud(first)) first += frame
  if (first >= pcm.length) return { pcm, offsetSamples: 0 }

  let last = pcm.length - frame
  while (last > first && !loud(last)) last -= frame

  const start = Math.max(0, first - margin)
  const end = Math.min(pcm.length, last + frame + margin)
  if (start === 0 && end === pcm.length) return { pcm, offsetSamples: 0 }

  return { pcm: pcm.slice(start, end), offsetSamples: start }
}
