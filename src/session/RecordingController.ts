/**
 * 録音セッションの司令塔。
 *
 * 録音エンジン（audio/recorder.ts）と永続化（storage/meetings.ts）と
 * 画面ロック抑止（session/wakelock.ts）をつなぎ、UI に状態を配る。
 *
 * モジュールレベルのシングルトンにしているのは、
 * 画面遷移（会議一覧を見に行く等）で録音が止まらないようにするため。
 *
 * ストアを 2 つに分けている理由:
 *   recordingStore … 1 秒に 1 回程度の更新（経過時間・保存状況）
 *   levelStore     … 1 秒に 10 回の更新（音量メーター）
 * 音量の更新で画面全体が再描画されるのを避けるため分離している。
 */

import { AudioRecorder, type InterruptionInfo, type RecorderState } from '../audio/recorder'
import type { AudioLevel } from '../audio/level'
import { createLogger } from '../core/logger'
import type { Marker, MarkerKind } from '../core/types'
import {
  addMarker as persistMarker,
  addSpeakerHint as persistSpeakerHint,
  appendChunk,
  beginPart,
  createMeeting,
  patchMeeting,
  recordLostChunk,
  touchHeartbeat,
} from '../storage/meetings'
import { loadSettings } from '../storage/settings'
import { createStore } from '../state/store'
import { WakeLockGuard, isWakeLockSupported } from './wakelock'

const log = createLogger('session')

/**
 * 空き容量不足による失敗かどうか。
 *
 * ブラウザによって名前が違う（QuotaExceededError / NS_ERROR_DOM_QUOTA_REACHED）
 * ため、名前とコードの両方を見る。
 */
function isQuotaError(err: unknown): boolean {
  /*
   * **instanceof Error の内側に置かない。**
   *
   * 名前とコードの両方を見るのは「ブラウザによって名前が違う」ための保険
   * なのに、その保険が `instanceof Error` のガードの内側にあった。
   * DOMException が Error を継承しない処理系＝名前が違うような古い処理系ほど
   * 先に弾かれて到達しない。容量不足が「普通の保存失敗」に落ちると、
   * 即座に諦めずに 150ms 待って 3 回まで再試行する。容量が尽きた状況では
   * それを毎チャンク繰り返すことになる。
   */
  const name = (err as { name?: unknown })?.name
  const message = (err as { message?: unknown })?.message
  if (typeof name === 'string' && /quota/i.test(name)) return true
  if (typeof message === 'string' && /quota/i.test(message)) return true
  const code = (err as { code?: unknown })?.code
  return code === 22
}

/** 無音がこれ以上続いたら警告を出す。 */
const SILENCE_WARN_MS = 20_000
/** UI の経過時間を更新する間隔。 */
const TICK_MS = 500

export interface RecordingSnapshot {
  /** 録音中の会議 ID。未録音なら null。 */
  meetingId: string | null
  title: string
  state: RecorderState
  /** 経過時間 (ms)。一時停止分を除く。 */
  elapsedMs: number
  /**
   * 保存が完了している音声の長さ (ms)。
   * 「今アプリが落ちてもここまでは残る」ことを示す最重要の指標。
   */
  savedUntilMs: number
  savedChunks: number
  savedBytes: number
  /** パート数。1 より大きければ中断からの復帰があった。 */
  parts: number
  markers: Marker[]
  /** 録音中にタップで与えた「話者の目印」の数。 */
  speakerHints: number
  wakeLockActive: boolean
  wakeLockSupported: boolean
  /** 無音が続いている警告。 */
  silenceWarning: boolean
  /** 直近の中断情報（復帰済みでも表示に残す）。 */
  interruption: InterruptionInfo | null
  error: string | null
  /** 開始処理中（マイク権限ダイアログ待ちなど）。 */
  busy: boolean
}

const INITIAL: RecordingSnapshot = {
  meetingId: null,
  title: '',
  state: 'idle',
  elapsedMs: 0,
  savedUntilMs: 0,
  savedChunks: 0,
  savedBytes: 0,
  parts: 1,
  markers: [],
  speakerHints: 0,
  wakeLockActive: false,
  wakeLockSupported: isWakeLockSupported(),
  silenceWarning: false,
  interruption: null,
  error: null,
  busy: false,
}

export const recordingStore = createStore<RecordingSnapshot>(INITIAL)
export const levelStore = createStore<AudioLevel>({
  rms: 0,
  peak: 0,
  clipping: false,
  silentForMs: 0,
})

/**
 * 「録音がまだ動いている」と見なす状態。
 *
 * 画面ごとにこの述語を書き写すと必ずずれる（実際に設定画面とホーム画面で
 * 'stopping' や 'preparing' が抜けており、停止処理中だけ破壊的操作の防御が
 * 外れていた）。判定はここ 1 か所に置き、UI もこれを使う。
 *
 * 'stopping' を含めるのは、最後のチャンクを書いている最中だからである。
 * 外すとその数秒だけ離脱の確認や更新の抑止が効かず、末尾が失われる。
 */
export function isActiveRecorderState(state: RecorderState): boolean {
  return (
    state === 'recording' ||
    state === 'paused' ||
    state === 'recovering' ||
    state === 'preparing' ||
    state === 'stopping'
  )
}

export interface StartOptions {
  title: string
  lang: 'ja' | 'en'
  deviceId?: string
}

class RecordingController {
  private recorder = new AudioRecorder()
  private wakeLock = new WakeLockGuard()
  private ticker?: ReturnType<typeof setInterval>
  private heartbeat?: ReturnType<typeof setInterval>
  private meetingId: string | null = null
  private silenceWarned = false
  /**
   * start() の処理中フラグ。
   *
   * start() は最初にストアを INITIAL（state = 'idle'）で初期化するため、
   * マイク取得を待っている間は state を見ても「録音中」に見えない。
   * 二重に start() が走ると録音が二重起動しかけるので、専用のフラグで守る。
   */
  private starting = false
  /** 連続して保存に失敗した回数。 */
  private saveFailures = 0
  /** 保存できないため中止処理に入っているか。 */
  private aborting = false
  /** finish() が進行中なら、その Promise（二重実行を防ぎつつ合流させる）。 */
  private finishPromise: Promise<void> | null = null

  constructor() {
    this.wakeLock.setChangeListener((active) => recordingStore.patch({ wakeLockActive: active }))
  }

  isActive(): boolean {
    return this.starting || isActiveRecorderState(recordingStore.get().state)
  }

  /** 録音中の会議 ID。他の画面が「この会議は今録音中か」を判定するのに使う。 */
  getActiveMeetingId(): string | null {
    return this.meetingId
  }

  // -------------------------------------------------------------------------
  // 開始
  // -------------------------------------------------------------------------

  async start(options: StartOptions): Promise<string> {
    if (this.isActive()) throw new Error('すでに録音中です')

    this.starting = true
    this.saveFailures = 0
    this.aborting = false
    try {
      return await this.startInner(options)
    } finally {
      this.starting = false
    }
  }

  private async startInner(options: StartOptions): Promise<string> {
    recordingStore.set({ ...INITIAL, busy: true, title: options.title })
    const settings = await loadSettings()

    // 1) マイクを取得してフォーマットを確定（まだ録音は始めない）
    let format
    try {
      format = await this.recorder.prepare(
        {
          chunkMs: settings.chunkMs,
          audioBitsPerSecond: settings.audioBitsPerSecond,
          echoCancellation: settings.echoCancellation,
          noiseSuppression: settings.noiseSuppression,
          autoGainControl: settings.autoGainControl,
          autoRestartOnInterruption: settings.autoRestartOnInterruption,
          ...(options.deviceId ? { deviceId: options.deviceId } : {}),
        },
        {
          onChunk: (blob, atMs, part) => this.handleChunk(blob, atMs, part),
          onPartStart: (part, mimeType, atMs, reason) =>
            this.handlePartStart(part, mimeType, atMs, reason),
          onStateChange: (state) => recordingStore.patch({ state }),
          onLevel: (level) => this.handleLevel(level),
          onInterruption: (info) => recordingStore.patch({ interruption: info }),
          onError: (error, fatal) => this.handleError(error, fatal),
        },
      )
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      recordingStore.patch({ busy: false, state: 'error', error: message })
      throw err
    }

    // 2) 確定したフォーマットで会議レコードを作る
    //
    // ここから先で失敗した場合は必ず dispose() でマイクを解放する。
    // prepare() が成功した時点でマイクを掴んでいるため、解放し忘れると
    // 録音していないのにマイク使用中の表示が残り続けてしまう。
    let meeting
    try {
      meeting = await createMeeting({
        title: options.title,
        mimeType: format.mimeType,
        container: format.container,
        sampleRate: format.sampleRate,
        channels: format.channels,
        chunkMs: settings.chunkMs,
        lang: options.lang,
        ...(format.deviceLabel ? { deviceLabel: format.deviceLabel } : {}),
      })
    } catch (err) {
      await this.recorder.dispose()
      const message = err instanceof Error ? err.message : String(err)
      log.error('会議レコードを作成できませんでした', err)
      recordingStore.patch({
        busy: false,
        state: 'error',
        error: `録音データを保存できませんでした（${message}）`,
      })
      throw err
    }
    this.meetingId = meeting.id

    // 3) 録音開始
    try {
      this.recorder.begin()
    } catch (err) {
      await this.recorder.dispose()
      this.meetingId = null
      const message = err instanceof Error ? err.message : String(err)
      recordingStore.patch({ busy: false, state: 'error', error: message })
      await patchMeeting(meeting.id, (m) => {
        m.status = 'interrupted'
        m.endedAt = Date.now()
      })
      throw err
    }

    recordingStore.patch({ meetingId: meeting.id, busy: false, error: null })

    // 4) 画面ロック抑止（失敗しても録音は続ける）
    if (settings.keepScreenAwake) {
      void this.wakeLock.request()
    }

    this.startTicker()
    log.info('録音セッションを開始しました', { id: meeting.id, title: options.title })
    return meeting.id
  }

  // -------------------------------------------------------------------------
  // 保存とイベント処理
  // -------------------------------------------------------------------------

  /**
   * 音声チャンクを保存する。
   *
   * ここで失敗を握り潰してはいけない。
   * 空き容量が尽きた場合、録音は続いているのに音声だけが失われ続ける
   * （「録れているつもりで録れていない」という最悪の失敗）ため、
   * 保存できないと分かった時点で録音を止めて明確に伝える。
   */
  private async handleChunk(blob: Blob, atMs: number, part: number): Promise<void> {
    const id = this.meetingId
    if (!id) {
      log.warn('会議レコードが未作成のためチャンクを破棄しました', { atMs, bytes: blob.size })
      return
    }

    /*
     * 同じチャンクを一度だけ即座に再試行する。
     *
     * このチャンクは 5 秒ぶんの音声そのものであり、ここで捨てるとその区間は
     * 永久に失われる。Safari では IndexedDB の接続が切れることがあり
     * （db.ts の onclose で張り直す設計）、2 回目で通ることが多い。
     * 容量不足は再試行しても無駄なので即座に諦める。
     */
    let result: Awaited<ReturnType<typeof appendChunk>> | undefined
    let lastError: unknown

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        result = await appendChunk(id, blob, atMs, part)
        lastError = undefined
        break
      } catch (err) {
        lastError = err
        if (isQuotaError(err)) break
        if (attempt === 0) {
          log.warn('チャンクの保存に失敗したため再試行します', {
            bytes: blob.size,
            error: err instanceof Error ? err.message : String(err),
          })
          await new Promise((r) => setTimeout(r, 150))
        }
      }
    }

    if (lastError === undefined && result) {
      this.saveFailures = 0
      recordingStore.patch({
        savedChunks: result.chunkCount,
        savedBytes: result.totalBytes,
        savedUntilMs: atMs,
        // 中止処理に入っている間は、なぜ止まったのかを消してはいけない。
        // 停止までに残りのチャンクが保存できることはあるが、その成功で
        // 「容量が足りません」といったメッセージを上書きしてしまう。
        ...(this.aborting ? {} : { error: null }),
      })
      return
    }

    if (lastError === undefined) {
      // 会議レコードが消えている（別画面から削除された等）。
      // このまま続けても音声は保存されないので止める。
      this.requestAbort('録音先のデータが見つからなくなったため録音を終了しました。')
      return
    }

    // 再試行しても保存できなかった。この区間は失われるので必ず記録する。
    this.saveFailures++
    const quota = isQuotaError(lastError)
    log.error('チャンクを保存できませんでした（音声が欠落します）', {
      consecutiveFailures: this.saveFailures,
      quota,
      bytes: blob.size,
      atMs,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    })

    // 欠落したことを会議レコードに残す。残さないと、あとから
    // 「音声が飛んでいる」ことに誰も気付けない。
    void recordLostChunk(id).catch(() => undefined)

    if (quota) {
      this.requestAbort(
        '端末の空き容量が足りないため録音を終了しました。' +
          'ここまでの音声は保存されています。不要なデータを削除してから録音してください。',
      )
    } else if (this.saveFailures >= 3) {
      this.requestAbort(
        '音声を保存できないため録音を終了しました。ここまでの音声は保存されています。',
      )
    } else {
      recordingStore.patch({
        error: `音声の一部（約 ${Math.round(this.recorder.getChunkMs() / 1000)} 秒）を保存できませんでした。録音は続いています。`,
      })
    }
  }

  /**
   * 保存できない状態を検知したときの中止要求。
   *
   * この関数は ondataavailable の処理中（= 保存待ちの Promise の内側）から
   * 呼ばれる。ここで finish() を await すると、finish() → recorder.stop() →
   * 「保存待ちの完了を待つ」で自分自身を待つことになり進まなくなる。
   * そのため次のタスクへ回してから停止処理に入る。
   */
  private requestAbort(message: string): void {
    if (this.aborting) return
    this.aborting = true
    recordingStore.patch({ error: message })
    log.error('録音を中止します', { message })
    setTimeout(() => {
      void this.finish('interrupted').catch((err) => log.error('中止処理に失敗しました', err))
    }, 0)
  }

  private async handlePartStart(
    part: number,
    mimeType: string,
    atMs: number,
    reason: 'restart-after-interruption' | 'rotate',
  ): Promise<void> {
    const id = this.meetingId
    if (!id) return
    // パート番号は録音側が決める。ここで渡さないと保存側が独自に採番し、
    // 中断を挟んだときに録音側の番号とずれて音声がずれる（beginPart のコメント参照）
    await beginPart(id, mimeType, atMs, reason, part)
    recordingStore.patch({ parts: part + 1 })
  }

  private handleLevel(level: AudioLevel): void {
    levelStore.set(level)

    // 無音警告は状態が変わったときだけメインのストアへ反映する。
    // 一時停止中は音が入らないのが正しいので警告しない
    // （「音声が検出されていません／録音自体は続いています」という
    // 矛盾した案内になってしまう）。
    const paused = recordingStore.get().state === 'paused'
    const warn = !paused && level.silentForMs > SILENCE_WARN_MS
    if (warn !== this.silenceWarned) {
      this.silenceWarned = warn
      recordingStore.patch({ silenceWarning: warn })
      if (warn) log.warn('音声が検出されていません', { silentForMs: level.silentForMs })
    }
  }

  private handleError(error: Error, fatal: boolean): void {
    log.error('録音でエラーが発生しました', { message: error.message, fatal })
    recordingStore.patch({ error: error.message })
    if (fatal) {
      void this.finish('interrupted').catch((err) => log.error('停止処理に失敗しました', err))
    }
  }

  // -------------------------------------------------------------------------
  // 一時停止・再開・停止
  // -------------------------------------------------------------------------

  pause(): void {
    this.recorder.pause()
    recordingStore.patch({ elapsedMs: this.recorder.elapsedMs() })
  }

  resume(): void {
    this.recorder.resume()
  }

  /**
   * 録音を終了して会議を確定する。
   *
   * interrupted は「中止処理と重なって、正常終了ではなく中断として
   * 確定した」ことを表す。UI はこれを見てメッセージを変える。
   */
  async stop(): Promise<{ id: string; interrupted: boolean } | null> {
    const id = this.meetingId

    if (!id) {
      /*
       * 会議レコードが無いのにレコーダーが動いている場合の保険。
       *
       * 復帰処理と停止が競合すると理屈上ここに来うる。何もせずに戻ると
       * マイクを掴んだまま解放できなくなるため、必ず回収する。
       */
      const state = this.recorder.getState()
      if (state !== 'idle' && state !== 'stopped' && state !== 'error') {
        log.error('録音先が無い状態でレコーダーが動作していたため回収します', { state })
        await this.recorder.dispose()
        recordingStore.patch({
          state: 'stopped',
          busy: false,
          meetingId: null,
          error: '録音を保存できない状態になったため停止しました。もう一度録音を開始してください。',
        })
      }
      return null
    }

    recordingStore.patch({ busy: true })
    await this.finish('completed')

    // 中止処理と重なった場合、実際には 'interrupted' で確定していることがある。
    // 呼び出し元が「保存しました」と誤報告しないよう、確定後の状態を見て返す。
    const interrupted = recordingStore.get().state === 'error'
    return { id, interrupted }
  }

  private async finish(status: 'completed' | 'interrupted'): Promise<void> {
    /*
     * 二重実行を防ぐ。ただし「黙って捨てる」のではなく進行中の処理に合流する。
     *
     * finish() は stop()（ユーザー操作）・requestAbort() の setTimeout・
     * handleError(fatal) の 3 経路から来る。捨ててしまうと、中止処理が走っている
     * のに stop() だけが先に戻り、実際は 'interrupted' で確定した会議に対して
     * 「録音を保存しました」と成功を報告してしまう。
     * 合流して待てば、呼び出し元は確定後の状態を見て正しく判断できる。
     */
    if (this.finishPromise) {
      log.debug('停止処理が進行中のため合流します', { status })
      await this.finishPromise
      return
    }

    this.finishPromise = (async () => {
      try {
        await this.finishInner(status)
      } finally {
        // 途中で例外が出ても残さない。
        // 残すと以降の停止操作がすべて無視され、録音を終われなくなる。
        this.finishPromise = null
      }
    })()

    await this.finishPromise
  }

  private async finishInner(status: 'completed' | 'interrupted'): Promise<void> {
    const id = this.meetingId
    this.stopTicker()

    let durationMs = 0
    try {
      durationMs = await this.recorder.stop()
    } catch (err) {
      log.error('停止処理に失敗しました', err)
    }

    await this.wakeLock.release()

    if (id) {
      // 空き容量が尽きて中止した場合、この書き込みも失敗しうる。
      // 失敗しても停止処理自体は完了させる（レコードは status='recording' のまま
      // 残るが、次回起動時に reconcileInterrupted が 'interrupted' に直す）。
      try {
        await patchMeeting(id, (m) => {
          m.status = status
          m.endedAt = Date.now()
          m.durationMs = Math.max(m.durationMs, durationMs)
          m.heartbeatAt = Date.now()
        })
        log.info('会議を確定しました', { id, status, durationMs })
      } catch (err) {
        log.error('会議の確定に失敗しました（次回起動時に復旧されます）', err)
      }
    }

    this.meetingId = null
    this.silenceWarned = false
    this.saveFailures = 0
    this.aborting = false
    recordingStore.patch({
      state: status === 'completed' ? 'stopped' : 'error',
      busy: false,
      elapsedMs: durationMs,
      wakeLockActive: false,
      silenceWarning: false,
      /*
       * ストア側の meetingId も必ず落とす。
       *
       * 残したままにすると、この会議が「まだ録音中」と判定され続ける
       * （会議詳細画面が recordingStore.meetingId との一致で判定しているため、
       * 削除ボタンが永久に押せなくなる）。正常終了は reset() で拾えていたが、
       * 容量枯渇や致命的エラーによる中止は stop() を通らないため漏れていた。
       */
      meetingId: null,
    })
    levelStore.set({ rms: 0, peak: 0, clipping: false, silentForMs: 0 })
  }

  /** 録音を止めずに UI の状態だけ初期化する（録音完了後の画面遷移用）。 */
  reset(): void {
    if (this.isActive()) return
    recordingStore.set({ ...INITIAL })
  }

  // -------------------------------------------------------------------------
  // マーカー
  // -------------------------------------------------------------------------

  async addMarker(kind: MarkerKind, note?: string): Promise<Marker | undefined> {
    const id = this.meetingId
    if (!id) return undefined
    const atMs = this.recorder.elapsedMs()
    const marker = await persistMarker(id, kind, atMs, note)
    if (marker) {
      recordingStore.patch({ markers: [...recordingStore.get().markers, marker] })
      log.info('マーカーを追加しました', { kind, atMs })
    }
    return marker
  }

  /**
   * 「いま話しているのはこの人」を記録する。
   *
   * 押した時刻をそのまま残す。押すのは発話の途中になるので、
   * 後で発言と突き合わせるときに前後の幅を見る（DiarizeController）。
   */
  async addSpeakerHint(participantId: string): Promise<boolean> {
    const id = this.meetingId
    if (!id) return false
    const atMs = this.recorder.elapsedMs()
    const hint = await persistSpeakerHint(id, participantId, atMs)
    if (!hint) return false
    recordingStore.patch({ speakerHints: recordingStore.get().speakerHints + 1 })
    log.info('話者の目印を追加しました', { participantId, atMs })
    return true
  }

  // -------------------------------------------------------------------------
  // タイマー
  // -------------------------------------------------------------------------

  private startTicker(): void {
    this.stopTicker()

    this.ticker = setInterval(() => {
      recordingStore.patch({ elapsedMs: this.recorder.elapsedMs() })
    }, TICK_MS)

    /*
     * チャンクが来ない状態が続く間もハートビートを打ち続ける。
     *
     * 通常の録音中はチャンクの保存が同じトランザクションで
     * heartbeatAt を更新するので何もしなくてよい。しかし
     *   - 一時停止中（ユーザーが意図的に止めている）
     *   - 復帰中（着信などでマイクを奪われ、取り直しを試みている）
     * ではチャンクが 1 つも来ないため、放っておくと 30 秒で
     * 「異常終了した録音」に見えてしまう。
     *
     * 特に復帰中が問題で、通話が長引くと生きているセッションが
     * reconcileInterrupted に interrupted へ落とされ、
     * ホーム画面が録音中の会議を「復旧しますか」と案内し始める。
     */
    this.heartbeat = setInterval(() => {
      const id = this.meetingId
      if (!id) return
      const state = recordingStore.get().state
      // 'recording' はチャンク保存側が更新するので二重に書かない
      if (state === 'recording' || !isActiveRecorderState(state)) return
      void touchHeartbeat(id, this.recorder.elapsedMs())
    }, 5000)
  }

  private stopTicker(): void {
    if (this.ticker !== undefined) {
      clearInterval(this.ticker)
      this.ticker = undefined
    }
    if (this.heartbeat !== undefined) {
      clearInterval(this.heartbeat)
      this.heartbeat = undefined
    }
  }

  /**
   * ページ離脱時。取れるだけ音声を確保する。
   *
   * 保存待ちを流すだけでは足りない。MediaRecorder は次の timeslice まで
   * 内部にデータを溜めているため、そのままだと必ず最大 chunkMs ぶん
   * （既定 5 秒）が失われる。requestData() でいま溜まっている分を
   * 吐き出させてから待つ。
   */
  async handlePageHide(): Promise<void> {
    if (!this.isActive()) return
    log.warn('ページが離脱するため音声を確保します', {
      elapsedMs: this.recorder.elapsedMs(),
    })
    // 切り替え中の古いレコーダーも回収する（stop / dispose と同じ扱い）
    this.recorder.requestData()
    await this.recorder.flushPendingWrites()
  }
}

export const recording = new RecordingController()

/**
 * 離脱時の保険。
 * pagehide は iOS でタブが破棄される直前に最も確実に発火する。
 */
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    void recording.handlePageHide()
  })

  window.addEventListener('beforeunload', (ev) => {
    if (!recording.isActive()) return
    // ブラウザ既定の確認ダイアログを出す（文言はブラウザ側が決める）
    ev.preventDefault()
    ev.returnValue = ''
  })
}
