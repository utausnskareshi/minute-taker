/**
 * 文字起こしの司令塔。
 *
 * 役割は次の 4 つ。
 *   1. 端末に合わせた設定（モデル・バックエンド・精度・スレッド数）を決める
 *   2. 音声をデコードして区間に切り、Worker へ順に渡す
 *   3. 結果を会議レコードへ書き戻す（途中で落ちても失わないよう小刻みに）
 *   4. 進捗と中断を UI へ配る
 *
 * 区間ごとに Worker へ渡すのは、進捗と中断がその粒度で効くようにするため。
 * 1 時間ぶんを一度に渡すと、終わるまで何も分からず、止めることもできない。
 */

import { collectCapabilities } from '../capabilities/detect'
import { loadLastBenchmark } from '../capabilities/benchmark'
/*
 * DiarizeController もこのファイルから resolveSetup を読むため、参照が循環する。
 * 双方とも関数の中でしか相手を呼ばないので評価順の問題は起きない
 * （モジュール本体は互いの束縛に触れない）。
 */
import { isDiarizing } from '../diarize/DiarizeController'
import { appendLogEntry, createLogger } from '../core/logger'
import { shortId } from '../core/ids'
import type { Segment } from '../core/types'
import { findModel, MODELS, type ModelSpec, type Precision } from '../models/catalog'
import { checkReadiness } from '../models/prepare'
import { recommendModel } from '../models/recommend'
import {
  ortAssetUrl,
  ortFileNames,
  resolveBackend,
  wasmThreads,
  type Backend,
} from '../models/runtime'
import { isActiveRecorderState, recordingStore } from '../session/RecordingController'
import { invalidateMeetings, settingsStore } from '../state/app'
import { createStore } from '../state/store'
import { applyGlossary, loadGlossary } from '../storage/glossary'
import { assembleAudio, getMeeting, patchMeeting } from '../storage/meetings'
import { cleanupSegments } from './cleanup'
import { decodeToMono16k, releaseDecoder } from './decode'
import { TARGET_SAMPLE_RATE, type RawSegment, type WorkerMessage } from './protocol'
import { checkSilence, trimSilence } from './silence'
import { detectSpeech, planWindows } from './vad'
import TranscribeWorker from './transcribe.worker?worker'

const log = createLogger('transcribe')

/** 結果を会議レコードへ書き出す間隔（区間の数）。 */
const PERSIST_EVERY_BLOCKS = 3

const EMPTY_PCM = new Float32Array(0)

/** サンプル数を ms に直す。 */
function msOf(samples: number): number {
  return Math.round((samples / TARGET_SAMPLE_RATE) * 1000)
}

export type TranscribeStatus = 'idle' | 'preparing' | 'running' | 'done' | 'error' | 'cancelled'

export interface TranscribeSnapshot {
  status: TranscribeStatus
  meetingId?: string
  /** モデルの読み込み進捗。初回だけ時間がかかるので別に見せる。 */
  loading?: { file: string; ratio: number }
  /** 処理し終えた音声の長さ (ms)。 */
  processedMs: number
  /** 全体の音声の長さ (ms)。 */
  totalMs: number
  segmentCount: number
  error?: string
  /** 中断した理由。利用者が押した場合は空。 */
  note?: string
  /**
   * 実時間に対する処理の速さ。1.0 なら音声と同じ時間がかかる。
   * 残り時間の目安に使う。
   */
  speed?: number
  finishedAt?: number
}

const INITIAL: TranscribeSnapshot = {
  status: 'idle',
  processedMs: 0,
  totalMs: 0,
  segmentCount: 0,
}

export const transcribeStore = createStore<TranscribeSnapshot>(INITIAL)

let worker: Worker | null = null
let cancelRequested = false
/** 利用者以外の理由で止めた場合の説明。 */
let cancelNote: string | undefined
let currentJobId: string | null = null

/**
 * この状態を「実行中」と見なすか。
 *
 * **画面ごとに書き写さないこと。** 状態が増えたときに書き写した側だけ
 * 漏れ、破壊的な操作の防御が外れる（録音側で実際に起きた事故と同じ形）。
 * 購読した値から判定したい画面はこの関数を使う。
 */
export function isTranscribingStatus(status: TranscribeStatus): boolean {
  return status === 'preparing' || status === 'running'
}

export function isTranscribing(): boolean {
  return isTranscribingStatus(transcribeStore.get().status)
}

/**
 * 中断を要求する。処理中の区間が終わった時点で止まる。
 *
 * @param note 利用者が押した以外の理由で止める場合の説明。画面に出す。
 */
export function cancelTranscription(note?: string): void {
  if (!isTranscribing()) return
  cancelRequested = true
  cancelNote = note
  if (worker && currentJobId) {
    worker.postMessage({ type: 'cancel', jobId: currentJobId })
  }
  log.info('文字起こしの中断を要求しました', note ? { note } : undefined)
}

/**
 * 録音が始まったら文字起こしを止める。
 *
 * 推論は CPU / GPU を張り付かせ、発熱もする。その裏で録音を続けると
 * チャンクの書き込みが遅れ、**このアプリが最優先で守るもの（録音）**が
 * 崩れる。開始時の判定だけでは、実行中に録音が始まった場合を防げない。
 *
 * 文字起こしは途中から再開できるので、止めても失うものはない。
 *
 * 判定は isActiveRecorderState をそのまま使う。これはマイクの取得待ち
 * （preparing、最大 45 秒）も「録音中」に数えるため、**マイクが拒否されて
 * 録音が始まらなかった場合でも文字起こしは止まる**。承知のうえでそうしている。
 *
 *   - 録音が本当に始まる前に推論を降ろせるので、チャンクの書き込みが
 *     最も危ない立ち上がりの瞬間に負荷が残らない
 *   - 無駄に止めても「続きから」で戻せる。逆は戻せない
 *   - 判定を自前の一覧で書き直すと、状態が増えたときに漏れる
 *     （過去に 'stopping' が抜けて防御が外れた事故がある）
 */
function watchRecording(): () => void {
  let wasActive = isActiveRecorderState(recordingStore.get().state)
  return recordingStore.subscribe(() => {
    const active = isActiveRecorderState(recordingStore.get().state)
    if (active && !wasActive) {
      cancelTranscription('録音が始まったため中断しました。あとで続きから実行できます。')
    }
    wasActive = active
  })
}

/** 結果表示を初期に戻す。 */
export function dismissTranscribeResult(): void {
  if (isTranscribing()) return
  transcribeStore.set(INITIAL)
}

// ---------------------------------------------------------------------------
// 設定の解決
// ---------------------------------------------------------------------------

export interface TranscribeSetup {
  spec: ModelSpec
  precision: Precision
  backend: Backend
  threads: number
  /**
   * 推論エンジンの在り処。**メインスレッドで解決したものを Worker へ渡す。**
   *
   * 使う版（asyncify 版か素の版か）は Safari かどうかで変わるが、その判定に
   * 使う navigator.vendor は Worker に存在しない。Worker 側で決め直すと、
   * 落としたものと別のファイルを要求して「準備できていません」になる。
   */
  ortWasmUrl: string
  ortFactoryUrl: string
  /**
   * このモデルがすぐ使える状態か。
   *
   * 判定結果をここに含めるのは、呼び出し側で調べ直させないため。
   * 画面と実行で別々に調べると、食い違ったときに
   * 「準備済みと出ているのに始まらない」という説明のつかない状態になる。
   * 調べ直しは無駄でもある（1 回あたり十数件のキャッシュ参照）。
   */
  ready: boolean
}

/**
 * この端末で使う設定を決める。
 *
 * 優先順位は「明示的に選ばれたモデル → 推奨 → 準備できている他のモデル」。
 *
 * 最後の段が必要な理由: 選択中のモデルを削除したり、推奨が別のモデルへ
 * 変わったりすると、「base はダウンロード済みなのに、選択が small のままで
 * 文字起こしが拒否される」という状態になる。使えるものがあるなら使う。
 *
 * 判定を画面側に書き写さないこと。画面と実行で違うモデルを指すと
 * 「準備済みと出ているのに始まらない」という食い違いになる。
 */
export async function resolveSetup(): Promise<TranscribeSetup> {
  const caps = await collectCapabilities()
  const backend = resolveBackend(caps)
  const names = ortFileNames()
  const common = {
    precision: backend.precision,
    backend: backend.backend,
    threads: wasmThreads(caps),
    ortWasmUrl: ortAssetUrl(names.wasm),
    ortFactoryUrl: ortAssetUrl(names.factory),
  }

  const selected = findModel(settingsStore.get().settings.transcribeModelId)
  // backend を渡す。GPU があっても使わない端末（Safari）で、
  // GPU 前提の推奨に引きずられないようにする
  const preferred =
    selected ?? findModel(recommendModel(caps, await loadLastBenchmark(), backend).modelId)
  if (!preferred) throw new Error('使用するモデルを決められませんでした')

  if ((await checkReadiness(preferred, common.precision)).ready) {
    return { spec: preferred, ...common, ready: true }
  }

  for (const candidate of MODELS) {
    if (candidate.id === preferred.id) continue
    if ((await checkReadiness(candidate, common.precision)).ready) {
      log.info('選択中のモデルが未準備のため、準備できているモデルを使います', {
        selected: preferred.id,
        using: candidate.id,
      })
      return { spec: candidate, ...common, ready: true }
    }
  }

  // どれも準備できていない。呼び出し側が「準備してください」と案内する
  return { spec: preferred, ...common, ready: false }
}

// ---------------------------------------------------------------------------
// Worker とのやりとり
// ---------------------------------------------------------------------------

interface BlockResult {
  segments: RawSegment[]
  cancelled: boolean
}

/**
 * 1 区間を Worker へ渡して結果を待つ。
 *
 * 中断されたときは Worker が何も返さずに終わるため、
 * 'cancel' を送った側で決着させる（返事を待ち続けない）。
 */
function runBlock(
  activeWorker: Worker,
  request: {
    jobId: string
    audio: Float32Array
    offsetMs: number
    setup: TranscribeSetup
    language: 'ja' | 'en'
    verbose: boolean
  },
): Promise<BlockResult> {
  return new Promise((resolve, reject) => {
    const { jobId } = request
    let settled = false
    /** 中断を見張るタイマー。Worker は中断時に何も返さない。 */
    let watch: ReturnType<typeof setInterval> | undefined

    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      if (watch !== undefined) clearInterval(watch)
      activeWorker.removeEventListener('message', onMessage)
      activeWorker.removeEventListener('error', onError)
      fn()
    }

    const segments: RawSegment[] = []

    const onMessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data
      // ログの転送はジョブに紐づかない。専用のリスナが受ける
      if (!message || message.type === 'log') return
      if (message.jobId !== jobId) return

      switch (message.type) {
        case 'loading':
          transcribeStore.patch({ loading: { file: message.file, ratio: message.ratio } })
          break
        case 'segments':
          segments.push(...message.segments)
          break
        case 'done':
          finish(() => resolve({ segments, cancelled: false }))
          break
        case 'error':
          finish(() => reject(new Error(message.message)))
          break
        case 'progress':
          break
      }
    }

    const onError = (event: ErrorEvent) => {
      finish(() => reject(new Error(event.message || 'Worker が異常終了しました')))
    }

    activeWorker.addEventListener('message', onMessage)
    activeWorker.addEventListener('error', onError)

    /*
     * 音声は転送する（複写しない）。区間は slice で作った独立した
     * バッファなので、転送しても元の PCM は壊れない。
     */
    activeWorker.postMessage(
      {
        type: 'transcribe',
        jobId,
        modelId: request.setup.spec.id,
        precision: request.setup.precision,
        backend: request.setup.backend,
        threads: request.setup.threads,
        verbose: request.verbose,
        language: request.language,
        audio: request.audio,
        offsetMs: request.offsetMs,
        ortWasmUrl: request.setup.ortWasmUrl,
        ortFactoryUrl: request.setup.ortFactoryUrl,
      },
      [request.audio.buffer],
    )

    /*
     * 中断されたら Worker は何も返さずに終わる。返事を待ち続けると
     * 「中断したのに画面が止まったまま」になるので、ここで決着させる。
     * ここまでに届いている結果は捨てない。
     */
    watch = setInterval(() => {
      if (!cancelRequested) return
      finish(() => resolve({ segments, cancelled: true }))
    }, 300)
  })
}

// ---------------------------------------------------------------------------
// 本体
// ---------------------------------------------------------------------------

/**
 * 文字起こしを実行する。
 *
 * 録音中は始めない。推論は CPU / GPU を張り付かせて発熱もするため、
 * 「録音を絶対に落とさない」という前提と衝突する。
 */
export async function startTranscription(
  meetingId: string,
  opts: { resume?: boolean } = {},
): Promise<void> {
  if (isTranscribing()) {
    log.warn('すでに実行中のため要求を無視しました', { meetingId })
    return
  }

  if (isActiveRecorderState(recordingStore.get().state)) {
    transcribeStore.set({
      ...INITIAL,
      status: 'error',
      meetingId,
      error: '録音中は文字起こしできません。録音を終えてから実行してください。',
      finishedAt: Date.now(),
    })
    return
  }

  /*
   * 話者識別と同時に走らせない。理由は DiarizeController 側の同じ判定に書いた。
   * 要点は「こちらの書き戻しが segments を丸ごと置き換えるので、
   * 向こうが付けた話者が消える」こと。
   */
  if (isDiarizing()) {
    transcribeStore.set({
      ...INITIAL,
      status: 'error',
      meetingId,
      error: '話者識別の実行中は文字起こしできません。終わってから実行してください。',
      finishedAt: Date.now(),
    })
    return
  }

  cancelRequested = false
  cancelNote = undefined
  currentJobId = null
  transcribeStore.set({ ...INITIAL, status: 'preparing', meetingId })

  // 実行中に録音が始まったら自分から降りる
  const unwatchRecording = watchRecording()

  const startedAt = performance.now()
  let processedMs = 0
  /** 無音として推論を省いた区間の数と、その合計の長さ。 */
  let silentBlocks = 0
  let silentMs = 0
  const collected: Segment[] = []
  /** 重なりで二重に返った発話を捨てるための、採用済みの終端。 */
  let acceptedUntilMs = -Infinity

  try {
    const meeting = await getMeeting(meetingId)
    if (!meeting) throw new Error('会議が見つかりません')

    /*
     * 続きから始める場合は、既にある結果を土台にする。
     *
     * 土台にせず走らせると、書き戻しの時点で前回ぶんが消える
     * （persist は collected をそのまま置き換えるため）。
     */
    const resumeFromMs = opts.resume ? (meeting.transcript.processedUntilMs ?? 0) : 0
    /*
     * **進捗の起点は発言の有無に関わらず合わせる。**
     *
     * 以前は下の `segments.length > 0` の内側にあった。ところが区間を飛ばす
     * 判定（`if (blockEndMs <= resumeFromMs) continue`）は発言の有無を見ない。
     * つまり「先頭が無音の録音を途中まで処理して中断した」会議では
     * **飛ばすのに進捗は 0 から数える**状態になり、
     *
     *   ・飛ばし終えた最初のブロックで doneInRun が一気に 30 分ぶんになり、
     *     速さが数百倍に見えて「残り約 0 分」と出る
     *   ・最初のブロックが終わる前に中断・失敗すると processedUntilMs: 0 が
     *     書かれ、記録済みの進捗が消えて次は先頭から舐め直す
     *
     * ということが起きた。
     */
    if (resumeFromMs > 0) processedMs = resumeFromMs
    if (resumeFromMs > 0 && meeting.segments && meeting.segments.length > 0) {
      collected.push(...meeting.segments)
      acceptedUntilMs = Math.max(...meeting.segments.map((s) => s.endMs))
      /*
       * silentMs は **引き継がない**。
       *
       * 下の集計（silentMs += partMs - coveredMs）は、続きから実行した
       * ときも全パートを頭から数え直す（再開で飛ばすのは窓ごとの推論であって、
       * パートの走査ではない）。ここで前回の値を足すと丸ごと二重に数える。
       */
    }

    /**
     * この実行が始まる前から入っていた発言の数。
     *
     * **ここより前は後始末（cleanup）の対象にしない。** 続きから実行した
     * ときの土台には、人が手で直した本文や、先に付けた話者が入っている。
     * 幻聴の定型句に一致するからといって消すと、利用者が書いた文が
     * 黙って失われる（「ご視聴ありがとうございました」と本当に言われて
     * それを手で直した場合が実際にありうる）。
     */
    const baseCount = collected.length

    const setup = await resolveSetup()
    if (!setup.ready) {
      throw new Error(
        `${setup.spec.label} の準備が完了していません（設定 →「文字起こしモデル」から取得してください）`,
      )
    }

    /**
     * この実行の開始地点。速さの計算に使う。
     *
     * processedMs をそのまま使うと、続きから始めたときに
     * 「19 分ぶんを 3 秒で処理した」ことになって、残り時間の目安が
     * ほぼ 0 と表示される。
     */
    const baselineMs = processedMs

    const assembled = await assembleAudio(meetingId)
    if (assembled.parts.length === 0) throw new Error('音声がありません')

    /*
     * 欠番があると、その付近の認識は必ず乱れる。
     * 「精度が悪い」と受け取られる前に、原因が音声側にあることを残しておく。
     */
    if (assembled.missing.length > 0) {
      log.warn('音声に欠番があるため、その付近の認識は乱れます', {
        meetingId,
        missing: assembled.missing.length,
      })
    }

    const totalMs = meeting.durationMs > 0 ? meeting.durationMs : 0
    transcribeStore.patch({
      status: 'running',
      totalMs,
      processedMs,
      segmentCount: collected.length,
    })

    await patchMeeting(meetingId, (m) => ({
      ...m,
      transcript: {
        ...m.transcript,
        status: 'running',
        model: setup.spec.id,
        language: meeting.lang,
        progress: totalMs > 0 ? Math.min(1, processedMs / totalMs) : 0,
        /*
         * **ここで必ず書く。** 書かないと、下の segments を [] に落とす行と
         * 食い違った状態が保存されうる。
         *
         * 「完了した会議をもう一度、最初から実行 → 最初の定期保存（3 区間ごと）
         * より前にタブが落ちる」と、segments は [] なのに processedUntilMs は
         * 前回の 59 分のまま残る。その状態で「続きから」を押すと、
         * 土台が空のまま音声の大半を飛ばして、ほぼ空の「完了」を作る。
         *
         * processedMs は新規実行なら 0、続きからなら resumeFromMs なので、
         * 同時に書く segments と常に辻褄が合う。
         */
        processedUntilMs: processedMs,
        updatedAt: Date.now(),
      },
      segments: collected.length > 0 ? [...collected] : [],
      /*
       * 最初からやり直すときは、話者に紐づく参加者も落とす。
       *
       * segments を [] にすると話者の割り当ては全部消えるのに、participants は
       * 誰も消していなかった。結果、「話者 1 ／ 0 件の発言」が並び続け、
       * **議事録の書き出しにも、一言も発言していない人が参加者として載る**。
       * mergeSpeakers が同じ後始末を持っている（「残すと 0 件の話者が並び、
       * 参加者として書き出しにも載ってしまう」）ので、こちらにも入れる。
       *
       * 手で足した参加者（speakerKey を持たないもの）は残す。
       * 続きから実行するときは collected に前回ぶんが入っていて割り当ても
       * 生きているので、触らない。
       */
      participants:
        collected.length > 0 ? m.participants : m.participants.filter((pt) => !pt.speakerKey),
    }))

    /*
     * 用語集は開始時に一度だけ読む。
     * 実行中に編集されても、その回の結果の中で表記が揺れないようにする。
     */
    const glossary = await loadGlossary()

    worker = new TranscribeWorker()

    /*
     * Worker 側のログを取り込む。
     *
     * Worker には localStorage が無く、ログ機構も別インスタンスなので、
     * ここで拾わないと「モデルの◯◯が見つからない」といった警告が
     * アプリのログ画面に出ない。実機ではそこしか見られない。
     */
    worker.addEventListener('message', (event: MessageEvent<WorkerMessage>) => {
      if (event.data?.type === 'log') appendLogEntry(event.data.entry)
    })

    const verbose = settingsStore.get().settings.verboseLogging
    /*
     * 無音を飛ばすかどうかは実行の開始時に固定する。
     * 途中で設定が変わると、同じ会議の前半と後半で切り出し方が変わり、
     * 「続きから」の判定（処理済みの位置）と噛み合わなくなる。
     */
    const skipSilence = settingsStore.get().settings.skipSilence
    let blocksSinceSave = 0

    const persist = async (status: 'running' | 'partial' | 'done') => {
      /*
       * 完了したときは 1 に切り上げる。
       *
       * 実際にデコードできる長さは記録上の長さよりわずかに短いことがあり
       * （20.0 秒の記録が 19.62 秒になる等）、計算どおりに書くと
       * 「完了なのに 98%」という表示になる。
       */
      const progress =
        status === 'done' ? 1 : totalMs > 0 ? Math.min(1, processedMs / totalMs) : 0

      await patchMeeting(meetingId, (m) => ({
        ...m,
        segments: [...collected],
        transcript: {
          ...m.transcript,
          status,
          model: setup.spec.id,
          language: meeting.lang,
          progress,
          processedUntilMs: processedMs,
          // 0 件で終わったときに理由を説明できるよう、実測を残す
          silentMs,
          skipSilence,
          updatedAt: Date.now(),
        },
      }))
      invalidateMeetings()
    }

    /** デコードできなかったパートの番号。最後にまとめて伝える。 */
    const undecodableParts: number[] = []

    outer: for (const [order, part] of assembled.parts.entries()) {
      /*
       * **このパートだけが読めないことがある。**
       *
       * パートの先頭チャンクを落とすと、その Blob にはコンテナのヘッダが無く
       * decodeAudioData は必ず失敗する。ここで実行全体を落とすと、
       * 後ろのパートへ二度と到達できない。「続きから」を押しても同じパートの
       * 同じ例外に当たるので、何度やっても先へ進まない。
       *
       * 欠番の検出（上の log.warn）は「その付近の認識は乱れます」と言って
       * 続行する書き方をしているのに、実装はその「付近」で止まっていた。
       * 飛ばして次へ進み、読めなかった範囲は最後に利用者へ伝える。
       */
      const pcm = await decodeToMono16k(part.blob).catch((err: unknown) => {
        undecodableParts.push(part.index)
        log.warn('パートをデコードできませんでした。飛ばして次へ進みます', {
          part: part.index,
          error: err instanceof Error ? err.message : String(err),
        })
        return null
      })
      if (!pcm) {
        // 次のパートの開始まで処理済みとして進める（最後のパートなら進めない）
        const nextStartMs = assembled.parts[order + 1]?.startMs
        if (nextStartMs !== undefined) {
          processedMs = Math.max(processedMs, nextStartMs)
          transcribeStore.patch({ processedMs })
        }
        continue
      }
      const partMs = msOf(pcm.length)

      /*
       * パートの境目で、採用済みの終端を巻き戻す。
       *
       * 長さで区切ったパートは前のパートと **0.3 秒ほど重なっている**
       * （録音側が、切り替えで音を落とさないよう重ねている）。
       * 巻き戻さないと、新しいパートの先頭の発言が「重複」と判定されて
       * **黙って捨てられる**。境目にかかった一言が消えることになる。
       *
       * 重なりを許すと同じ言葉が 2 回出ることがあるが、
       * **重複は読めば分かる。欠落は気付けない。** 迷う場面ではない。
       * 中断でできたパート（前のパートより後に始まる）では、
       * min を取っても値は変わらないので影響しない。
       *
       * ただし **resumeFromMs より前へは戻さない**。
       *
       * 続きから実行すると acceptedUntilMs は既存の結果の終端から始まるが、
       * パート 0 の startMs は 0 なので、min だけだと境界が丸ごと 0 に落ちる。
       * 新規実行では初期値が -Infinity なので min は何もしないため、
       * この巻き戻しが害を出すのは続きから実行したときだけだった。
       *
       * 境界が消えると、再開地点にまたがる窓（最大 2 秒の重なりを持つ）が
       * 返した発言が重複判定をすり抜け、境目で同じ発言が二重に入る。
       * resumeFromMs より前は既に collected に入っているので、
       * そこから始まる発言は定義上すべて重複である。
       */
      acceptedUntilMs = Math.max(resumeFromMs, Math.min(acceptedUntilMs, part.startMs))

      /*
       * 処理する区間を決める。
       *
       * 発話しているところだけを拾う。会議の録音は実際に話している時間の
       * 方が短く、無音に推論を掛けても得るものは無い（時間と発熱を使い、
       * そのうえ Whisper は無音に対して実在しない語を返す）。
       *
       * 判定を切っている場合、および VAD が判定を諦めた場合は
       * 全体が 1 区間として返り、下の planWindows が 60 秒ずつに分ける。
       * つまり従来と同じ動きになる。
       */
      const vad = skipSilence
        ? detectSpeech(pcm, TARGET_SAMPLE_RATE)
        : {
            regions: pcm.length > 0 ? [{ start: 0, end: pcm.length }] : [],
            fallback: true,
            noiseFloor: 0,
            speechRatio: 1,
            enterThreshold: 0,
            exitThreshold: 0,
          }
      const windows = planWindows(vad.regions, TARGET_SAMPLE_RATE, pcm.length)

      /*
       * 窓に入らなかった長さは「無音として省いた」分。
       * 閾値が妥当だったかを後から検証できるよう、実測値を残す。
       */
      const coveredMs = windows.reduce((sum, w) => sum + msOf(w.end - w.start), 0)
      silentMs += Math.max(0, partMs - coveredMs)
      if (skipSilence) {
        log.info('発話区間を検出しました', {
          part: part.index,
          windows: windows.length,
          speechPercent: Math.round((coveredMs / Math.max(1, partMs)) * 100),
          noiseFloor: Number(vad.noiseFloor.toFixed(4)),
          threshold: Number(vad.enterThreshold.toFixed(4)),
          ...(vad.fallback ? { fallback: '判定を諦めて全体を処理します' } : {}),
        })
      }

      for (const window of windows) {
        if (cancelRequested) break outer

        const blockOffsetMs = part.startMs + msOf(window.start)
        const blockEndMs = part.startMs + msOf(window.end)

        /*
         * 続きから始める場合、既に終わっている区間は飛ばす。
         *
         * 音声を切り出す **前** に判定する。後にすると、飛ばす区間ぶんまで
         * 60 秒分（約 3.8MB）の複写を作って捨てることになる。
         * 1 時間の会議を後半から再開すると数十回それが起きる。
         */
        if (blockEndMs <= resumeFromMs) continue

        /*
         * 明らかな無音には推論を掛けない。判定は複写せずに済む subarray で行う。
         *
         * VAD が選んだ区間なら通常ここは通らない。判定を諦めた場合
         * （全体が 1 区間）の保険として残している。
         */
        const view = pcm.subarray(window.start, window.end)
        const silence = checkSilence(view)

        /*
         * 前後の無音を削るのは、VAD が判定を諦めたときだけにする。
         *
         * VAD が選んだ区間には意図した余白（語頭の子音のため）が付いている。
         * そこへ更に削りを掛けると、その余白を削り直すだけの無駄になる。
         */
        const trimmed = silence.silent
          ? { pcm: EMPTY_PCM, offsetSamples: 0 }
          : vad.fallback
            ? trimSilence(view, TARGET_SAMPLE_RATE)
            : { pcm: view, offsetSamples: 0 }

        // 渡すものが無ければ推論を掛けない（空の音声は推論側で例外になる）
        if (trimmed.pcm.length === 0) {
          silentBlocks += 1
          silentMs += blockEndMs - blockOffsetMs
          processedMs = Math.max(processedMs, blockEndMs)
          transcribeStore.patch({ processedMs, loading: undefined })
          continue
        }

        const audioOffsetMs =
          blockOffsetMs + Math.round((trimmed.offsetSamples / TARGET_SAMPLE_RATE) * 1000)

        /*
         * 独立したバッファに複写する。subarray のまま Worker へ転送すると、
         * 元の PCM ごと切り離されて次の区間が空になる。
         */
        const block = trimmed.pcm.slice()

        const jobId = shortId('job')
        currentJobId = jobId
        const result = await runBlock(worker, {
          jobId,
          audio: block,
          offsetMs: audioOffsetMs,
          setup,
          language: meeting.lang,
          verbose,
        })
        currentJobId = null

        for (const raw of result.segments) {
          /*
           * 区間の外へはみ出した時刻は刈り込む。
           *
           * Whisper は無音や短い断片に対して、窓の長さを超える終了時刻を
           * 返すことがある。そのまま acceptedUntilMs に入れると、以降の
           * 区間の発言がすべて「重複」と判定されて **黙って捨てられる**。
           * 1 件の幻の時刻で、残り全部が失われるのが最悪の形。
           */
          const startMs = Math.min(Math.max(raw.startMs, blockOffsetMs), blockEndMs)
          const endMs = Math.min(Math.max(raw.endMs, startMs), blockEndMs)

          // 重なりで二重に返ったものを捨てる（200ms の遊びを見る）
          if (startMs < acceptedUntilMs - 200) continue
          acceptedUntilMs = Math.max(acceptedUntilMs, endMs)
          // 用語集はここで当てる。保存する前に直しておけば、
          // 画面・書き出し・再開のどこから見ても同じ本文になる
          collected.push({
            id: shortId('sg'),
            startMs,
            endMs,
            text: applyGlossary(raw.text, glossary),
          })
        }

        /*
         * 幻聴と繰り返しを落とす。
         *
         * **保存する前に掛ける。** 後回しにすると、画面・書き出し・
         * 「続きから」の再開でそれぞれ違う本文を見ることになる。
         * 何度掛けても結果が変わらない関数なので、区間ごとに掛けてよい。
         *
         * 掛けるのは **この実行で作った分だけ**（baseCount 以降）。
         * 土台に入っている前回ぶんは、人が手で直しているかもしれないし、
         * 話者も付いている。そこへ判定を掛けると、利用者の書いたものを
         * 消しうる。区間をまたいだ繰り返しはこの実行の中では畳めるので、
         * 失うのは「土台の末尾と、この実行の先頭」が同じだった場合だけ。
         */
        const cleaned = cleanupSegments(collected.slice(baseCount))
        if (cleaned.segments.length !== collected.length - baseCount) {
          log.info('幻聴と繰り返しを取り除きました', {
            phrases: cleaned.droppedPhrases,
            repeats: cleaned.collapsedRepeats,
          })
          collected.length = baseCount
          collected.push(...cleaned.segments)
        }

        /*
         * 中断された区間は「処理済み」に数えない。
         *
         * 数えてしまうと、続きから再開したときにその区間を飛ばす。
         * 認識が終わる前に止めた区間なので、結果は 1 件も無い。
         * 実際にこれで「途中まで 98% ／ 結果 0 件」という状態を作り、
         * 続きから始めても何も出なくなった。
         */
        if (result.cancelled) break outer

        /*
         * 進捗は「会議の先頭から見て、どこまで処理したか」で数える。
         * blockOffsetMs は既にパートの開始位置を含んでいる。
         * 区間の重なりで巻き戻らないよう最大値を取る。
         */
        processedMs = Math.max(processedMs, blockEndMs)
        const elapsed = performance.now() - startedAt
        // 速さは「この実行で処理した音声」で測る（続きからの場合、
        // 前回ぶんを含めると残り時間の目安がほぼ 0 になる）
        const doneInRun = processedMs - baselineMs
        transcribeStore.patch({
          processedMs,
          segmentCount: collected.length,
          speed: elapsed > 0 && doneInRun > 0 ? doneInRun / elapsed : undefined,
          loading: undefined,
        })

        blocksSinceSave += 1
        if (blocksSinceSave >= PERSIST_EVERY_BLOCKS) {
          blocksSinceSave = 0
          await persist('running')
        }
      }

      /*
       * このパートは最後まで見終えた。
       *
       * 無音として飛ばした分も「処理済み」に含めて進める。含めないと、
       * 末尾が無音で終わった録音（ほぼ全ての録音がそうなる）で進捗が
       * 100% に届かず、次回の「続きから」が終わった区間をもう一度なめる。
       *
       * ここは中断で来ない（中断は break outer でこの行を飛ばす）。
       * 中断した区間を処理済みに数えると、続きから始めたときに
       * その区間を飛ばして結果が 1 件も出なくなる。
       */
      processedMs = Math.max(processedMs, part.startMs + partMs)
      transcribeStore.patch({ processedMs })
    }

    const cancelled = cancelRequested
    await persist(cancelled ? 'partial' : 'done')

    if (silentMs > 0) {
      /*
       * 閾値が妥当だったかを後から検証できるようにしておく。
       *
       * blocks は「窓まで作ったが無音と判定して渡さなかった数」。
       * VAD が効いていれば窓の段階で外れるので 0 になる（seconds だけ増える）。
       */
      log.info('無音として推論を省いた区間があります', {
        seconds: Math.round(silentMs / 1000),
        blocks: silentBlocks,
      })
    }

    /*
     * 読めなかったパートがあれば必ず伝える。
     *
     * これを出さないと、上の「飛ばして次へ進む」が
     * 「黙って一部が欠けたまま完了と出す」に化ける。progress は
     * 完了時に 1 へ切り上げるので、進捗バーからも欠落は読み取れない。
     */
    const brokenNote =
      undecodableParts.length > 0
        ? `${undecodableParts.length} 個のパート（パート ` +
          `${undecodableParts.map((i) => i + 1).join('・')}）を読み込めませんでした。` +
          'その区間は文字起こしされていません。'
        : undefined

    transcribeStore.set({
      status: cancelled ? 'cancelled' : 'done',
      meetingId,
      ...(cancelled && cancelNote ? { note: cancelNote } : brokenNote ? { note: brokenNote } : {}),
      processedMs,
      totalMs,
      segmentCount: collected.length,
      finishedAt: Date.now(),
    })
    log.info(cancelled ? '文字起こしを中断しました' : '文字起こしが完了しました', {
      meetingId,
      segments: collected.length,
      elapsedMs: Math.round(performance.now() - startedAt),
      audioMs: processedMs,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error('文字起こしに失敗しました', { meetingId, message })

    // ここまでの結果は捨てない。やり直すときに続きから始められる。
    await patchMeeting(meetingId, (m) => ({
      ...m,
      segments: collected.length > 0 ? [...collected] : m.segments,
      transcript: {
        ...m.transcript,
        status: collected.length > 0 ? 'partial' : 'failed',
        processedUntilMs: processedMs,
        error: message,
        updatedAt: Date.now(),
      },
    })).catch(() => undefined)
    invalidateMeetings()

    transcribeStore.set({
      status: 'error',
      meetingId,
      processedMs,
      totalMs: transcribeStore.get().totalMs,
      segmentCount: collected.length,
      error: message,
      finishedAt: Date.now(),
    })
  } finally {
    unwatchRecording()
    currentJobId = null
    cancelRequested = false
    cancelNote = undefined
    /*
     * Worker は毎回終了させる。モデルを載せたまま残すと次回が速くなるが、
     * 数百MBを抱え続けることになり、スマートフォンでは他の操作を壊す。
     */
    worker?.terminate()
    worker = null
    await releaseDecoder()
  }
}
