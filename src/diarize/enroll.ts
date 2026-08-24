/**
 * 声紋の登録（会議前に各自が数秒だけ名乗る）。
 *
 * 登録があると、話者分離は「分離」から「識別」に変わる。
 * 「話者 1・話者 2」ではなく「田中・鈴木」で議事録が出るのは、
 * 読み手にとってまったく別の価値になる。
 *
 * ## マイクの取り合いを避ける
 *
 * 会議の録音中は登録しない。マイクを二重に掴むと、端末によっては
 * **録音側が止まる**。このアプリが最優先で守るものを、補助機能のために
 * 危険にさらさない。
 */

import { createLogger } from '../core/logger'
import { pickRecordingFormat } from '../audio/formats'
import { decodeToMono } from '../audio/wav'
import { isActiveRecorderState, recordingStore } from '../session/RecordingController'
import { addVoiceSample, type Voiceprint } from '../storage/people'
import { settingsStore } from '../state/app'
import { isTranscribing, resolveSetup } from '../transcribe/TranscribeController'
import { checkSpeakerModel } from './catalog'
import { isDiarizing } from './DiarizeController'
import { normalize } from './cluster'
import { embedClip } from './embed'
import { TARGET_SAMPLE_RATE } from './protocol'

const log = createLogger('diarize')

/**
 * いま声の登録が走っているか。
 *
 * **画面の state ではなくモジュールに持つ。** PeopleScreen の `enrolling` は
 * unmount で消えるのに enrollVoice は走り続けるので、外から見える印が要る。
 * enrollVoice の入口にある isDiarizing() と対にして、どちらの順で始めても
 * 同じ Worker に 2 つのジョブが載らないようにする。
 *
 * 数え上げにしているのは、将来まとめて登録する経路が増えたときに
 * 早すぎるクリアが起きないようにするため。
 */
let enrolling = 0

export function isEnrolling(): boolean {
  return enrolling > 0
}

/**
 * 登録を中断したときに投げる。
 *
 * 失敗ではないので、呼び出し側は通知を出さないこと。
 */
export class EnrollAborted extends Error {
  override readonly name = 'EnrollAborted'
  constructor() {
    super('声の登録を中断しました')
  }
}

/** 進行中の録り込みを打ち切る関数。録り込み中だけ立つ。 */
let abortCapture: (() => void) | null = null

/**
 * 進行中の登録を打ち切る。
 *
 * **画面を離れたら必ず呼ぶこと。** 呼ばないと、離れたあとの 6 秒が
 * そのまま録り続けられ、**その音声が声紋として保存される**。
 * addVoiceSample は標本を最大 5 本まで貯めて平均するので、
 * 離席後の環境音や他人の声が、その人の声紋の平均に黙って混ざる。
 * MIN_PEAK は「無音」しか弾かないため、会議室のざわつきは素通りする。
 * 気付きにくく、直すには登録し直すしかない。
 */
export function abortEnroll(): void {
  abortCapture?.()
}

/** 登録に使う録音の長さ。これ以上長くしても精度は上がらない。 */
export const ENROLL_MS = 6000

/** これより短い（＝ほとんど話していない）録音は受け付けない。 */
const MIN_SPEECH_MS = 1500

/** 登録の音量がこれを下回ったら、録れていないと判断する。 */
const MIN_PEAK = 0.02

export interface EnrollResult {
  print: Voiceprint
  /** 登録に使った音声の長さ (ms)。 */
  durationMs: number
}

/**
 * マイクから数秒録って、声の特徴として登録する。
 *
 * 録音の保存は行わない（会議ではないので残す意味がない）。
 * 声の特徴ベクトルだけを端末内に保存する。
 */
export async function enrollVoice(
  participantId: string,
  opts: { durationMs?: number; onPhase?: (phase: 'recording' | 'analyzing') => void } = {},
): Promise<EnrollResult> {
  if (isActiveRecorderState(recordingStore.get().state)) {
    throw new Error('録音中は声を登録できません。録音を終えてからお試しください。')
  }
  /*
   * 話者識別の実行中も登録しない。
   *
   * Worker とモデル（1 つの推論セッション）を共有しているため、同時に走らせると
   * 同じセッションを 2 つの利用者が並行して叩くことになる。安全だと言い切れる
   * 根拠が無く、壊れ方も「ベクトルが混ざる」＝**気付けない形**になる。
   * 登録は数秒で終わる操作なので、待ってもらう方が安い。
   */
  if (isDiarizing()) {
    throw new Error('話者識別の実行中は声を登録できません。終わってからお試しください。')
  }
  /*
   * 文字起こしの実行中も登録しない。
   *
   * こちらは Worker こそ別だが、**推論モデルが 2 つ同時に載る**。
   * 文字起こしと話者識別を排他にしたのと同じ理由で
   * （「数百MBのモデルが 2 つ同時に載る。iPhone では他の操作ごと落ちる」）、
   * 登録も同じ扱いにする。表の穴として片側だけ空いていた。
   */
  if (isTranscribing()) {
    throw new Error('文字起こしの実行中は声を登録できません。終わってからお試しください。')
  }
  if (!(await checkSpeakerModel()).ready) {
    throw new Error('話者モデルの準備が完了していません（設定 →「文字起こしモデル」から取得してください）')
  }

  const durationMs = opts.durationMs ?? ENROLL_MS
  opts.onPhase?.('recording')

  /*
   * ここから先はマイクと Worker を掴む。**外から見える印を立てる。**
   * startDiarization がこれを見て、同じ Worker に 2 つ目のジョブを
   * 載せないようにする（enrollVoice の入口の isDiarizing() と対）。
   */
  enrolling += 1
  try {

    const blob = await captureClip(durationMs)

    opts.onPhase?.('analyzing')
    const pcm = await decodeToMono(blob, TARGET_SAMPLE_RATE)

    /*
     * 録れているかを確かめてから登録する。
     *
     * 無音を登録すると、その人の声紋が「無音」になり、以降の会議で
     * **静かな区間が全部その人として識別される**。気付きにくく、
     * 直すには登録し直すしかない。
     */
    let peak = 0
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i]!
      const abs = v < 0 ? -v : v
      if (abs > peak) peak = abs
    }
    const seconds = pcm.length / TARGET_SAMPLE_RATE
    if (seconds * 1000 < MIN_SPEECH_MS) {
      throw new Error('録音が短すぎます。もう一度お試しください。')
    }
    if (peak < MIN_PEAK) {
      throw new Error(
        '声が入っていないようです。マイクに近づいて、もう一度お名前を話してください。',
      )
    }

    const setup = await resolveSetup()
    const vector = await embedClip(pcm, {
      backend: setup.backend,
      threads: setup.threads,
      verbose: settingsStore.get().settings.verboseLogging,
      ortWasmUrl: setup.ortWasmUrl,
      ortFactoryUrl: setup.ortFactoryUrl,
    })

    const print = await addVoiceSample(participantId, normalize(vector), normalize)
    log.info('声紋を更新しました', {
      participantId,
      samples: print.sampleCount,
      seconds: Number(seconds.toFixed(2)),
      peak: Number(peak.toFixed(3)),
    })
    return { print, durationMs: Math.round(seconds * 1000) }
  } finally {
    // 必ず戻す。戻し損ねると話者識別が二度と始まらなくなる
    enrolling -= 1
  }
}

/**
 * マイクから指定の長さだけ録る。
 *
 * 会議の録音とは別に MediaRecorder を立てる。終わったら必ずマイクを手放す
 * （掴んだままにすると、次の会議録音が「他のアプリが使用中」で始まらない）。
 */
async function captureClip(durationMs: number): Promise<Blob> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('このブラウザではマイクを使用できません')
  }

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      // 登録は「その人の声そのもの」を取りたいので、加工は最小にする
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
    },
  })

  try {
    const format = pickRecordingFormat()
    const recorder = format?.mimeType
      ? new MediaRecorder(stream, { mimeType: format.mimeType })
      : new MediaRecorder(stream)

    const chunks: Blob[] = []
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data)
    }

    const finished = new Promise<void>((resolve, reject) => {
      recorder.onstop = () => resolve()
      recorder.onerror = () => reject(new Error('録音に失敗しました'))
      /*
       * 止まらなかった場合の保険。ここで止まると画面が
       * 「録音中」のまま戻らなくなる。
       */
      setTimeout(() => resolve(), durationMs + 4000)
    })

    recorder.start()

    /*
     * 待っている間に打ち切られたら、そこで止めて **結果を返さない**。
     * 途中まで録れたものを返すと、それが声紋として保存されてしまう。
     */
    let aborted = false
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, durationMs)
      abortCapture = () => {
        aborted = true
        clearTimeout(timer)
        resolve()
      }
    })
    abortCapture = null
    if (recorder.state !== 'inactive') recorder.stop()
    await finished
    if (aborted) throw new EnrollAborted()

    if (chunks.length === 0) throw new Error('音声を取得できませんでした')
    return new Blob(chunks, { type: recorder.mimeType || format?.mimeType || 'audio/webm' })
  } finally {
    abortCapture = null
    for (const track of stream.getTracks()) {
      try {
        track.stop()
      } catch {
        /* noop */
      }
    }
  }
}
