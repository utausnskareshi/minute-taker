/**
 * transformers.js の設定と、文字起こしパイプラインの作成。
 *
 * **このファイルは Worker の中でだけ動かす。** メインスレッドで読み込むと
 * 推論中に画面が固まる。
 *
 * ここが背負っている一番大事な役目は「推論経路を外部通信から切り離すこと」。
 * 既定の transformers.js は
 *   - モデルを huggingface.co から取りに行く
 *   - ONNX Runtime の WASM を jsdelivr から取りに行く
 * どちらも、このアプリの方針（完全オフライン）と相容れない。
 *
 * そのため次の 2 点で塞ぐ。
 *   1. env.customCache … 保管庫（Cache Storage）から供給する
 *   2. env.fetch … 通信口はここだけなので、常に 404 を返して外へ出さない
 *
 * 結果として、モデルが未準備なら「準備されていない」という失敗になり、
 * 黙って通信が始まることはない。
 */

import {
  env,
  LogLevel,
  pipeline,
  type AutomaticSpeechRecognitionPipeline,
  type ProgressInfo,
} from '@huggingface/transformers'
import { createLogger } from '../core/logger'
import { fileUrl, filesFor, type ModelSpec, type Precision } from '../models/catalog'
import type { Backend } from '../models/runtime'
import { deleteFile, matchFile, putFile } from '../models/store'

const log = createLogger('transcribe')

/** 保管庫に無かった URL。原因調査のために覚えておく。 */
const misses = new Set<string>()

let configured = false

/**
 * transformers.js の環境を整える。何度呼んでも 1 回だけ効く。
 *
 * 話者識別の Worker（diarize/embed.worker.ts）からも呼ぶ。**書き写さないこと。**
 * ここが担っているのは「推論経路を外部通信から切り離す」という約束であり、
 * 二か所に分かれると片方だけ通信を開けてしまう。それはこのアプリの
 * 存在理由（音声を外に出さない）を静かに破ることになる。
 */
export function configureEnv(opts: {
  backend: Backend
  threads: number
  verbose: boolean
  ortWasmUrl: string
  ortFactoryUrl: string
}): void {
  if (configured) return
  configured = true

  /*
   * ローカルモデル（env.localModelPath）は使わない。
   * 使うと同一オリジンの /models/ を探しに行き、無ければ 404 が
   * 大量に出る。保管庫はこちらで用意するので不要。
   */
  env.allowLocalModels = false
  /*
   * allowRemoteModels は true のままにする。
   * false にすると URL の組み立て自体をやめてしまい、
   * customCache から引くためのキーが作られない。
   * 通信は env.fetch で塞ぐので、これで外へは出ない。
   */
  env.allowRemoteModels = true

  // ブラウザ既定のキャッシュ（transformers-cache）は使わない。
  // 二重に保管され、こちらの画面から容量も削除も管理できなくなる。
  env.useBrowserCache = false
  env.useFSCache = false
  env.useCustomCache = true
  env.customCache = {
    match: async (request: string) => {
      const hit = await matchFile(request)
      if (!hit) {
        misses.add(request)
        log.debug('保管庫に無いファイルを要求されました', { url: request })
      }
      return hit
    },
    /*
     * put は本来使われない（env.fetch が成功しないため）。
     * それでも正しく実装しておく。将来 fetch を許す経路を作ったときに、
     * ここが壊れていると「保管したつもりで消えている」ことになる。
     */
    put: async (request: string, response: Response) => {
      await putFile(request, await response.blob())
    },
    delete: (request: string) => deleteFile(request),
  }

  /*
   * ORT の WASM を自オリジンへ向ける。
   * これを設定しないと jsdelivr（外部 CDN）へ取りに行く。
   *
   * 絶対 URL を渡す。transformers.js は location.href を基準に
   * 解決するため、Worker の中では相対 URL の基準が変わってしまい、
   * 保管庫のキー（メインスレッドで保存したもの）と一致しなくなる。
   */
  /*
   * wasm の入れ物は onnxruntime-common 側で読み取り専用として宣言されているが、
   * 中身の差し替えは公式に想定された使い方（wasmPaths / numThreads）。
   * 差せなければ外部 CDN を見に行くので、ここは型を緩めて設定する。
   */
  const onnxWasm = env.backends.onnx.wasm as {
    wasmPaths?: { wasm: string; mjs: string }
    numThreads?: number
  }
  // 在り処はメインスレッドが決めたものをそのまま使う（ここで決め直さない）
  onnxWasm.wasmPaths = { wasm: opts.ortWasmUrl, mjs: opts.ortFactoryUrl }
  onnxWasm.numThreads = opts.threads
  env.useWasmCache = true

  /*
   * 通信口。ここが唯一の外向きの出口なので、塞げば外へ出ない。
   *
   * 記録は info に留める。transformers.js は「あるかもしれないファイル」を
   * 試しに要求する（fp16 を指定していても fp32 の名前を一度引く）ため、
   * 正常な読み込みでもここを通る。warn にすると、成功した実行でも
   * ログ画面の「警告のみ表示」に必ず出てしまい、本当の異常が埋もれる。
   *
   * 本当に足りないファイルは loadTranscriber 側で、カタログの必須一覧と
   * 突き合わせてから報告する。
   */
  env.fetch = ((input: string | URL) => {
    const url = String(input)
    misses.add(url)
    log.info('保管庫に無いファイルが要求されました（通信は行いません）', { url })
    return Promise.resolve(
      new Response(null, { status: 404, statusText: 'モデルが準備されていません' }),
    )
  }) as typeof env.fetch

  env.logLevel = opts.verbose ? LogLevel.INFO : LogLevel.WARNING

  log.info('推論環境を設定しました', {
    backend: opts.backend,
    threads: opts.threads,
    wasm: opts.ortWasmUrl.split('/').pop(),
  })
}

export interface LoadOptions {
  spec: ModelSpec
  precision: Precision
  backend: Backend
  threads: number
  verbose: boolean
  /** 推論エンジンの在り処（メインスレッドで解決したもの）。 */
  ortWasmUrl: string
  ortFactoryUrl: string
  onProgress?: (info: { file: string; ratio: number }) => void
}

/**
 * パイプラインを作る。
 *
 * 同じモデル・同じ設定なら作り直さない。読み込みには数秒〜数十秒かかり、
 * 会議ごとに作り直すと待ち時間が積み上がる。
 */
let cached: { key: string; pipe: AutomaticSpeechRecognitionPipeline } | null = null

export async function loadTranscriber(
  opts: LoadOptions,
): Promise<AutomaticSpeechRecognitionPipeline> {
  configureEnv({
    backend: opts.backend,
    threads: opts.threads,
    verbose: opts.verbose,
    ortWasmUrl: opts.ortWasmUrl,
    ortFactoryUrl: opts.ortFactoryUrl,
  })

  const key = `${opts.spec.id}/${opts.precision}/${opts.backend}`
  if (cached?.key === key) return cached.pipe

  // 別のモデルへ切り替えるときは、先に前のものを解放する（GPU メモリを抱えたままにしない）
  if (cached) {
    try {
      await cached.pipe.dispose()
    } catch (err) {
      log.warn('前のモデルを解放できませんでした', err)
    }
    cached = null
  }

  misses.clear()
  const started = performance.now()

  const dtype =
    opts.precision === 'fp16'
      ? { encoder_model: 'fp16' as const, decoder_model_merged: 'fp16' as const }
      : { encoder_model: 'q8' as const, decoder_model_merged: 'q8' as const }

  try {
    const pipe = (await pipeline('automatic-speech-recognition', opts.spec.repo, {
      dtype,
      device: opts.backend === 'webgpu' ? 'webgpu' : 'wasm',
      /*
       * グラフ最適化を「基本」までに抑える。
       *
       * 既定（全開）だと、量子化モデルの読み込みで次の失敗が起きる。
       *   TransposeDQWeightsForMatMulNBits
       *   Missing required scale: model.decoder.embed_tokens.weight_..._scale
       *
       * 重みを詰め直す最適化が、この量子化の形を扱えないために出るもので、
       * モデル側は壊れていない。段階を下げれば読み込める。
       * iPhone（WASM ＋ 量子化）の組み合わせで必ず踏むため、外せない。
       */
      session_options: { graphOptimizationLevel: 'basic' },
      progress_callback: (info: ProgressInfo) => {
        if (info.status !== 'progress') return
        opts.onProgress?.({
          file: info.file,
          ratio: typeof info.progress === 'number' ? info.progress / 100 : 0,
        })
      },
    })) as AutomaticSpeechRecognitionPipeline

    cached = { key, pipe }
    log.info('モデルを読み込みました', {
      id: opts.spec.id,
      precision: opts.precision,
      backend: opts.backend,
      elapsedMs: Math.round(performance.now() - started),
    })
    return pipe
  } catch (err) {
    /*
     * 保管庫に無かったファイルのうち、**本当に必要なもの**だけを挙げる。
     *
     * misses をそのまま並べてはいけない。transformers.js は存在しない
     * 名前（fp16 を使うときの fp32 版など）も試しに引くため、
     * 無関係なファイル名が原因として表示されてしまう。
     */
    let missing: string[] = []
    try {
      const required = new Set<string>([
        ...filesFor(opts.spec, opts.precision)
          .filter((file) => !file.optional)
          .map((file) => fileUrl(opts.spec, file.path)),
        opts.ortWasmUrl,
        opts.ortFactoryUrl,
      ])
      missing = [...misses].filter((url) => required.has(url))
    } catch {
      /*
       * 原因の絞り込みに失敗しても、元の例外を握りつぶさない。
       * ここで別の例外に差し替わると、本当の失敗理由が消えて
       * 実機での調査ができなくなる。
       */
    }

    if (missing.length > 0) {
      const files = missing.map((u) => u.split('/').pop()).join(', ')
      throw new Error(`モデルの準備が完了していません（不足: ${files}）`)
    }
    throw err
  }
}

/** 読み込み済みのモデルを解放する。 */
export async function disposeTranscriber(): Promise<void> {
  if (!cached) return
  try {
    await cached.pipe.dispose()
  } finally {
    cached = null
  }
}
