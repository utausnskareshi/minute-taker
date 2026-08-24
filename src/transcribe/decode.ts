/**
 * 音声を「16kHz・モノラルの PCM」に変換する。
 *
 * Whisper が受け付ける形はこれだけで、ここを外すと結果が無音になる。
 *
 * 変換は **メインスレッドで行う**。decodeAudioData は Worker では使えない。
 *
 * ## メモリ
 *
 * 16kHz モノラルの float32 は 1 秒あたり 64KB、1 時間で約 230MB になる。
 * decodeAudioData はパート全体を一度にメモリへ載せるため、長い会議を
 * 1 パートで録ると端末を圧迫する。
 *
 * これは**録音側で解いてある**。録音は 20 分でパートを区切るので
 * （audio/recorder.ts の MAX_PART_MS）、1 回のデコードは約 76MB で頭打ちになる。
 * コンテナを自前で切り分ける必要は無い。
 *
 * 下の警告が出るのは、その仕組みが入る前に録音したものか、
 * 20 分を超える音声を取り込んだ場合。
 */

import { createLogger } from '../core/logger'
import { TARGET_SAMPLE_RATE } from './protocol'

const log = createLogger('transcribe')

/** これを超えるパートはメモリを強く圧迫する。警告を出す境目。 */
const WARN_DURATION_MS = 20 * 60 * 1000

type AudioContextCtor = typeof AudioContext

function audioContextCtor(): AudioContextCtor | undefined {
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext
  )
}

/**
 * デコード用の AudioContext。
 *
 * 使い回すのは、ブラウザが同時に持てる AudioContext の数に上限があるため
 * （パートごとに作って閉じ忘れると、数パートで作れなくなる）。
 * **16kHz で作るのが要点**。既定のサンプルレート（48kHz など）でデコードして
 * から変換すると、一時的に 3 倍のメモリを使う。
 */
let context: AudioContext | undefined

function ensureContext(): AudioContext {
  if (context) return context
  const Ctor = audioContextCtor()
  if (!Ctor) throw new Error('この端末では音声をデコードできません（Web Audio に未対応）')

  try {
    context = new Ctor({ sampleRate: TARGET_SAMPLE_RATE })
  } catch (err) {
    /*
     * 任意のサンプリングレートを拒否する環境がある（Safari は歴史的に揺れている）。
     * ここで諦めると **その端末では文字起こしが一切できなくなる**。
     * 既定のレートで作り直せば、下の decodeToMono16k がレートの違いを見て
     * 自前で 16kHz に変換するので先へ進める。メモリは一時的に 3 倍使うが、
     * 動かないよりはよい。
     */
    log.warn('16kHz の AudioContext を作れないため既定のレートで作ります', err)
    context = new Ctor()
  }
  return context
}

/** デコードに使った資源を解放する。文字起こしが終わったら呼ぶ。 */
export async function releaseDecoder(): Promise<void> {
  const current = context
  context = undefined
  if (!current) return
  try {
    await current.close()
  } catch {
    /* 閉じられなくても致命的ではない */
  }
}

/**
 * 音声ファイルを 16kHz モノラルの PCM にする。
 *
 * 複数チャンネルなら平均して 1 本にまとめる。
 * 片方のチャンネルだけを採ると、端末によっては無音のチャンネルを
 * 引いて「何も認識しない」ことになる。
 */
export async function decodeToMono16k(blob: Blob): Promise<Float32Array> {
  const ctx = ensureContext()
  const buffer = await blob.arrayBuffer()

  let decoded: AudioBuffer
  try {
    decoded = await ctx.decodeAudioData(buffer)
  } catch (err) {
    throw new Error(
      `音声をデコードできませんでした（${err instanceof Error ? err.message : String(err)}）`,
    )
  }

  const durationMs = Math.round(decoded.duration * 1000)
  if (durationMs > WARN_DURATION_MS) {
    log.warn('長いパートを一度にデコードしました（メモリを圧迫します）', {
      minutes: Math.round(durationMs / 60000),
      megabytes: Math.round((decoded.length * 4) / 1024 / 1024),
    })
  }

  const mono = mixdown(decoded)

  /*
   * AudioContext を 16kHz で作っているので、通常はここで一致している。
   *
   * ただし decodeAudioData がコンテキストのサンプルレートを尊重しない
   * 実装がありうる（特に iOS の Safari は履歴的に挙動が揺れている）。
   * その場合に例外を投げると、その端末では文字起こしが一切できなくなる。
   * 自前で変換して先へ進む。変換しないと結果が早回し／遅回しになり、
   * 認識も時刻もすべて狂う。
   */
  if (decoded.sampleRate !== TARGET_SAMPLE_RATE) {
    log.warn('デコード結果が 16kHz ではないため自前で変換します', {
      from: decoded.sampleRate,
    })
    return resample(mono, decoded.sampleRate, TARGET_SAMPLE_RATE)
  }

  return mono
}

/** 複数チャンネルを 1 本に平均する。 */
function mixdown(decoded: AudioBuffer): Float32Array {
  if (decoded.numberOfChannels === 1) return decoded.getChannelData(0)

  /*
   * 片方のチャンネルだけを採らない。端末によっては無音のチャンネルを
   * 引いて「何も認識しない」ことになる。
   */
  const mixed = new Float32Array(decoded.length)
  for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
    const data = decoded.getChannelData(ch)
    for (let i = 0; i < mixed.length; i++) mixed[i]! += data[i]!
  }
  const scale = 1 / decoded.numberOfChannels
  for (let i = 0; i < mixed.length; i++) mixed[i]! *= scale
  return mixed
}

/**
 * サンプルレートを変換する。
 *
 * 区間ごとの平均を採る（箱型フィルタ）。単純に間引くと折り返し歪みが乗り、
 * 認識精度が落ちる。48kHz → 16kHz なら 3 サンプルの平均になり、
 * 簡易ながら折り返しを抑えられる。
 */
function resample(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input
  // 長さ 0 を通すと下の平均が 0 除算になり、NaN の並びを返してしまう
  if (input.length === 0) return input

  const ratio = fromRate / toRate
  const outLength = Math.max(1, Math.floor(input.length / ratio))
  const out = new Float32Array(outLength)

  for (let i = 0; i < outLength; i++) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.max(start + 1, Math.ceil((i + 1) * ratio)))
    let sum = 0
    for (let j = start; j < end; j++) sum += input[j]!
    out[i] = sum / (end - start)
  }
  return out
}
