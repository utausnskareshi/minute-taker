/**
 * 声の特徴ベクトルを取り出す窓口。
 *
 * Worker とのやりとりはここだけに置く。話者分離（DiarizeController）と
 * 声紋の登録（enroll）の両方から使うので、**二か所に書くと片方だけ直る**。
 *
 * Worker は必要になったときに作り、使い終わったら明示的に解放する。
 * モデル（26MB）とセッションを抱えたまま残すと、他の操作に使えるメモリが減る。
 */

import { appendLogEntry } from '../core/logger'
import { shortId } from '../core/ids'
import type { Backend } from '../models/runtime'
import type { WorkerMessage } from './protocol'
import EmbedWorker from './embed.worker?worker'

export interface EmbedSetup {
  backend: Backend
  threads: number
  verbose: boolean
  ortWasmUrl: string
  ortFactoryUrl: string
}

export interface EmbedOptions {
  /** true を返すと、その時点で諦めて null を返す。 */
  isCancelled?: () => boolean
  /** モデルの読み込み進捗。初回だけ時間がかかる。 */
  onLoading?: (file: string, ratio: number) => void
}

let worker: Worker | null = null

/**
 * 処理中の件数。
 *
 * **使用中に解放してはいけない。** この窓口は話者分離と声紋登録で共有して
 * いるので、片方が使っている最中にもう片方の画面が閉じると
 * （例: 話者分離の実行中に「メンバーと声」の画面から離れる）、
 * Worker が消えて **返事が永久に来ない**（terminate は何のイベントも出さない）。
 * 話者分離は「声を聞き分けています」のまま止まったように見える。
 */
let pending = 0
/** 使用中に解放を頼まれた。空いたら解放する。 */
let releaseWanted = false

function ensureWorker(): Worker {
  if (worker) return worker
  const created = new EmbedWorker()
  /*
   * Worker のログを取り込む。Worker には localStorage が無く、ログ機構も
   * 別インスタンスなので、ここで拾わないとアプリのログ画面に出ない。
   * 実機ではそこしか見られない。
   */
  created.addEventListener('message', (event: MessageEvent<WorkerMessage>) => {
    if (event.data?.type === 'log') appendLogEntry(event.data.entry)
  })
  worker = created
  return created
}

/**
 * 読み込んだモデルごと解放する。処理が一区切りしたら呼ぶ。
 *
 * 処理中なら**解放しない**（予約だけして、空いたときに解放する）。
 * 使用中に切ると、待っている側は返事が来ないまま止まる。
 */
export function releaseEmbedder(): void {
  if (pending > 0) {
    releaseWanted = true
    return
  }
  releaseWanted = false
  worker?.terminate()
  worker = null
}

/**
 * 1 区間ぶんの音声から特徴ベクトルを得る。
 *
 * 音声は転送する（複写しない）。呼び出し側は渡した配列を以後使わないこと。
 * 中断された場合は null を返す（例外にしない。中断は失敗ではない）。
 */
export function embedClip(
  pcm: Float32Array,
  setup: EmbedSetup,
  opts: EmbedOptions = {},
): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const active = ensureWorker()
    const jobId = shortId('emb')
    let settled = false
    let watch: ReturnType<typeof setInterval> | undefined

    pending += 1

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      if (watch !== undefined) clearInterval(watch)
      active.removeEventListener('message', onMessage)
      active.removeEventListener('error', onError)
      pending -= 1
      // 使用中に解放を頼まれていたなら、ここで果たす
      if (pending === 0 && releaseWanted) releaseEmbedder()
      fn()
    }

    const onMessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data
      if (!message || message.type === 'log') return
      if (message.jobId !== jobId) return

      switch (message.type) {
        case 'loading':
          opts.onLoading?.(message.file, message.ratio)
          break
        case 'embedded':
          finish(() => resolve(message.vector))
          break
        case 'error':
          finish(() => reject(new Error(message.message)))
          break
      }
    }

    const onError = (event: ErrorEvent) => {
      finish(() => reject(new Error(event.message || 'Worker が異常終了しました')))
    }

    active.addEventListener('message', onMessage)
    active.addEventListener('error', onError)

    active.postMessage(
      {
        type: 'embed',
        jobId,
        index: 0,
        audio: pcm,
        backend: setup.backend,
        threads: setup.threads,
        verbose: setup.verbose,
        ortWasmUrl: setup.ortWasmUrl,
        ortFactoryUrl: setup.ortFactoryUrl,
      },
      [pcm.buffer],
    )

    /*
     * 中断は Worker からは返ってこない（返事を出さずに終わる）ので、
     * こちらで決着させる。
     */
    if (opts.isCancelled) {
      watch = setInterval(() => {
        if (!opts.isCancelled?.()) return
        active.postMessage({ type: 'cancel', jobId })
        finish(() => reject(new EmbedCancelled()))
      }, 300)
    }
  })
}

/** 中断されたことを表す。失敗と区別するために型で分ける。 */
export class EmbedCancelled extends Error {
  override readonly name = 'EmbedCancelled'
  constructor() {
    super('中断されました')
  }
}
