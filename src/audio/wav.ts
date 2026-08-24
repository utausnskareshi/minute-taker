/**
 * WAV への変換。
 *
 * 用途は 2 つ。
 *   1. 中断された録音など、コンテナのメタ情報が壊れている可能性がある音声を
 *      「必ず再生できる形」に直して書き出す。
 *   2. パートが複数に分かれた録音を 1 本のファイルにまとめる。
 *      （webm/mp4 はヘッダを持つので単純連結できないが、PCM なら連結できる）
 *
 * ## メモリ
 *
 * 16kHz モノラル 1 時間 = 5760 万サンプル。表現ごとの必要量は
 *   Float32（デコード結果）… 4 バイト/サンプル = 230MB
 *   Int16（WAV の中身）    … 2 バイト/サンプル = 115MB
 *
 * decodeAudioData はパート全体の AudioBuffer を返すため、Float32 の 230MB は
 * どうしても必要になる（これが下限）。Int16 化は**スライスごとに Blob へ移す**
 * ことで定数（数MB）に抑えている。Blob の実体は JS ヒープ外に置かれるため、
 * 出力全体分の連続領域も要求しない。
 *
 * ## 時間軸
 *
 * 中断で分かれたパートを単純に詰めて連結すると、中断していた分だけ
 * 音声が短くなり、打刻（壁時計基準）と再生位置がずれる。
 * そのため**パート間の空白は無音で埋める**。こうすると書き出した 1 本の
 * WAV でも打刻の時刻がそのまま使える。
 */

import { createLogger } from '../core/logger'

const log = createLogger('audio/wav')

/**
 * 変換先のサンプリングレート。
 * 音声認識（Phase 2 の Whisper）が 16kHz を前提とするため揃えている。
 * 人の声の帯域には十分で、ファイルサイズも 48kHz の 1/3 になる。
 */
export const TARGET_SAMPLE_RATE = 16000

const WAV_HEADER_BYTES = 44

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
}

/** 16bit PCM モノラルの WAV ヘッダを書く。sampleCount は後から確定させる。 */
function writeWavHeader(view: DataView, sampleRate: number, sampleCount: number): void {
  const dataBytes = sampleCount * 2
  writeAscii(view, 0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(view, 8, 'WAVE')
  writeAscii(view, 12, 'fmt ')
  view.setUint32(16, 16, true) // fmt チャンクのサイズ
  view.setUint16(20, 1, true) // 1 = リニア PCM
  view.setUint16(22, 1, true) // モノラル
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // バイト/秒 = レート × 2byte × 1ch
  view.setUint16(32, 2, true) // ブロックあたりのバイト数
  view.setUint16(34, 16, true) // ビット深度
  writeAscii(view, 36, 'data')
  view.setUint32(40, dataBytes, true)
}

/** Float32 (-1..1) の配列を Int16 として view へ書き込む。 */
function writeSamples(view: DataView, byteOffset: number, pcm: Float32Array): number {
  let offset = byteOffset
  for (let i = 0; i < pcm.length; i++) {
    let s = pcm[i]!
    if (s > 1) s = 1
    else if (s < -1) s = -1
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return offset
}

/** 単一の Float32 配列を WAV Blob にする。 */
export function encodeWav(pcm: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(WAV_HEADER_BYTES + pcm.length * 2)
  const view = new DataView(buffer)
  writeWavHeader(view, sampleRate, pcm.length)
  writeSamples(view, WAV_HEADER_BYTES, pcm)
  return new Blob([buffer], { type: 'audio/wav' })
}

/**
 * decodeAudioData を Promise で呼ぶ。
 * 古い Safari はコールバック形式しか実装していないため両対応にする。
 */
function decodeAudioData(ctx: BaseAudioContext, data: ArrayBuffer): Promise<AudioBuffer> {
  return new Promise((resolve, reject) => {
    let settled = false
    const ok = (buf: AudioBuffer) => {
      if (!settled) {
        settled = true
        resolve(buf)
      }
    }
    const ng = (err: DOMException | Error | null) => {
      if (!settled) {
        settled = true
        reject(err ?? new Error('音声のデコードに失敗しました'))
      }
    }
    try {
      const maybe = ctx.decodeAudioData(data, ok, ng)
      if (maybe && typeof (maybe as Promise<AudioBuffer>).then === 'function') {
        ;(maybe as Promise<AudioBuffer>).then(ok, ng)
      }
    } catch (err) {
      ng(err as Error)
    }
  })
}

/**
 * デコード用のコンテキストを作る。
 *
 * OfflineAudioContext は decodeAudioData の結果を自身の sampleRate に
 * リサンプルしてくれるので、これを使うと 16kHz へのダウンサンプルが
 * デコードと同時に済みメモリを節約できる。
 * 任意のレートを拒否する環境では通常の AudioContext にフォールバックする。
 *
 * リサンプルされたかどうかは戻り値では判断しない。実際にデコードして得た
 * AudioBuffer の sampleRate を見て決める（実装差に依存しないため）。
 */
function createDecodeContext(targetRate: number): BaseAudioContext {
  if (typeof OfflineAudioContext !== 'undefined') {
    try {
      // length は decodeAudioData には影響しないので最小値でよい
      return new OfflineAudioContext(1, 1, targetRate)
    } catch {
      log.warn(`OfflineAudioContext が ${targetRate}Hz を受け付けないため手動リサンプルします`)
    }
  }
  const Ctor = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) throw new Error('この環境では音声をデコードできません')
  return new Ctor()
}

/** チャンネルを平均してモノラルにする。 */
function downmixToMono(buffer: AudioBuffer): Float32Array {
  const channels = buffer.numberOfChannels
  if (channels === 1) return buffer.getChannelData(0)

  const out = new Float32Array(buffer.length)
  for (let ch = 0; ch < channels; ch++) {
    const data = buffer.getChannelData(ch)
    for (let i = 0; i < data.length; i++) out[i] = out[i]! + data[i]!
  }
  for (let i = 0; i < out.length; i++) out[i] = out[i]! / channels
  return out
}

/**
 * 簡易リサンプル（OfflineAudioContext が使えない場合のみ）。
 *
 * ダウンサンプル時は、単純な補間だけだとナイキスト周波数を超える成分が
 * 折り返してノイズになる。厳密なローパスの代わりに、入力側の 1 出力サンプル分を
 * 平均してから補間する（移動平均＝簡易なローパス）ことで折り返しを抑える。
 * 声を聞き取る目的には十分で、計算も軽い。
 */
function resampleLinear(pcm: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return pcm
  const ratio = from / to
  const outLength = Math.floor(pcm.length / ratio)
  const out = new Float32Array(outLength)

  if (ratio > 1) {
    // ダウンサンプル: 1 出力サンプルが担う入力区間を平均する
    const window = Math.max(1, Math.round(ratio))
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio)
      let sum = 0
      let count = 0
      for (let k = 0; k < window; k++) {
        const v = pcm[start + k]
        if (v === undefined) break
        sum += v
        count++
      }
      out[i] = count > 0 ? sum / count : 0
    }
    return out
  }

  // アップサンプルは線形補間で十分
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = pcm[idx] ?? 0
    const b = pcm[idx + 1] ?? a
    out[i] = a + (b - a) * frac
  }
  return out
}

/** 1 つの Blob を 16kHz モノラルの Float32 にデコードする。 */
export async function decodeToMono(
  blob: Blob,
  targetRate: number = TARGET_SAMPLE_RATE,
): Promise<Float32Array> {
  const ctx = createDecodeContext(targetRate)
  try {
    const decoded = await decodeAudioData(ctx, await blob.arrayBuffer())
    const mono = downmixToMono(decoded)

    // 「OfflineAudioContext ならリサンプル済み」と決め打ちせず、
    // 実際のレートを見て必要なときだけ変換する。
    // ヘッダに書くレートと中身が食い違うと、再生速度がずれた音声ができてしまう。
    if (decoded.sampleRate === targetRate) return mono
    log.info('デコード結果のレートが目標と異なるため変換します', {
      decoded: decoded.sampleRate,
      target: targetRate,
    })
    return resampleLinear(mono, decoded.sampleRate, targetRate)
  } finally {
    // AudioContext は明示的に閉じないとハードウェアを掴み続ける
    if ('close' in ctx && typeof ctx.close === 'function') {
      try {
        await (ctx as AudioContext).close()
      } catch {
        /* noop */
      }
    }
  }
}

/** 1 スライスのサンプル数。Int16 で約 1MB になる大きさ。 */
const SLICE_SAMPLES = 1 << 19

/**
 * パート間に挿入する無音の上限（時間）。
 *
 * 記録が壊れていて異常に大きな空白が出た場合に、巨大な無音ファイルを
 * 作ってしまわないための歯止め。
 *
 * **サンプル数ではなく時間で持つ。** 以前は `30 * 60 * TARGET_SAMPLE_RATE` と
 * 書いていたが、比較する gap は opts.sampleRate で計算される。48kHz を渡すと
 * 「30 分」のつもりの歯止めが 10 分になり、10〜30 分の中断がある録音で
 * 無音の挿入が黙って省かれて、以降のパートが実時間より前へ詰まる
 * （打刻と再生位置がずれる）。
 */
const MAX_SILENCE_MS = 30 * 60 * 1000

/** Float32 の一部を Int16 の ArrayBuffer に変換する。 */
function sliceToInt16(pcm: Float32Array, from: number, to: number): ArrayBuffer {
  const buffer = new ArrayBuffer((to - from) * 2)
  const view = new DataView(buffer)
  let offset = 0
  for (let i = from; i < to; i++) {
    let s = pcm[i]!
    if (s > 1) s = 1
    else if (s < -1) s = -1
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true)
    offset += 2
  }
  return buffer
}

/** 画面を応答させるために制御を返す。 */
function yieldToUi(): Promise<void> {
  return new Promise((r) => setTimeout(r, 0))
}

/** WAV のファイルサイズ見積り（バイト）。UI の表示に使う。 */
export function estimateWavBytes(durationMs: number, sampleRate = TARGET_SAMPLE_RATE): number {
  return WAV_HEADER_BYTES + Math.ceil((durationMs / 1000) * sampleRate) * 2
}

/**
 * メモリ確保に失敗したことを示す。
 * パート単位の失敗（デコード不能）とは区別して、即座に中断するために使う。
 */
class AllocationError extends Error {
  override readonly name = 'AllocationError'
}

/**
 * メモリ起因の失敗かどうか。
 *
 * 判定を `new ArrayBuffer` の失敗だけに限ると、実際に最もメモリを使う
 * decodeAudioData や Blob 化での失敗が「デコード失敗」に丸められ、
 * 対処法（そのまま書き出す）が伝わらないまま部分的な WAV が出てしまう。
 */
function isMemoryError(err: unknown): boolean {
  if (err instanceof AllocationError) return true
  if (!(err instanceof Error)) return false
  if (err instanceof RangeError) return true
  if (/quota/i.test(err.name)) return true
  return /allocation failed|out of memory|insufficient|too large/i.test(err.message)
}

/** partsToWav に渡す 1 パート。 */
export interface WavSourcePart {
  /** AudioPart.index。警告文に出すのに使う。 */
  index: number
  /** seq 順に連結済みの、単独で再生できる音声。 */
  blob: Blob
  /** 録音開始からの壁時計経過 (ms)。パート間の空白を無音で埋めるのに使う。 */
  startMs: number
  /**
   * 録音開始からの壁時計経過 (ms) の終端。任意。
   *
   * 渡すと、このパートが期待より短く復号されたことを検知できる。
   * 渡さなければ従来どおり（検知しない）。
   */
  endMs?: number
}

/**
 * このパートが期待より短く復号されたかを判定する。
 *
 * **なぜ要るか。** decodeAudioData は壊れたコンテナに対して例外を投げず、
 * 壊れた地点までの AudioBuffer を返す。合計だけを見ていると、次のパートの
 * 開始位置に合わせて挿入する無音がその不足を**ちょうど打ち消す**。
 *
 *   0:00 / 20:00 / 40:00 の 3 パート 60 分の録音で、パート 1 が 5 分しか
 *   復号できなかったとする。書き込み済みは 25 分で止まるが、パート 2 の
 *   startMs=40:00 に合わせて 15 分の無音が入り 40 分に戻る。最終的に
 *   60 分ちょうどになるので不足は 0、例外も出ていないので失敗も 0 件。
 *   利用者には「中断していた 15 分は無音で埋めています」とだけ出る。
 *   中断はしておらず、その 15 分の発言は失われている。
 *
 * 純粋な計算にしてあるのは Node から確かめられるようにするため
 * （partsToWav 自体は decodeAudioData を使うのでブラウザでしか動かない）。
 *
 * @returns 不足サンプル数。判定できない、または許容の範囲なら 0。
 */
export function truncatedSamplesOf(
  part: { startMs: number; endMs?: number },
  decodedSamples: number,
  sampleRate: number,
): number {
  if (part.endMs === undefined || part.endMs <= part.startMs) return 0
  const expected = Math.round(((part.endMs - part.startMs) / 1000) * sampleRate)
  const lack = expected - decodedSamples
  /*
   * 許容幅は広めに取る。**誤検知の方が害が大きい。**
   * 健全な録音に「変換できたのは 12 分でした」と出したら信用を失う。
   *
   * ずれる要因: 回転時の 0.3 秒の重なり、符号化の端数、そして
   * attachChunkToPart の自己修復が startMs を `atMs - chunkMs` と
   * 当て推量で埋めた場合。
   */
  return lack > expected * 0.05 + 2 * sampleRate ? lack : 0
}

export interface PartsToWavResult {
  blob: Blob
  sampleRate: number
  /** 出力した WAV の長さ (ms)。挿入した無音を含む。 */
  durationMs: number
  /** 記録されていた長さ (ms)。 */
  recordedDurationMs: number
  /**
   * 記録より短くなった量 (ms)。0 なら想定どおり。
   *
   * デコードが途中で打ち切られると（欠番チャンクでコンテナが壊れている場合、
   * decodeAudioData は例外を投げずに壊れた地点までを返す）、
   * 見た目は成功なのに音声だけが失われる。呼び出し元が必ず気付けるよう返す。
   */
  shortfallMs: number
  /** パート間の空白を埋めるために挿入した無音の合計 (ms)。 */
  insertedSilenceMs: number
  /** デコードに失敗したパートの index。 */
  failedParts: number[]
}

/**
 * 複数パートの音声を 1 本の WAV にまとめる。
 *
 * パートごとに「デコード → Int16 化 → Blob に退避」を繰り返し、
 * 最後にヘッダと各パートの Blob を連結して 1 本の WAV にする。
 *
 * ## なぜ Blob に逃がすのか
 *
 * 出力全体分の連続した ArrayBuffer を確保する方式だと、
 *   全パートの Float32（4 バイト/サンプル）
 *   ＋ 出力バッファ（2 バイト/サンプル）
 *   ＋ Blob 化のコピー（2 バイト/サンプル）
 * が同時に生き、1 時間の録音で約 460MB を JS ヒープに要求する。
 * iOS のタブ上限に触れて、本来成功できる長さでも落ちる。
 *
 * Int16 化はスライスごとに Blob へ移すので、JS ヒープに載る Int16 は定数
 * （約 1MB）で済む。Blob の実体はヒープ外に置かれ、出力全体分の連続領域も
 * 要求しないため断片化にも強い。
 * デコード結果の Float32 だけはパート全体分（4 バイト/サンプル）必要で、
 * これが避けられない下限になる。
 *
 * ## パート間の空白
 *
 * 中断していた間は音声が存在しないため、単純に詰めて連結すると打刻（壁時計基準）
 * と再生位置がずれる。各パートの startMs に合わせて無音を挿入することで、
 * 書き出した 1 本の WAV でも打刻の時刻がそのまま通用するようにする。
 *
 * @param parts               パート（index / blob / startMs）。index の昇順
 * @param recordedDurationMs  記録上の長さ。不足の検知に使う
 */
export async function partsToWav(
  parts: WavSourcePart[],
  recordedDurationMs: number,
  opts: { sampleRate?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<PartsToWavResult> {
  const sampleRate = opts.sampleRate ?? TARGET_SAMPLE_RATE
  if (parts.length === 0) throw new Error('音声データがありません')

  /** 無音の上限を、このとき使うサンプリングレートへ換算した値。 */
  const maxSilenceSamples = Math.round((MAX_SILENCE_MS / 1000) * sampleRate)

  const pieces: Blob[] = []
  const failedParts: number[] = []
  let writtenSamples = 0
  let silenceSamples = 0
  /** 期待より短く復号された合計。「中断」ではなく「消失」として数える。 */
  let truncatedSamples = 0

  // 進捗は「全パートの合計バイト数」を分母にして、パート内でも進むようにする。
  // パート境界でしか報告しないと、通常の単一パート録音では 0% のまま固まる。
  const totalBytes = parts.reduce((sum, p) => sum + p.blob.size, 0) || 1
  let doneBytes = 0
  const report = () => opts.onProgress?.(Math.min(doneBytes, totalBytes), totalBytes)
  report()

  for (const part of parts) {
    const partStartBytes = doneBytes
    try {
      const pcm = await decodeToMono(part.blob, sampleRate)

      const lack = truncatedSamplesOf(part, pcm.length, sampleRate)
      if (lack > 0) {
        truncatedSamples += lack
        log.warn('パートが期待より短く復号されました（音声の消失）', {
          part: part.index,
          expectedMs: part.endMs !== undefined ? part.endMs - part.startMs : undefined,
          decodedMs: Math.round((pcm.length / sampleRate) * 1000),
          lackMs: Math.round((lack / sampleRate) * 1000),
        })
      }

      // 壁時計上の開始位置まで無音で埋める（中断していた区間）
      const expectedStart = Math.max(0, Math.round((part.startMs / 1000) * sampleRate))
      const gap = expectedStart - writtenSamples

      /*
       * 前のパートと重なっている分は削る。
       *
       * 長さで区切ったパートは前のパートと 0.3 秒ほど重なっている
       * （録音側が、切り替えで音を落とさないよう重ねている）。
       * そのまま繋ぐと同じ音が 2 回入り、1 本にまとめた WAV が
       * 壁時計より長くなる。**打刻の時刻がその分ずれる**。
       *
       * ここで削っても音は失われない。重なった区間は前のパートに
       * 丸ごと入っているため。
       */
      let skipSamples = 0
      if (gap < 0) {
        skipSamples = Math.min(pcm.length, -gap)
        if (skipSamples > 0) {
          log.info('パートの重なりを取り除きました', {
            part: part.index,
            ms: Math.round((skipSamples / sampleRate) * 1000),
          })
        }
      }

      if (gap > 0 && gap <= maxSilenceSamples) {
        /*
         * 無音もスライスして Blob へ移す。
         *
         * 一度に確保すると、上限の 30 分ぶんで 57.6MB の**連続した**領域を
         * 要求することになる。PCM 本体をスライスごとに逃がして定数メモリに
         * 抑えている意味が無くなり、断片化した iOS ではここだけで落ちる。
         */
        for (let rest = gap; rest > 0; rest -= SLICE_SAMPLES) {
          pieces.push(new Blob([new ArrayBuffer(Math.min(rest, SLICE_SAMPLES) * 2)]))
        }
        writtenSamples += gap
        silenceSamples += gap
      } else if (gap > maxSilenceSamples) {
        log.warn('パート間の空白が大きすぎるため無音の挿入を省略しました', {
          part: part.index,
          gapMs: Math.round((gap / sampleRate) * 1000),
        })
      }

      for (let start = skipSamples; start < pcm.length; start += SLICE_SAMPLES) {
        const end = Math.min(start + SLICE_SAMPLES, pcm.length)
        // スライスごとに Blob へ移すことで Int16 の保持量を定数に抑える
        pieces.push(new Blob([sliceToInt16(pcm, start, end)]))
        writtenSamples += end - start
        // このパートの進み具合をサンプル比で按分する
        doneBytes = partStartBytes + Math.round((part.blob.size * end) / Math.max(1, pcm.length))
        report()
        if (end < pcm.length) await yieldToUi()
      }

      doneBytes = partStartBytes + part.blob.size
      report()
    } catch (err) {
      // メモリ起因の失敗は他のパートでも改善しない。
      // 「デコードできませんでした」に丸めると原因も対処法も伝わらないので、
      // そのまま呼び出し元へ返す。
      if (isMemoryError(err)) {
        const minutes = Math.round(recordedDurationMs / 60000)
        throw new AllocationError(
          `音声が長すぎて WAV に変換できませんでした（約 ${minutes} 分）。` +
            '「音声（そのまま）」で書き出してください。',
        )
      }
      failedParts.push(part.index)
      log.error(`パート ${part.index} の変換に失敗しました`, err)
      doneBytes = partStartBytes + part.blob.size
      report()
    }
  }
  doneBytes = totalBytes
  report()

  if (writtenSamples === 0) throw new Error('音声をデコードできませんでした')

  const header = new ArrayBuffer(WAV_HEADER_BYTES)
  writeWavHeader(new DataView(header), sampleRate, writtenSamples)

  const resultDurationMs = Math.round((writtenSamples / sampleRate) * 1000)
  const truncatedMs = Math.round((truncatedSamples / sampleRate) * 1000)
  /*
   * 消失ぶんを「中断」から差し引く。
   *
   * 壊れて短くなった区間は、次のパートに合わせた無音で埋められている。
   * その無音を「中断していた時間」として案内すると、利用者は
   * 「録音は全部ある。中断で空いていただけ」と受け取り、消失に気付けない。
   */
  const insertedSilenceMs = Math.max(0, Math.round((silenceSamples / sampleRate) * 1000) - truncatedMs)

  /*
   * 記録より短くなっていないかを必ず確認する。
   *
   * 欠番チャンクでコンテナが壊れていると、decodeAudioData は例外を投げずに
   * 壊れた地点までの AudioBuffer を返す。つまり failedParts は空のまま
   * 「1 時間の録音が 12 分の WAV になる」ということが起きる。
   * ログに出すだけでは誰も気付かないので、不足量を戻り値に載せる。
   */
  const shortfallMs =
    recordedDurationMs > 0 ? Math.max(0, recordedDurationMs - resultDurationMs) : 0
  const tolerance = recordedDurationMs * 0.05 + 2000
  if (shortfallMs > tolerance) {
    log.warn('記録された長さより短い WAV になりました', {
      recordedMs: recordedDurationMs,
      decodedMs: resultDurationMs,
      shortfallMs,
    })
  }

  return {
    blob: new Blob([header, ...pieces], { type: 'audio/wav' }),
    sampleRate,
    durationMs: resultDurationMs,
    recordedDurationMs,
    // 合計では足りていても、パート単位で欠けていれば不足として返す
    shortfallMs: Math.max(shortfallMs > tolerance ? shortfallMs : 0, truncatedMs),
    insertedSilenceMs,
    failedParts,
  }
}
