/// <reference lib="webworker" />

/**
 * 文字起こしを行う Worker。
 *
 * 受け取るのは「16kHz・モノラルの PCM を 1 区間ぶん」。音声のデコードと
 * 区間の切り出しはメインスレッド側が行う。理由は 2 つ。
 *
 *  1. 音声のデコード（decodeAudioData）は Worker では使えない
 *  2. 区間ごとに戻すことで、進捗表示と中断がその粒度で効く。
 *     1 時間ぶんを一度に渡すと、終わるまで何も分からず止められない
 */

import { createLogger, setLogLevel, setLogSink } from '../core/logger'
import { findModel } from '../models/catalog'
import { loadTranscriber } from './engine'
import type { RawSegment, TranscribeRequest, WorkerMessage, WorkerRequest } from './protocol'
import { TARGET_SAMPLE_RATE } from './protocol'

const log = createLogger('transcribe')

/*
 * この Worker のログをメインスレッドへ送る。
 *
 * Worker には localStorage が無いため、ここで出した警告は
 * 転送しないとアプリのログ画面に一切現れない。実機で
 * 「文字起こしが始まらない」ときの手がかりが全部消えることになる。
 *
 * debug は送らない（量が多く、進行の邪魔になる）。
 */
setLogSink((entry) => {
  if (entry.level === 'debug') return
  self.postMessage({ type: 'log', entry } satisfies WorkerMessage)
})

/**
 * 1 回の認識に渡す窓の長さと重なり。
 *
 * Whisper は 30 秒を単位に学習されているため、それに合わせる。
 * 重なり（stride）を持たせないと、窓の切れ目にかかった単語が落ちる。
 * 重なりの解決は transformers.js がトークン単位で行う（時刻での
 * 突き合わせより正確なので、自前でやらない）。
 */
const CHUNK_LENGTH_S = 30
const STRIDE_LENGTH_S = 5

/** 中断が要求されたジョブ。次の区間へ進む前に確認する。 */
const cancelled = new Set<string>()

function post(message: WorkerMessage): void {
  self.postMessage(message)
}

/** Whisper が受け付ける言語名。 */
function languageName(lang: 'ja' | 'en'): string {
  return lang === 'ja' ? 'japanese' : 'english'
}

/**
 * 繰り返しへの減点。
 *
 * **これを入れないと、同じ語のループを止める手立てが無い。** 既定は 1.0
 * （＝抑制なし）で、実機では「ん」だけの行が並ぶ、言っていない語が
 * 何度も出る、という形で現れた。無音や短い断片を渡したときに起きやすい。
 *
 * 1.15 は控えめな値。大きくすると助詞（「の」「は」）のような
 * **正当に何度も出る語**まで避け始め、日本語では文が壊れる。
 *
 * すでに出たトークンを一律に減点する実装なので、タイムスタンプ用の
 * トークンも巻き込む。ただし WhisperTimeStampLogitsProcessor が
 * **この後に**走って時刻の構造を強制するため、区切りは崩れない
 * （ライブラリの _get_logits_processor で、渡した processor が
 * 最後に extend される順序を確認済み）。
 */
const REPETITION_PENALTY = 1.15

/*
 * ここに「精度モード」（速さ優先 / 標準 / 精度優先）があった。**消した。**
 *
 * 精度優先は num_beams: 3 を渡していたが、transformers.js v4 の生成ループは
 * 候補を 1 つ取った時点で打ち切る:
 *
 *     const sampledTokens = await sampler(logs)
 *     for (const [newTokenId, logProb] of sampledTokens) {
 *       ...
 *       // TODO: Support beam search
 *       break
 *     }
 *     （node_modules/@huggingface/transformers/src/models/modeling_utils.js:999-1010）
 *
 * BeamSearchSampler が返す先頭は topk の第 1 位、つまり argmax。
 * GreedySampler が返す argmax と同じ値になる。**出力は 1 ビットも変わらない。**
 * 変わるのは費用だけで、語彙 51,865 個の topk と softmax がトークンごとに
 * 余分に走る。つまり「精度優先」は同じ結果を遅く出すだけの選択肢だった。
 * 速さ優先と標準に至っては同じオブジェクトを返しており、最初から差が無かった。
 *
 * 復号のつまみが無い以上、3 択を残すと「認識が悪いときに切り替えるもの」を
 * 探した人が 3 倍待って同じ文字を見ることになる。実際に効くのは
 * モデルの大きさ（設定 →「文字起こしモデル」）と用語集で、どちらも別に UI がある。
 *
 * **max_new_tokens は渡さない。** 渡すとライブラリがタイムスタンプ用の
 * 経路（_generate_with_seek）から外れ、時刻の付き方が変わってしまう
 * （return_timestamps && !max_new_tokens が分岐の条件）。
 *
 * no_repeat_ngram_size も使わない。同じ言い回しを本当に繰り返した場面で、
 * **正しい繰り返しまで消える**。会議では復唱や確認で普通に起きる。
 */

interface AsrChunk {
  timestamp: [number, number | null]
  text: string
}

/**
 * 認識結果を会議全体の時刻に直す。
 *
 * 終了時刻が null で返ることがある（区間の末尾で発話が切れた場合）。
 * その場合は区間の終わりまでとみなす。null をそのまま流すと、
 * 再生位置の計算や字幕出力で NaN になる。
 */
function toSegments(chunks: AsrChunk[], offsetMs: number, durationMs: number): RawSegment[] {
  const out: RawSegment[] = []
  for (const chunk of chunks) {
    const text = chunk.text.trim()
    if (!text) continue

    const startS = chunk.timestamp[0]
    const endS = chunk.timestamp[1]
    if (typeof startS !== 'number' || !Number.isFinite(startS)) continue

    const startMs = offsetMs + Math.round(startS * 1000)
    const endMs =
      typeof endS === 'number' && Number.isFinite(endS)
        ? offsetMs + Math.round(endS * 1000)
        : offsetMs + durationMs

    out.push({ startMs, endMs: Math.max(startMs, endMs), text })
  }
  return out
}

async function handleTranscribe(request: TranscribeRequest): Promise<void> {
  const { jobId } = request
  const started = performance.now()

  const spec = findModel(request.modelId)
  if (!spec) {
    post({ type: 'error', jobId, message: `不明なモデルです: ${request.modelId}`, notReady: true })
    return
  }

  const durationMs = Math.round((request.audio.length / TARGET_SAMPLE_RATE) * 1000)

  /*
   * 空の音声は推論に渡さない。
   *
   * 特徴量の抽出でそのまま例外になり、区間 1 つの都合で文字起こし全体が
   * 失敗する。渡す側でも防いでいるが、ここでも止めておく
   * （Worker は他の経路からも呼びうる境界なので、境界側で守る）。
   */
  if (request.audio.length === 0) {
    post({ type: 'segments', jobId, segments: [] })
    post({ type: 'done', jobId, elapsedMs: 0 })
    return
  }

  try {
    const transcriber = await loadTranscriber({
      spec,
      precision: request.precision,
      backend: request.backend,
      threads: request.threads,
      verbose: request.verbose,
      ortWasmUrl: request.ortWasmUrl,
      ortFactoryUrl: request.ortFactoryUrl,
      onProgress: (info) => post({ type: 'loading', jobId, file: info.file, ratio: info.ratio }),
    })

    if (cancelled.has(jobId)) {
      cancelled.delete(jobId)
      return
    }

    const output = (await transcriber(request.audio, {
      // 30 秒を超える音声は内部で窓に分けて処理させる
      chunk_length_s: CHUNK_LENGTH_S,
      stride_length_s: STRIDE_LENGTH_S,
      return_timestamps: true,
      language: languageName(request.language),
      task: 'transcribe',
      /*
       * 繰り返しの抑制は常に掛ける。速さをほとんど落とさず、
       * 掛けないと同じ語の無限ループを止める手立てが無い。
       */
      repetition_penalty: REPETITION_PENALTY,
    })) as { text?: string; chunks?: AsrChunk[] }

    if (cancelled.has(jobId)) {
      cancelled.delete(jobId)
      return
    }

    /*
     * タイムスタンプ付きで頼んでいるので chunks が返るが、
     * 返らない場合（1 文字も認識しなかった等）もある。
     * その場合は区間全体を 1 つの発言として扱う。
     */
    const segments =
      request.audio.length === 0
        ? []
        : output.chunks && output.chunks.length > 0
          ? toSegments(output.chunks, request.offsetMs, durationMs)
          : output.text?.trim()
            ? [
                {
                  startMs: request.offsetMs,
                  endMs: request.offsetMs + durationMs,
                  text: output.text.trim(),
                },
              ]
            : []

    post({ type: 'segments', jobId, segments })
    post({ type: 'progress', jobId, processedMs: durationMs, totalMs: durationMs })
    post({ type: 'done', jobId, elapsedMs: Math.round(performance.now() - started) })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error('文字起こしに失敗しました', { jobId, message })
    post({
      type: 'error',
      jobId,
      message,
      // 準備不足は再試行しても直らないので、呼び出し側で扱いを変えられるようにする
      ...(message.includes('準備') ? { notReady: true } : {}),
    })
  } finally {
    cancelled.delete(jobId)
  }
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const request = event.data
  if (!request || typeof request.type !== 'string') return

  switch (request.type) {
    case 'transcribe':
      // 詳細ログの設定は Worker には伝わらないので、要求ごとに合わせる
      setLogLevel(request.verbose ? 'debug' : 'info')
      void handleTranscribe(request)
      break

    case 'cancel':
      cancelled.add(request.jobId)
      break
  }
})
