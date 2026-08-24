/**
 * モデル準備（ダウンロード）の進行状態。
 *
 * 画面から離れても続くようにモジュール側で持つ。数百MBの取得中に
 * 会議一覧を見に行ったら中断される、という挙動は避けたい。
 */

import { createLogger } from '../core/logger'
import { SPEAKER_LABEL, speakerTargets } from '../diarize/catalog'
import { findModel, type ModelId, type ModelSpec, type Precision } from '../models/catalog'
import {
  downloadTargets,
  type DownloadFailure,
  type DownloadProgress,
  type DownloadTarget,
} from '../models/download'
import { buildTargets } from '../models/prepare'
import { ortAssets } from '../models/runtime'
import { isActiveRecorderState, recordingStore } from '../session/RecordingController'
import { settingsStore, updateSettings } from './app'
import { createStore } from './store'

const log = createLogger('models')

export type PrepareStatus = 'idle' | 'running' | 'done' | 'error' | 'aborted'

/**
 * 何を準備しているか。
 *
 * 文字起こしモデルと話者モデルは別物だが、**同時に落とさない**。
 * 通信とストレージ書き込みを分け合うと両方が遅くなり、
 * 進捗表示も何の進捗か分からなくなる。
 */
export type PrepareKind = 'asr' | 'speaker'

export interface PrepareState {
  status: PrepareStatus
  kind?: PrepareKind
  /** 文字起こしモデルの場合だけ入る。 */
  modelId?: ModelId
  precision?: Precision
  progress: DownloadProgress | null
  /** 失敗したときの説明。 */
  error?: string
  failures: DownloadFailure[]
  /** 中断した理由。利用者が押した場合は空。 */
  note?: string
  /** 完了・失敗した時刻。画面の再読み込みの引き金に使う。 */
  finishedAt?: number
}

export const prepareStore = createStore<PrepareState>({
  status: 'idle',
  progress: null,
  failures: [],
})

let controller: AbortController | null = null
/** 利用者以外の理由で止めた場合の説明。 */
let cancelNote: string | undefined

/**
 * 進捗の通知間隔。
 *
 * 通信の断片は数十KB単位で届くので、そのまま流すと 150MB のファイルで
 * 数千回の再描画になる。間隔を空けても表示は十分になめらかに見える。
 */
const PROGRESS_THROTTLE_MS = 120
let lastProgressAt = 0

export function isPreparing(): boolean {
  return prepareStore.get().status === 'running'
}

/** 1 回の準備の対象。文字起こしモデルと話者モデルで共通の枠。 */
interface PrepareJob {
  kind: PrepareKind
  /** ログと画面に出す名前。 */
  label: string
  modelId?: ModelId
  precision?: Precision
  targets: () => Promise<DownloadTarget[]>
  /** 取得に成功した後の後始末（使用するモデルの設定など）。 */
  afterSuccess?: () => Promise<void>
}

/**
 * 準備を始める。
 *
 * 録音中は始めない。数百MBの取得は通信・CPU・ストレージを同時に使い、
 * 「録音を絶対に落とさない」という前提と衝突する。
 * 判定は RecordingController に集約されたものを使う（書き写すとずれる）。
 *
 * **文字起こしモデルと話者モデルでこの関数を共有する。** 別々に書くと、
 * 録音中の禁止や中断の扱いが片方だけ抜ける（実際に他の箇所でそうなった）。
 */
async function runPreparation(job: PrepareJob): Promise<void> {
  const identity = {
    kind: job.kind,
    ...(job.modelId ? { modelId: job.modelId } : {}),
    ...(job.precision ? { precision: job.precision } : {}),
  }

  if (isPreparing()) {
    log.warn('すでに準備中のため要求を無視しました', { label: job.label })
    return
  }

  if (isActiveRecorderState(recordingStore.get().state)) {
    prepareStore.set({
      status: 'error',
      ...identity,
      progress: null,
      error: '録音中はモデルを準備できません。録音を終えてから実行してください。',
      failures: [],
      finishedAt: Date.now(),
    })
    return
  }

  controller = new AbortController()
  cancelNote = undefined
  const unwatchRecording = watchRecording()
  lastProgressAt = 0
  prepareStore.set({
    status: 'running',
    ...identity,
    progress: null,
    failures: [],
  })
  log.info('モデルの準備を開始します', { label: job.label, ...identity })

  try {
    const targets = await job.targets()
    const outcome = await downloadTargets(targets, {
      signal: controller.signal,
      onProgress: (progress) => {
        const now = performance.now()
        // 完了時（ratio が 1）は間隔を無視して必ず反映する
        if (progress.ratio < 1 && now - lastProgressAt < PROGRESS_THROTTLE_MS) return
        lastProgressAt = now
        prepareStore.patch({ progress })
      },
    })

    if (outcome.aborted) {
      prepareStore.set({
        status: 'aborted',
        ...identity,
        progress: prepareStore.get().progress,
        ...(cancelNote ? { note: cancelNote } : {}),
        failures: outcome.failures,
        finishedAt: Date.now(),
      })
      return
    }

    if (!outcome.ok) {
      const first = outcome.failures.find((f) => !f.optional)
      prepareStore.set({
        status: 'error',
        ...identity,
        progress: prepareStore.get().progress,
        error: first
          ? `${first.label}を取得できませんでした（${first.message}）`
          : '準備に失敗しました',
        failures: outcome.failures,
        finishedAt: Date.now(),
      })
      return
    }

    await job.afterSuccess?.()

    prepareStore.set({
      status: 'done',
      ...identity,
      progress: prepareStore.get().progress,
      failures: outcome.failures,
      finishedAt: Date.now(),
    })
    log.info('モデルの準備が完了しました', { label: job.label, ...identity })
  } catch (err) {
    const messageText = err instanceof Error ? err.message : String(err)
    log.error('モデルの準備に失敗しました', { label: job.label, message: messageText })
    prepareStore.set({
      status: 'error',
      ...identity,
      progress: prepareStore.get().progress,
      error: messageText,
      failures: [],
      finishedAt: Date.now(),
    })
  } finally {
    unwatchRecording()
    cancelNote = undefined
    controller = null
  }
}

/** 文字起こしモデルを準備する。 */
export function startPreparation(spec: ModelSpec, precision: Precision): Promise<void> {
  return runPreparation({
    kind: 'asr',
    label: spec.label,
    modelId: spec.id,
    precision,
    targets: () => buildTargets(spec, precision),
    afterSuccess: async () => {
      /*
       * まだ何も選ばれていなければ、用意したものを使う設定にする。
       *
       * 選ばれていない状態では「端末に応じた推奨」に従うが、それは
       * 端末診断の結果で変わりうる。ダウンロードまでしたモデルが
       * 後で推奨から外れた途端に使われなくなるのは意図に反する。
       * 保存済みの ID がカタログから消えている場合も同じ扱いにする。
       */
      if (!findModel(settingsStore.get().settings.transcribeModelId)) {
        await updateSettings({ transcribeModelId: spec.id }).catch((err: unknown) => {
          log.warn('使用するモデルを保存できませんでした', err)
        })
      }
    },
  })
}

/**
 * 話者モデルを準備する。
 *
 * 推論エンジン（ONNX Runtime）は文字起こしと共用なので、既にあれば
 * 落とし直しにならない（downloadTargets が保管済みのものを飛ばす）。
 */
export function startSpeakerPreparation(): Promise<void> {
  return runPreparation({
    kind: 'speaker',
    label: SPEAKER_LABEL,
    targets: async () => [...(await ortAssets()), ...speakerTargets()],
  })
}

/**
 * 準備を中断する。落とした途中データは残るので、次回は続きから始まる。
 *
 * @param note 利用者が押した以外の理由で止める場合の説明。画面に出す。
 */
export function cancelPreparation(note?: string): void {
  cancelNote = note
  controller?.abort()
}

/**
 * 録音が始まったらモデルの取得を止める。
 *
 * 数百MBの取得は通信とストレージ書き込みを占有する。その裏で録音を続けると
 * チャンクの書き込みが遅れ、**このアプリが最優先で守るもの（録音）**が崩れる。
 * 開始時の判定だけでは、取得中に録音が始まった場合を防げない。
 *
 * 取得は途中から再開できるので、止めても失うものはない。
 */
function watchRecording(): () => void {
  let wasActive = isActiveRecorderState(recordingStore.get().state)
  return recordingStore.subscribe(() => {
    const active = isActiveRecorderState(recordingStore.get().state)
    if (active && !wasActive && isPreparing()) {
      log.info('録音が始まったためモデルの取得を中断します')
      cancelPreparation('録音が始まったため中断しました。あとで続きから取得できます。')
    }
    wasActive = active
  })
}

/** 状態表示を初期に戻す（メッセージを閉じるとき用）。 */
export function dismissPrepareResult(): void {
  if (isPreparing()) return
  prepareStore.set({ status: 'idle', progress: null, failures: [] })
}
