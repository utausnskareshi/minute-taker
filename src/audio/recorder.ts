/**
 * 録音エンジン。
 *
 * 「テーブルに置いて 1 時間放置しても録れている」ことを最優先に設計している。
 * 実際に起きる失敗は主に次の 4 つで、それぞれに対策を入れている。
 *
 *   1. 着信・他アプリのマイク使用でトラックが終了する
 *        → track.readyState / onended を監視し、新しいパートとして自動再開
 *   2. MediaRecorder が例外も出さずにデータを出さなくなる（iOS で起きる）
 *        → ウォッチドッグで「最後のチャンクからの経過時間」を監視して検知
 *   3. バックグラウンド化・画面ロックで一時停止する
 *        → Wake Lock（session/wakelock.ts）と復帰時の即時再検査
 *   4. アプリが強制終了する
 *        → チャンクを都度保存（storage/meetings.ts）。ここでは書き込み完了を待つ
 *
 * 時間の基準は performance.now() による経過時間（一時停止分を除く）。
 * epoch 時刻は端末の時刻変更で飛ぶことがあるため使わない。
 */

import { createLogger } from '../core/logger'
import type { AudioContainer } from '../core/types'
import { containerFromMime, extensionFromMime, pickRecordingFormat } from './formats'
import { LevelMeter, type AudioLevel } from './level'

const log = createLogger('recorder')

/** ウォッチドッグの検査間隔。 */
const WATCHDOG_INTERVAL_MS = 2500

/**
 * 1 つのパートの長さの上限。これを超えたら次のパートへ切り替える。
 *
 * 理由は**文字起こしのメモリ**にある。音声のデコードはパート単位で行い、
 * decodeAudioData はパート全体を一度にメモリへ載せる。16kHz モノラルの
 * float32 は 1 分あたり約 3.8MB なので、1 時間続けて録ると 1 パートで
 * 230MB になる。そこに文字起こしモデル（数百MB）が加わると、
 * スマートフォンでは落ちる。
 *
 * 20 分（約 76MB）で区切る。decode.ts が「長すぎる」と警告し始める境目と
 * 同じ値にしてあり、**この切り替えが効いていれば、新しい録音でその警告は
 * 出なくなる**。
 *
 * 区切りはコンテナとして独立したファイルになる。中断からの再開で作られる
 * パートと同じ扱いなので、再生・書き出し・文字起こしはそのまま動く。
 */
const MAX_PART_MS = 20 * 60 * 1000

/**
 * パートを切り替えるとき、古いレコーダーを止めるまでの重なり。
 *
 * `start()` を呼んでも符号化はすぐには始まらない。実測では**切り替えごとに
 * 約 45 ミリ秒の音声が失われていた**（合成音で 45 秒録り、パートの合計が
 * 44.82 秒になった）。新しい方が確実に録り始めるまで古い方も回しておけば、
 * その隙間は埋まる。
 *
 * 重なった分は両方のパートに入るが、**欠落は語を落とす一方、
 * 0.3 秒の重複は聞き直しても分からない。** 迷う場面ではない。
 */
const ROTATE_OVERLAP_MS = 300
/**
 * マイク取得の待ち時間の上限。
 *
 * 権限ダイアログの応答を待つ必要があるため長めに取る。
 * それでも上限を設けるのは、getUserMedia が解決も拒否もしないまま
 * 止まる環境があり、そのままだと画面が永久に「準備中」になるため。
 */
const MIC_ACQUIRE_TIMEOUT_MS = 45_000
/** 停止処理で最後のチャンクを待つ上限。 */
const STOP_TIMEOUT_MS = 4000
/** 保存待ちを待つ上限。これを超えたら諦めて停止処理を進める。 */
const FLUSH_TIMEOUT_MS = 10_000
/**
 * ミュートが続いたら中断とみなす時間。
 *
 * iOS では着信などでトラックが「終了」せず「ミュート」になることがある。
 * その間 MediaRecorder は無音を記録し続けるため、チャンクは届き続けて
 * ウォッチドッグでは検知できない。放置すると通話中ずっと無音が録られる。
 */
const MUTE_TOLERANCE_MS = 8000
/** 自動再開のリトライ間隔。 */
const RESTART_BACKOFF_MS = [400, 1200, 3000, 6000] as const

export type RecorderState =
  | 'idle'
  | 'preparing'
  | 'ready'
  | 'recording'
  | 'paused'
  /** 中断からの復帰を試みている。 */
  | 'recovering'
  | 'stopping'
  | 'stopped'
  | 'error'

export interface InterruptionInfo {
  /** 検知した理由（ログ・UI 表示用）。 */
  reason: 'track-ended' | 'track-muted' | 'no-data' | 'recorder-error' | 'recorder-stopped'
  /** 自動再開を試みるか。 */
  willRestart: boolean
  /** 発生時点の経過時間 (ms)。 */
  atMs: number
}

export interface RecorderCallbacks {
  /**
   * 音声チャンクを受け取ったとき。
   * 返した Promise は停止処理で待たれるので、保存完了まで解決を遅らせてよい。
   */
  onChunk: (blob: Blob, atMs: number, part: number) => Promise<void> | void
  /**
   * 新しいパートを開始する直前。ここで解決を待ってから録音を始めるので、
   * 保存側にパートを登録し終えてからチャンクが届くことが保証される。
   */
  onPartStart?: (
    part: number,
    mimeType: string,
    atMs: number,
    /** なぜ新しいパートになったか。中断と、長さでの区切りを取り違えない。 */
    reason: 'restart-after-interruption' | 'rotate',
  ) => Promise<void> | void
  onStateChange?: (state: RecorderState) => void
  onLevel?: (level: AudioLevel) => void
  onInterruption?: (info: InterruptionInfo) => void
  /** fatal=true なら録音は継続できない。 */
  onError?: (error: Error, fatal: boolean) => void
}

export interface RecorderOptions {
  chunkMs: number
  audioBitsPerSecond: number
  echoCancellation: boolean
  noiseSuppression: boolean
  autoGainControl: boolean
  autoRestartOnInterruption: boolean
  /** 使用するマイク。未指定なら既定。 */
  deviceId?: string
}

export interface PreparedFormat {
  mimeType: string
  container: AudioContainer
  extension: string
  sampleRate: number | null
  channels: number | null
  deviceLabel?: string
}

/** getUserMedia の失敗を日本語のわかりやすい文言にする。 */
function describeMediaError(err: unknown): Error {
  const name = err instanceof Error ? err.name : ''
  const map: Record<string, string> = {
    NotAllowedError:
      'マイクの使用が許可されていません。ブラウザの設定でこのサイトのマイクを許可してください。',
    PermissionDeniedError: 'マイクの使用が許可されていません。',
    SecurityError: 'セキュリティ設定によりマイクを使用できません。HTTPS で開いているか確認してください。',
    NotFoundError: 'マイクが見つかりません。端末にマイクが接続されているか確認してください。',
    DevicesNotFoundError: 'マイクが見つかりません。',
    NotReadableError: 'マイクを他のアプリが使用中です。通話アプリなどを終了してから再試行してください。',
    TrackStartError: 'マイクを開始できませんでした。他のアプリが使用中の可能性があります。',
    AbortError: 'マイクの取得が中断されました。もう一度お試しください。',
    TimeoutError:
      'マイクの取得が完了しませんでした。権限の確認画面が出ている場合は「許可」を選んでから、もう一度お試しください。',
  }
  const message = map[name] ?? `マイクを取得できませんでした（${name || '原因不明'}）`
  const error = new Error(message)
  error.name = name || 'MicrophoneError'
  return error
}

/**
 * 一定時間で解決しなければ TimeoutError で失敗にする。
 * getUserMedia が返ってこないまま固まる環境への保険。
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('タイムアウトしました')
      err.name = 'TimeoutError'
      reject(err)
    }, ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

export class AudioRecorder {
  private stream?: MediaStream
  private recorder?: MediaRecorder
  private readonly meter = new LevelMeter()

  private opts!: RecorderOptions
  private cb!: RecorderCallbacks
  private format!: PreparedFormat

  private state: RecorderState = 'idle'
  private part = 0
  /**
   * いまのパートが始まった時刻（録音開始からの経過 ms）。
   * 長さで区切るために使う。
   */
  private partStartedMs = 0
  /** パートの切り替えが動いている間に、二重に走らせないための印。 */
  private rotating = false
  /**
   * 切り替えで役目を終えつつあるレコーダー（重なりの間だけ生きている）。
   *
   * 停止処理がこの重なりの最中に走ると、こちらを止め忘れて最後のチャンクが
   * 保存待ちに入らないまま会議が確定してしまう。停止側から確実に止めるために持つ。
   */
  private retiring?: MediaRecorder

  /** performance.now() 基準の録音開始時刻。 */
  private clockStart = 0
  /** 一時停止していた合計時間 (ms)。 */
  private pausedTotalMs = 0
  private pauseStartedAt = 0
  /** 最後にチャンクを受け取った performance.now()。 */
  private lastChunkAt = 0

  private watchdogTimer?: ReturnType<typeof setInterval>
  /** ミュートが継続しているかを判定するタイマー。 */
  private muteTimer?: ReturnType<typeof setTimeout>
  private pendingWrites = new Set<Promise<void>>()
  private stopping = false
  private recovering = false
  /** 一時停止中にマイクを失った。再開操作のときに取り直す。 */
  private micLostWhilePaused = false
  private visibilityHandler?: () => void

  // -------------------------------------------------------------------------
  // 公開状態
  // -------------------------------------------------------------------------

  getState(): RecorderState {
    return this.state
  }

  getPart(): number {
    return this.part
  }

  getFormat(): PreparedFormat | undefined {
    return this.format
  }

  /** 1 チャンクの目標長 (ms)。欠落した音声の長さを伝えるのに使う。 */
  getChunkMs(): number {
    return this.opts?.chunkMs ?? 0
  }

  /** 一時停止分を除いた録音経過時間 (ms)。 */
  elapsedMs(): number {
    if (this.clockStart === 0) return 0
    // pauseStartedAt が 0 のときは「一時停止の記録が既に確定済み」なので、
    // 状態が 'paused' でも現在時刻を基準にする。0 を基準にすると
    // 常に 0 が返ってしまう。
    const paused = this.state === 'paused' && this.pauseStartedAt !== 0
    const base = paused ? this.pauseStartedAt : performance.now()
    return Math.max(0, Math.round(base - this.clockStart - this.pausedTotalMs))
  }

  private setState(next: RecorderState): void {
    if (this.state === next) return
    this.state = next
    log.debug(`状態: ${next}`)
    this.cb?.onStateChange?.(next)
  }

  // -------------------------------------------------------------------------
  // 開始
  // -------------------------------------------------------------------------

  /**
   * マイクを取得してフォーマットを確定する。まだ録音は始めない。
   *
   * 2 段階に分けているのは、確定した MIME タイプを使って
   * 会議レコードを作ってから録音を始めたいため。
   * こうするとチャンクが「保存先が無い状態」で届くことがない。
   */
  async prepare(opts: RecorderOptions, cb: RecorderCallbacks): Promise<PreparedFormat> {
    if (this.state !== 'idle' && this.state !== 'stopped' && this.state !== 'error') {
      throw new Error(`録音を準備できません（現在: ${this.state}）`)
    }

    this.opts = opts
    this.cb = cb
    this.stopping = false
    this.recovering = false
    this.micLostWhilePaused = false
    this.part = 0
    this.partStartedMs = 0
    this.rotating = false
    this.pausedTotalMs = 0
    this.pauseStartedAt = 0
    // 前回のセッションの値が残っていると elapsedMs() が誤った値を返す
    this.clockStart = 0
    this.lastChunkAt = 0
    this.clearMuteTimer()
    this.setState('preparing')

    try {
      this.stream = await this.acquireStream()
    } catch (err) {
      this.setState('error')
      throw err
    }

    const picked = pickRecordingFormat()
    if (!picked) {
      this.releaseStream()
      this.setState('error')
      throw new Error('このブラウザは録音（MediaRecorder）に対応していません。')
    }

    const track = this.stream.getAudioTracks()[0]
    const trackSettings = track?.getSettings?.() ?? {}

    // MediaRecorder を作ると実際に採用された MIME タイプが分かる
    let recorder: MediaRecorder
    try {
      recorder = this.createRecorder(picked.mimeType, 0)
    } catch (err) {
      this.releaseStream()
      this.setState('error')
      log.error('MediaRecorder を作成できませんでした', err)
      throw new Error('録音を開始できませんでした。ブラウザが対応していない可能性があります。')
    }
    this.recorder = recorder

    const actualMime = recorder.mimeType || picked.mimeType || 'audio/webm'
    this.format = {
      mimeType: actualMime,
      container: containerFromMime(actualMime),
      extension: extensionFromMime(actualMime),
      sampleRate: trackSettings.sampleRate ?? null,
      channels: trackSettings.channelCount ?? null,
      ...(track?.label ? { deviceLabel: track.label } : {}),
    }

    log.info('録音の準備が完了しました', {
      ...this.format,
      requested: picked.mimeType,
      constraints: trackSettings,
    })

    this.setState('ready')
    return this.format
  }

  /** 実際に録音を開始する。prepare() の後に呼ぶ。 */
  begin(): void {
    if (this.state !== 'ready') throw new Error(`録音を開始できません（現在: ${this.state}）`)
    const recorder = this.recorder
    if (!recorder || !this.stream) throw new Error('録音の準備ができていません')

    this.clockStart = performance.now()
    this.lastChunkAt = this.clockStart

    recorder.start(this.opts.chunkMs)
    this.setState('recording')

    this.meter.attach(this.stream, (level) => this.cb.onLevel?.(level))
    this.watchTrack()
    this.startWatchdog()
    this.watchVisibility()

    log.info('録音を開始しました', { chunkMs: this.opts.chunkMs, mimeType: this.format.mimeType })
  }

  private async acquireStream(): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        'このブラウザではマイクを使用できません。HTTPS でアクセスしているか確認してください。',
      )
    }

    const audio: MediaTrackConstraints = {
      echoCancellation: this.opts.echoCancellation,
      noiseSuppression: this.opts.noiseSuppression,
      autoGainControl: this.opts.autoGainControl,
      channelCount: 1,
      ...(this.opts.deviceId ? { deviceId: { exact: this.opts.deviceId } } : {}),
    }

    /*
     * タイムアウトしても getUserMedia 自体は動き続ける。
     * あとから解決した場合、そのストリームは誰も参照しないまま
     * マイクを掴み続けてしまう（録音していないのにマイク使用中の表示が残る）。
     * 必ず後始末を予約しておく。
     */
    const guarded = async (constraints: MediaStreamConstraints): Promise<MediaStream> => {
      const pending = navigator.mediaDevices.getUserMedia(constraints)
      try {
        return await withTimeout(pending, MIC_ACQUIRE_TIMEOUT_MS)
      } catch (err) {
        void pending
          .then((stream) => {
            log.warn('タイムアウト後に取得できたストリームを解放します')
            for (const track of stream.getTracks()) {
              try {
                track.stop()
              } catch {
                /* noop */
              }
            }
          })
          .catch(() => undefined)
        throw err
      }
    }

    try {
      return await guarded({ audio, video: false })
    } catch (err) {
      // 制約が厳しすぎる端末では緩めて再試行する
      const name = err instanceof Error ? err.name : ''
      if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
        log.warn('制約を満たせなかったため既定設定で再試行します', { audio })
        try {
          return await guarded({ audio: true, video: false })
        } catch (retryErr) {
          throw describeMediaError(retryErr)
        }
      }
      throw describeMediaError(err)
    }
  }

  /**
   * MediaRecorder を作る（まだ録音は始めない）。
   *
   * part は「このレコーダーが出すチャンクが属するパート番号」。
   * this.part から暗黙に読むのではなく引数で受けるのは、パートの登録が
   * 成功するまで this.part を進めたくないため（登録失敗時に番号がずれる）。
   */
  private createRecorder(preferredMime: string, part: number): MediaRecorder {
    const stream = this.stream
    if (!stream) throw new Error('マイクのストリームがありません')

    const options: MediaRecorderOptions = { audioBitsPerSecond: this.opts.audioBitsPerSecond }
    if (preferredMime) options.mimeType = preferredMime

    let recorder: MediaRecorder
    try {
      recorder = new MediaRecorder(stream, options)
    } catch {
      // ビットレート指定を受け付けない環境向けのフォールバック
      log.warn('指定オプションで MediaRecorder を作れなかったため既定値で作成します')
      recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream)
    }

    const capturedPart = part

    recorder.ondataavailable = (ev: BlobEvent) => {
      if (!ev.data || ev.data.size === 0) return
      this.lastChunkAt = performance.now()
      const atMs = this.elapsedMs()
      const result = this.cb.onChunk(ev.data, atMs, capturedPart)
      if (result instanceof Promise) {
        this.pendingWrites.add(result)
        void result
          .catch((err) => log.error('チャンクの保存に失敗しました', err))
          .finally(() => this.pendingWrites.delete(result))
      }
    }

    recorder.onerror = (ev: Event) => {
      const err = (ev as { error?: DOMException }).error
      log.error('MediaRecorder がエラーを報告しました', err ?? ev.type)
      void this.handleFailure('recorder-error')
    }

    return recorder
  }

  // -------------------------------------------------------------------------
  // 一時停止・再開
  // -------------------------------------------------------------------------

  pause(): void {
    const recorder = this.recorder
    if (this.state !== 'recording' || !recorder) return
    try {
      recorder.pause()
    } catch (err) {
      log.warn('一時停止に対応していません', err)
      return
    }
    this.pauseStartedAt = performance.now()
    this.setState('paused')
    log.info('録音を一時停止しました', { atMs: this.elapsedMs() })
  }

  resume(): void {
    if (this.state !== 'paused') return

    // 一時停止していた分を先に確定させる。ここを飛ばすと経過時間に
    // 停止していた時間が混ざる。
    this.pausedTotalMs += performance.now() - this.pauseStartedAt
    this.pauseStartedAt = 0
    this.lastChunkAt = performance.now()
    this.meter.resetSilence()

    // 一時停止中にマイクを失っていた場合は、同じレコーダーでは再開できない。
    // 新しいパートとして取り直す。
    if (this.micLostWhilePaused) {
      this.micLostWhilePaused = false
      log.warn('一時停止中に失ったマイクを取り直します')
      void this.handleFailure('track-ended')
      return
    }

    const recorder = this.recorder
    if (!recorder) {
      log.warn('再開できるレコーダーがありません')
      return
    }
    try {
      recorder.resume()
    } catch (err) {
      log.warn('再開に失敗しました', err)
      return
    }
    this.setState('recording')
    log.info('録音を再開しました', { atMs: this.elapsedMs() })
  }

  // -------------------------------------------------------------------------
  // 停止
  // -------------------------------------------------------------------------

  /**
   * 録音を停止し、最後のチャンクが保存されるまで待つ。
   * 返り値は最終的な録音長 (ms)。
   */
  async stop(): Promise<number> {
    if (this.stopping) return this.elapsedMs()
    this.stopping = true
    this.setState('stopping')

    this.stopWatchdog()
    this.clearMuteTimer()
    this.unwatchVisibility()

    // 一時停止中に止める場合、経過時間を確定させる
    if (this.pauseStartedAt !== 0) {
      this.pausedTotalMs += performance.now() - this.pauseStartedAt
      this.pauseStartedAt = 0
    }
    const elapsed = this.elapsedMs()

    /*
     * 切り替えの重なりの最中に止められた場合、役目を終えつつある方も止める。
     * 止めないと最後のチャンクが出ないまま、下の保存待ちが先に終わる。
     */
    this.stopRetiring()

    const recorder = this.recorder
    if (recorder && recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          log.warn('停止イベントを待ちきれませんでした')
          resolve()
        }, STOP_TIMEOUT_MS)
        recorder.addEventListener(
          'stop',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true },
        )
        try {
          recorder.stop()
        } catch (err) {
          clearTimeout(timer)
          log.warn('停止時に例外が発生しました', err)
          resolve()
        }
      })
    }

    // 保存中のチャンクをすべて待つ（ここを待たないと末尾が失われる）
    await this.flushPendingWrites()

    this.meter.detach()
    this.releaseStream()
    this.recorder = undefined
    this.setState('stopped')

    log.info('録音を停止しました', { durationMs: elapsed, parts: this.part + 1 })
    return elapsed
  }

  /**
   * いま内部に溜まっている音声を即座に吐き出させる。
   *
   * MediaRecorder は次の timeslice が来るまでデータを保持しているため、
   * 離脱時にこれを呼ばないと必ず最大 chunkMs ぶんが失われる。
   * ondataavailable が同期的に発火し、保存が pendingWrites に積まれる。
   */
  requestData(): void {
    /*
     * **切り替え中の古いレコーダーからも吐き出させる。**
     *
     * 20 分の区切りでは新旧が 300ms 重なる。その間にページが破棄されると、
     * 古い方が抱えている「直近の timeslice 以降」（最大 chunkMs＝既定 5 秒）が
     * requestData も stop も掛からないまま消える。その区間は新しいパートにも
     * 入っていない（新しい方は自分が始まった時刻以降しか録っていない）ので、
     * **実際に失われる**。stop と dispose は stopRetiring でこれを回収して
     * いるのに、離脱の経路だけ漏れていた。判断を 3 か所に写さず、
     * 吐き出しを頼まれたらどちらにも掛ける。
     */
    for (const recorder of [this.recorder, this.retiring]) {
      if (!recorder || recorder.state !== 'recording') continue
      try {
        recorder.requestData()
      } catch (err) {
        log.warn('requestData に失敗しました', err)
      }
    }
  }

  /**
   * 保存中の書き込みが全部終わるまで待つ。
   *
   * 上限を設けているのは、IndexedDB が応答しなくなった場合に
   * ここで永久に待ってしまい、停止処理が終わらず画面が
   * 「保存して終了しています…」のまま固まるのを防ぐため。
   */
  async flushPendingWrites(timeoutMs = FLUSH_TIMEOUT_MS): Promise<void> {
    const deadline = performance.now() + timeoutMs
    let guard = 0
    while (this.pendingWrites.size > 0 && guard < 50) {
      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        log.warn('保存待ちが終わらないため打ち切りました', { pending: this.pendingWrites.size })
        return
      }
      await Promise.race([
        Promise.allSettled([...this.pendingWrites]),
        new Promise((r) => setTimeout(r, remaining)),
      ])
      guard++
    }
  }

  private releaseStream(): void {
    // ストリームを手放したらミュート判定も止める（停止後に発火させない）
    this.clearMuteTimer()
    const stream = this.stream
    if (!stream) return
    for (const track of stream.getTracks()) {
      track.onended = null
      track.onmute = null
      track.onunmute = null
      try {
        track.stop()
      } catch {
        /* noop */
      }
    }
    this.stream = undefined
  }

  // -------------------------------------------------------------------------
  // 監視と自動復帰
  // -------------------------------------------------------------------------

  private watchTrack(): void {
    const track = this.stream?.getAudioTracks()[0]
    if (!track) return

    track.onended = () => {
      log.error('マイクのトラックが終了しました')
      this.handleTrackLost('track-ended')
    }

    /*
     * iOS では着信などでトラックが「終了」せず「ミュート」になることがある。
     * この間も MediaRecorder はチャンクを出し続けるので（中身は無音）、
     * ウォッチドッグでは異常と判定できない。ログだけ残して放置すると
     * 通話が終わるまでの数分が無音として記録されてしまう。
     * 一定時間ミュートが続いたら中断として扱い、マイクを取り直す。
     */
    track.onmute = () => {
      log.warn('マイクがミュートされました。継続するようなら取り直します。')
      this.clearMuteTimer()
      this.muteTimer = setTimeout(() => {
        this.muteTimer = undefined
        const current = this.stream?.getAudioTracks()[0]
        if (!current || !current.muted) return
        log.error('ミュートが続いているため中断として扱います')
        this.handleTrackLost('track-muted')
      }, MUTE_TOLERANCE_MS)
    }

    track.onunmute = () => {
      log.info('マイクのミュートが解除されました')
      this.clearMuteTimer()
      this.meter.resetSilence()
      this.lastChunkAt = performance.now()
    }
  }

  private clearMuteTimer(): void {
    if (this.muteTimer !== undefined) {
      clearTimeout(this.muteTimer)
      this.muteTimer = undefined
    }
  }

  private startWatchdog(): void {
    this.stopWatchdog()
    // チャンク 3 回分（最低 9 秒）データが来なければ異常と判断する
    const limit = Math.max(this.opts.chunkMs * 3, 9000)

    this.watchdogTimer = setInterval(() => {
      if (this.state !== 'recording' || this.stopping || this.recovering) return

      const recorder = this.recorder
      const track = this.stream?.getAudioTracks()[0]

      if (!track || track.readyState !== 'live') {
        void this.handleFailure('track-ended')
        return
      }
      if (!recorder || recorder.state === 'inactive') {
        void this.handleFailure('recorder-stopped')
        return
      }
      const idle = performance.now() - this.lastChunkAt
      if (idle > limit) {
        log.error('チャンクが届かなくなりました', { idleMs: Math.round(idle), limit })
        void this.handleFailure('no-data')
        return
      }

      /*
       * 長さで区切る。専用のタイマーを持たずにここへ相乗りする。
       *
       * 一時停止中はこの検査自体が走らない（state が 'recording' でない）ので、
       * 止めていた時間が長さに数えられることもない。
       */
      if (this.elapsedMs() - this.partStartedMs >= MAX_PART_MS) {
        void this.rotatePart()
      }
    }, WATCHDOG_INTERVAL_MS)
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer !== undefined) {
      clearInterval(this.watchdogTimer)
      this.watchdogTimer = undefined
    }
  }

  /**
   * バックグラウンドから戻ったら即座に状態を検査する。
   * iOS では復帰時に録音が死んでいることがあり、
   * ウォッチドッグの次の周期を待たずに気付きたい。
   */
  private watchVisibility(): void {
    this.unwatchVisibility()
    this.visibilityHandler = () => {
      if (document.visibilityState !== 'visible') return
      if (this.state !== 'recording' || this.stopping || this.recovering) return

      this.meter.resetSilence()
      const track = this.stream?.getAudioTracks()[0]
      const recorder = this.recorder
      const idle = performance.now() - this.lastChunkAt

      log.info('前面に復帰しました', {
        trackState: track?.readyState,
        recorderState: recorder?.state,
        idleMs: Math.round(idle),
      })

      if (!track || track.readyState !== 'live') void this.handleFailure('track-ended')
      else if (!recorder || recorder.state === 'inactive') void this.handleFailure('recorder-stopped')
    }
    document.addEventListener('visibilitychange', this.visibilityHandler)
  }

  private unwatchVisibility(): void {
    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
      this.visibilityHandler = undefined
    }
  }

  /**
   * マイクを失ったときの入口。
   *
   * 一時停止中は自動再開しない。ユーザーが意図して止めているのに録音が
   * 再開してしまうのと、一時停止の記録（pauseStartedAt）を確定させずに
   * 状態が 'recording' へ進んで経過時間の計算が壊れるのを避けるため。
   * 失ったことだけ覚えておき、再開操作のときに取り直す。
   */
  private handleTrackLost(reason: InterruptionInfo['reason']): void {
    if (this.stopping) return

    if (this.state === 'paused') {
      this.micLostWhilePaused = true
      log.warn('一時停止中にマイクを失いました。再開時に取り直します。')
      this.cb.onInterruption?.({
        reason,
        willRestart: this.opts.autoRestartOnInterruption,
        atMs: this.elapsedMs(),
      })
      return
    }

    void this.handleFailure(reason)
  }

  /**
   * 中断を検知したときの処理。
   * 旧レコーダーを片付けてから、新しいパートとして録音を再開する。
   */
  private async handleFailure(reason: InterruptionInfo['reason']): Promise<void> {
    if (this.stopping || this.recovering) return
    this.recovering = true
    this.stopWatchdog()

    // 一時停止の記録が未確定のまま復帰すると経過時間が壊れるので、ここで確定させる
    if (this.pauseStartedAt !== 0) {
      this.pausedTotalMs += performance.now() - this.pauseStartedAt
      this.pauseStartedAt = 0
    }
    // 'paused' のまま先へ進むと elapsedMs() の基準がずれる。
    // （resume() や recorder.onerror から一時停止中に入ってくる経路がある）
    if (this.state === 'paused') this.setState('recovering')

    const atMs = this.elapsedMs()
    const willRestart = this.opts.autoRestartOnInterruption

    log.error('録音が中断されました', { reason, atMs, part: this.part, willRestart })
    this.cb.onInterruption?.({ reason, willRestart, atMs })

    // 旧レコーダーの残りデータを回収してから破棄する
    await this.teardownForRestart()

    if (!willRestart) {
      this.recovering = false
      this.setState('error')
      this.cb.onError?.(
        new Error('録音が中断されました。ここまでの音声は保存されています。'),
        true,
      )
      return
    }

    this.setState('recovering')

    /*
     * 復帰の待ち時間は合計 10 秒を超え、そのうえ acquireStream は最大 45 秒待つ。
     * この間にユーザーが停止できる（復帰中も UI には停止ボタンが出ている）ので、
     * 各 await のあとで停止要求を確認しないと、停止したあとにマイクを取り直して
     * 「録音中」に戻ってしまう。そうなると会議レコードは既に確定済みなので
     * チャンクは全部捨てられ、マイクだけが掴まれたまま残る。
     */
    for (let attempt = 0; attempt < RESTART_BACKOFF_MS.length; attempt++) {
      const wait = RESTART_BACKOFF_MS[attempt]!
      await new Promise((r) => setTimeout(r, wait))
      if (this.stopping) {
        log.info('停止が要求されたため自動再開を中止しました')
        this.recovering = false
        return
      }
      try {
        await this.restart()
        log.info('録音を自動再開しました', { part: this.part, attempt: attempt + 1 })
        this.recovering = false
        return
      } catch (err) {
        log.warn(`自動再開に失敗しました（${attempt + 1} 回目）`, err)
        if (this.stopping) {
          this.recovering = false
          return
        }
      }
    }

    this.recovering = false
    if (this.stopping) return
    this.setState('error')
    this.cb.onError?.(
      new Error(
        'マイクを再取得できませんでした。ここまでの音声は保存されています。' +
          '他のアプリを終了してから、新しく録音を開始してください。',
      ),
      true,
    )
  }

  /**
   * 長さで区切って次のパートへ切り替える（中断とは関係のない、計画的な切り替え）。
   *
   * マイクは掴んだままにする。中断からの復帰（restart）と違い、ストリームは
   * 生きているので取り直す必要がない。取り直すと権限ダイアログの再表示や
   * 数秒の空白を招く。
   *
   * ## 順番
   *
   * **新しいレコーダーを始めてから、古いレコーダーを止める。** 逆にすると、
   * 止めてから始めるまでの間の音が丸ごと失われる。重なるのは 2 つの呼び出しの
   * 間のわずかな時間だけで、その分は両方のパートに入る。
   * 数十ミリ秒の重複は聞き直しても分からないが、欠落は語を落とす。
   *
   * ## 失敗しても録音は止めない
   *
   * 切り替えに失敗した場合は、いまのレコーダーのまま録り続ける。
   * 長いパートになるのは「文字起こしのときに重い」だけの問題で、
   * 録音そのものを落とす理由にはならない。
   */
  private async rotatePart(): Promise<void> {
    if (this.rotating || this.stopping || this.recovering) return
    if (this.state !== 'recording') return

    const previous = this.recorder
    if (!previous || !this.stream) return

    this.rotating = true
    const nextPart = this.part + 1
    const startMs = this.elapsedMs()

    try {
      const preferred = pickRecordingFormat()?.mimeType ?? ''
      const next = this.createRecorder(preferred, nextPart)

      // 登録が終わってから録音を始める（チャンクが保存先より先に届かないようにする）
      await this.cb.onPartStart?.(nextPart, next.mimeType || preferred, startMs, 'rotate')

      /*
       * パート登録は IndexedDB への書き込みで、待っている間に停止や中断が
       * 起こりうる。状態が変わっていたら、切り替えは諦める。
       */
      if (this.stopping || this.recovering || this.state !== 'recording') {
        return
      }

      next.start(this.opts.chunkMs)
      /*
       * **実際に始まった時刻で台帳を直す。**
       *
       * startMs は登録の書き込みの **前** に測っている（登録が終わるまで
       * 録音を始められないため）。書き込みに Δ かかると、台帳は startMs、
       * 実際の音は startMs + Δ から始まる。
       *
       * WAV へまとめるときは「台帳の開始位置 − 前パートの終端」を重なりとして
       * 先頭から削るので、この Δ ぶん **余分に削れて音が消える**。前のパートは
       * startMs + Δ + 300ms で終わるため、消えた区間はどちらにも入っていない。
       * さらに以降の音声全体が Δ だけ前へずれ、打刻の位置もずれる。
       * Δ は通常数十 ms だが、容量が逼迫した端末では数百 ms になる。
       *
       * registerPart は「まだチャンクを持たないパートなら startMs を更新する」
       * 分岐を持っているので、同じ番号で呼び直すだけで直る。
       * 20 分に 1 回の書き込みなので費用は無視できる。
       */
      const actualStartMs = this.elapsedMs()
      if (actualStartMs > startMs) {
        try {
          await this.cb.onPartStart?.(nextPart, next.mimeType || preferred, actualStartMs, 'rotate')
        } catch (err) {
          // 直せなくても録音は続ける。ずれるのは書き出しの数十 ms だけ
          log.warn('パートの開始時刻を直せませんでした', err)
        }
      }
      this.part = nextPart
      this.recorder = next
      this.partStartedMs = actualStartMs
      this.lastChunkAt = performance.now()

      /*
       * 古い方を止める。ただし少し待ってから。
       *
       * すぐ止めると、新しいレコーダーが録り始めるまでの隙間が空く
       * （実測で 1 回あたり約 45 ミリ秒）。重ねておけばその隙間は埋まる。
       *
       * onerror を外してから止める。意図した停止でエラーが上がる環境があり、
       * 付けたままだと中断と誤って判定して復旧処理が走る。
       * 最後のチャンクは ondataavailable で届き、**このレコーダーを作った
       * ときのパート番号**に紐づく（番号は閉包で捕まえてある）。
       */
      previous.onerror = null
      this.retiring = previous
      await new Promise((resolve) => setTimeout(resolve, ROTATE_OVERLAP_MS))
      try {
        if (previous.state !== 'inactive') previous.stop()
      } catch (err) {
        log.warn('前のパートのレコーダーを止められませんでした', err)
      } finally {
        if (this.retiring === previous) this.retiring = undefined
      }

      log.info('長さの上限に達したのでパートを切り替えました', {
        part: nextPart,
        atMs: startMs,
      })
    } catch (err) {
      /*
       * 失敗しても録音は続ける。this.part も this.recorder も
       * 進めていないので、いまのレコーダーがそのまま生き続ける。
       */
      log.warn('パートの切り替えに失敗しました（録音はそのまま続けます）', err)
      // 次の周期ですぐ再試行しないよう、区切りの起点だけ進めておく
      this.partStartedMs = startMs
    } finally {
      this.rotating = false
    }
  }

  /** 切り替えの重なりで残っているレコーダーを止める。 */
  private stopRetiring(): void {
    const retiring = this.retiring
    this.retiring = undefined
    if (!retiring || retiring.state === 'inactive') return
    try {
      retiring.stop()
    } catch {
      /* noop */
    }
  }

  /** 中断からの再開に向けて、現在のレコーダーとストリームを片付ける。 */
  private async teardownForRestart(): Promise<void> {
    const recorder = this.recorder
    if (recorder && recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500)
        recorder.addEventListener(
          'stop',
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true },
        )
        try {
          recorder.stop()
        } catch {
          clearTimeout(timer)
          resolve()
        }
      })
    }
    await this.flushPendingWrites()
    this.recorder = undefined
    this.meter.detach()
    this.releaseStream()
  }

  /**
   * 新しいストリームと MediaRecorder で次のパートを開始する。
   *
   * 失敗した場合は「何も変えていない状態」に戻す必要がある。
   *  - this.part を進めない（進めるとパート登録側の採番とずれ、以降のチャンクが
   *    存在しないパートに紐づいて永久に不整合になる）
   *  - 取得したストリームを解放する（残すとマイクを占有したままになる）
   * この 2 点を守らないと、再試行を繰り返すほど状態が壊れていく。
   */
  private async restart(): Promise<void> {
    if (this.stopping) throw new Error('停止処理中のため再開しません')

    const stream = await this.acquireStream()

    // acquireStream は権限待ちで長時間かかることがある。その間に停止された場合は
    // 取得したストリームを掴んだままにせず、すぐ手放す。
    if (this.stopping) {
      for (const track of stream.getTracks()) {
        try {
          track.stop()
        } catch {
          /* noop */
        }
      }
      throw new Error('停止処理中のため再開しません')
    }

    const nextPart = this.part + 1
    const preferred = pickRecordingFormat()?.mimeType ?? ''
    const startMs = this.elapsedMs()

    try {
      this.stream = stream
      const recorder = this.createRecorder(preferred, nextPart)

      // 実際に採用された MIME タイプでパートを登録し、
      // 登録が終わってから録音を始める（チャンクが保存先より先に届かないようにする）
      await this.cb.onPartStart?.(
        nextPart,
        recorder.mimeType || preferred,
        startMs,
        'restart-after-interruption',
      )

      /*
       * パート登録は IndexedDB への書き込みで、待っている間に停止されうる。
       *
       * ここを確認しないと、停止処理が完走したあとに録音が復活する。
       * 会議レコードは既に確定して meetingId が null になっているため、
       * 以降のチャンクはすべて破棄され、しかも停止操作も効かない
       * （停止は meetingId が無いと即座に戻る）という、マイクを掴んだまま
       * 何も保存されない状態に閉じ込められる。
       */
      if (this.stopping) throw new Error('停止処理中のため再開しません')

      /*
       * **recorder.start() が通ってから確定させる。**
       *
       * 以前は this.part / this.partStartedMs を start() の前に進めていた。
       * 登録の書き込みを待っている間に取り直したトラックが再び死ぬと
       * （通話が続いている、他アプリがマイクを奪う）start() は
       * 「使えるトラックが無い」で投げるが、catch はストリームと recorder しか
       * 戻さないので **part だけ進んだまま残る**。次の再試行は part + 1 を使うので、
       * 直前に登録した番号は永久に空のパートとして残った。
       * この関数の docblock が「this.part を進めない」と宣言している内容を、
       * 実装がしていなかった。rotatePart と同じ順番にそろえる。
       */
      recorder.start(this.opts.chunkMs)
      this.part = nextPart
      this.recorder = recorder
      // 中断からの再開も新しいパートの始まり。長さの起点をここに置き直さないと、
      // 復帰した直後に「上限を超えている」と判定されて切り替えが続けて走る
      this.partStartedMs = startMs
      this.lastChunkAt = performance.now()

      this.meter.attach(stream, (level) => this.cb.onLevel?.(level))
      this.watchTrack()
      this.startWatchdog()
      this.setState('recording')
    } catch (err) {
      for (const track of stream.getTracks()) {
        try {
          track.stop()
        } catch {
          /* noop */
        }
      }
      if (this.stream === stream) this.stream = undefined
      this.recorder = undefined
      throw err
    }
  }

  /** 画面を離れるときなどの緊急停止。保存待ちだけ済ませて即座に手放す。 */
  async dispose(): Promise<void> {
    this.stopping = true
    this.stopWatchdog()
    this.clearMuteTimer()
    this.unwatchVisibility()
    this.stopRetiring()
    try {
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop()
    } catch {
      /* noop */
    }
    await this.flushPendingWrites()
    this.meter.detach()
    this.releaseStream()
    this.recorder = undefined
    this.setState('idle')
  }
}
