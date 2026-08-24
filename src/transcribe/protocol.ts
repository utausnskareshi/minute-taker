/**
 * メインスレッドと文字起こし Worker のやりとり。
 *
 * 型を 1 箇所に置くのは、片方だけ直して噛み合わなくなるのを防ぐため。
 * Worker との通信は型検査が効かない（postMessage は any）ので、
 * ここを唯一の取り決めにする。
 */

import type { LogEntry } from '../core/logger'
import type { Precision } from '../models/catalog'
import type { Backend } from '../models/runtime'

/** 文字起こしに渡す音声の要件。ここを外すと結果が無音になる。 */
export const TARGET_SAMPLE_RATE = 16_000

export interface TranscribeRequest {
  type: 'transcribe'
  jobId: string
  modelId: string
  precision: Precision
  backend: Backend
  threads: number
  verbose: boolean
  language: 'ja' | 'en'
  /** 16kHz・モノラルの PCM。 */
  audio: Float32Array
  /**
   * この音声が会議全体の何ミリ秒目から始まるか。
   * 結果の時刻にこれを足して会議全体の時刻にする。
   */
  offsetMs: number
  /**
   * 推論エンジンの在り処（メインスレッドで解決したもの）。
   *
   * **Worker 側で決め直してはいけない。** 使う版（asyncify 版か素の版か）は
   * Safari かどうかで変わるが、その判定に使う navigator.vendor は
   * Worker には存在しない。Worker で決めると、メインスレッドが落としたものと
   * 別のファイルを要求し、「準備できていません」になる（iPhone で実際に起きた）。
   */
  ortWasmUrl: string
  ortFactoryUrl: string
}

export interface CancelRequest {
  type: 'cancel'
  jobId: string
}

export type WorkerRequest = TranscribeRequest | CancelRequest

/** モデルの読み込み進捗（初回だけ時間がかかる）。 */
export interface LoadingMessage {
  type: 'loading'
  jobId: string
  file: string
  /** 0..1 */
  ratio: number
}

/** 認識の進捗。 */
export interface ProgressMessage {
  type: 'progress'
  jobId: string
  /** この要求の中で処理し終えた音声の長さ (ms)。 */
  processedMs: number
  /** この要求で渡された音声の長さ (ms)。 */
  totalMs: number
}

export interface RawSegment {
  /** 会議全体での開始時刻 (ms)。 */
  startMs: number
  endMs: number
  text: string
}

export interface SegmentsMessage {
  type: 'segments'
  jobId: string
  segments: RawSegment[]
}

export interface DoneMessage {
  type: 'done'
  jobId: string
  /** 処理にかかった時間 (ms)。実時間との比を出して目安表示に使う。 */
  elapsedMs: number
}

export interface ErrorMessage {
  type: 'error'
  jobId: string
  message: string
  /** 準備不足（モデルが無い）なら true。再試行ではなく準備を促す。 */
  notReady?: boolean
}

/**
 * Worker 側のログをメインスレッドへ転送する。
 *
 * Worker には localStorage が無く、リングバッファも別インスタンスなので、
 * 転送しないと Worker 内の警告がアプリのログ画面に出ない。
 * スマートフォンではログ画面が唯一の調査手段になる。
 *
 * ジョブに紐づかないので jobId を持たない。受け取り側は type で先に振り分ける。
 */
export interface LogMessage {
  type: 'log'
  entry: LogEntry
}

export type WorkerMessage =
  | LoadingMessage
  | ProgressMessage
  | SegmentsMessage
  | DoneMessage
  | ErrorMessage
  | LogMessage
