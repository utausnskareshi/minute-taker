/// <reference lib="webworker" />

/**
 * 声の特徴ベクトルを作る Worker。
 *
 * 受け取るのは「16kHz・モノラルの PCM を 1 発言ぶん」。返すのは 256 次元の
 * ベクトル。**誰の声かはここでは決めない**（寄せ集めはメインスレッドの
 * cluster.ts が行う）。分けているのは、寄せ集めの計算が軽く、かつ
 * 人数の指定や「似た声すべてに適用」で何度も走らせるものだから。
 *
 * 通信は文字起こしと同じく塞いである（transcribe/engine.ts の configureEnv を
 * そのまま使う）。モデルは保管庫（Cache Storage）から供給され、
 * 未準備なら「準備されていない」という失敗になる。黙って通信は始まらない。
 */

import { AutoModel, AutoProcessor, type PreTrainedModel, type Processor } from '@huggingface/transformers'
import { createLogger, setLogLevel, setLogSink } from '../core/logger'
import { configureEnv } from '../transcribe/engine'
import { checkSpeakerModel, EMBEDDING_DIM, SPEAKER_REPO } from './catalog'
import type { EmbedRequest, WorkerMessage, WorkerRequest } from './protocol'

const log = createLogger('diarize')

/*
 * この Worker のログをメインスレッドへ送る。
 * Worker には localStorage が無いため、転送しないとアプリのログ画面に
 * 一切現れず、実機での手がかりが消える。
 */
setLogSink((entry) => {
  if (entry.level === 'debug') return
  self.postMessage({ type: 'log', entry } satisfies WorkerMessage)
})

const cancelled = new Set<string>()

function post(message: WorkerMessage): void {
  self.postMessage(message)
}

interface Loaded {
  model: PreTrainedModel
  processor: Processor
}

let loaded: Loaded | null = null

/**
 * モデルを読み込む。2 回目以降は読み込み済みのものを返す。
 *
 * fp32 で固定する。話者の判別はベクトルの距離で決めるので、量子化で
 * ベクトルがずれると別人と同一人物の境目が崩れる。
 */
async function ensureModel(request: EmbedRequest): Promise<Loaded> {
  if (loaded) return loaded

  configureEnv({
    backend: request.backend,
    threads: request.threads,
    verbose: request.verbose,
    ortWasmUrl: request.ortWasmUrl,
    ortFactoryUrl: request.ortFactoryUrl,
  })

  const started = performance.now()
  try {
    const processor = await AutoProcessor.from_pretrained(SPEAKER_REPO)
    const model = await AutoModel.from_pretrained(SPEAKER_REPO, {
      dtype: 'fp32',
      device: request.backend === 'webgpu' ? 'webgpu' : 'wasm',
      /*
       * 文字起こしと同じ理由でグラフ最適化を抑える。
       * iPhone（WASM）で読み込みに失敗する形の最適化があり、
       * 段階を下げれば読み込める。
       */
      session_options: { graphOptimizationLevel: 'basic' },
      progress_callback: (info) => {
        if (info.status !== 'progress') return
        post({
          type: 'loading',
          jobId: request.jobId,
          file: info.file,
          ratio: typeof info.progress === 'number' ? info.progress / 100 : 0,
        })
      },
    })
    loaded = { model, processor }
    log.info('話者モデルを読み込みました', {
      backend: request.backend,
      elapsedMs: Math.round(performance.now() - started),
    })
    return loaded
  } catch (err) {
    /*
     * 保管庫に無いだけなのか、別の失敗なのかを分けて伝える。
     * 「準備してください」と案内できるかどうかが変わる。
     */
    const missing = await firstMissingFile()
    if (missing) {
      throw new Error(`話者モデルの準備が完了していません（不足: ${missing}）`)
    }
    throw err
  }
}

/** 保管庫に無い必須ファイルを 1 つ返す。無ければ undefined。 */
async function firstMissingFile(): Promise<string | undefined> {
  try {
    const state = await checkSpeakerModel()
    return state.ready ? undefined : state.missing[0]
  } catch {
    /*
     * 原因の絞り込みに失敗しても、元の例外を握りつぶさない。
     * ここで別の例外に差し替わると本当の失敗理由が消える。
     */
    return undefined
  }
}

/**
 * 出力からベクトルを取り出す。
 *
 * 出力の名前を決め打ちしない。モデルの再変換で名前が変わることがあり、
 * そのとき undefined を掴んで**全部が同じベクトル（NaN や 0）になり、
 * 全員が同一人物として出る**。それは「動いているが結果が嘘」という
 * 最悪の壊れ方なので、取り出せなかったら失敗させる。
 */
function extractVector(output: unknown): Float32Array {
  const record = output as Record<string, { data?: unknown; dims?: number[] } | undefined>
  const candidate =
    record.embeddings ?? record.embedding ?? record.logits ?? record.last_hidden_state ?? undefined

  const data = candidate?.data
  if (!(data instanceof Float32Array) || data.length === 0) {
    const names = Object.keys(record).join(', ')
    throw new Error(`話者モデルの出力を読み取れませんでした（出力: ${names || 'なし'}）`)
  }

  /*
   * 次元を確かめる。想定と違うものを黙って通すと、寄せ集めの距離が
   * 意味を持たなくなる（別人が同じ人になる）。
   */
  if (data.length !== EMBEDDING_DIM) {
    log.warn('話者モデルの出力の次元が想定と違います', {
      expected: EMBEDDING_DIM,
      actual: data.length,
    })
  }
  // 入力は 1 件ずつなので、先頭の 1 本だけを使う
  return data.slice(0, data.length)
}

async function handleEmbed(request: EmbedRequest): Promise<void> {
  const { jobId, index } = request
  try {
    if (request.audio.length === 0) {
      throw new Error('音声が空です')
    }
    const { model, processor } = await ensureModel(request)
    if (cancelled.has(jobId)) return

    const inputs = await processor(request.audio)
    const output = await model(inputs)
    if (cancelled.has(jobId)) return

    const vector = extractVector(output)
    post({ type: 'embedded', jobId, index, vector })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error('声の特徴を取り出せませんでした', { jobId, index, message })
    post({
      type: 'error',
      jobId,
      message,
      ...(message.includes('準備') ? { notReady: true } : {}),
    })
  }
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const request = event.data
  if (!request || typeof request.type !== 'string') return

  switch (request.type) {
    case 'embed':
      setLogLevel(request.verbose ? 'debug' : 'info')
      void handleEmbed(request)
      break

    case 'cancel':
      cancelled.add(request.jobId)
      break
  }
})
