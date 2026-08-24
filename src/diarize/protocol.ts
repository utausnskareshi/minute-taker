/**
 * 話者識別 Worker とのやりとり。
 *
 * 音声のデコードと発言ごとの切り出しはメインスレッドが行う
 * （decodeAudioData は Worker では使えない）。Worker は
 * 「16kHz モノラルの一区間 → 声の特徴ベクトル」だけを受け持つ。
 *
 * 1 回の要求で 1 区間だけ渡す。まとめて渡すとメモリに載る量が読めなくなり
 * （30 分ぶんの発話で 115MB）、進捗も中断もその粒度でしか効かなくなる。
 * モデルは Worker 側で保持し続けるので、要求ごとの読み込みは起きない。
 */

import type { LogEntry } from '../core/logger'
import type { Backend } from '../models/runtime'

/** 話者識別も文字起こしと同じ 16kHz モノラルで扱う。 */
export const TARGET_SAMPLE_RATE = 16000

export interface EmbedRequest {
  type: 'embed'
  jobId: string
  /** 何番目の発言か。結果を突き合わせるために返す。 */
  index: number
  /** 発言の音声（16kHz モノラル）。転送するので呼び出し側では以後使えない。 */
  audio: Float32Array
  backend: Backend
  threads: number
  verbose: boolean
  /**
   * 推論エンジンの在り処。**メインスレッドで解決したものを渡す。**
   *
   * 使う版（asyncify 版か素の版か）の判定に使う navigator.vendor は
   * Worker に存在しない。Worker 側で決め直すと、落としたものと別の
   * ファイルを要求して「準備できていません」になる。
   */
  ortWasmUrl: string
  ortFactoryUrl: string
}

export type WorkerRequest = EmbedRequest | { type: 'cancel'; jobId: string }

export type WorkerMessage =
  | { type: 'loading'; jobId: string; file: string; ratio: number }
  | { type: 'embedded'; jobId: string; index: number; vector: Float32Array }
  | { type: 'error'; jobId: string; message: string; notReady?: boolean }
  | { type: 'log'; entry: LogEntry }
