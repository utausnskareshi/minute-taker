/**
 * 音量メーター。
 *
 * 「置いたけど実は録れていなかった」を防ぐのが目的なので、
 * 見た目のバーだけでなく次の 2 つを検出して UI に伝える。
 *   - 無音が続いている（マイクが塞がれている／権限が実質無効）
 *   - 音が割れている（近すぎる／ゲインが高すぎる）
 */

const SAMPLE_INTERVAL_MS = 100
/** これ未満のピークを無音とみなす。 */
const SILENCE_PEAK = 0.006
/** これ以上を音割れとみなす。 */
const CLIP_PEAK = 0.985

export interface AudioLevel {
  /** 実効値 0..1 */
  rms: number
  /** 瞬間最大値 0..1 */
  peak: number
  /** 直近で音割れが起きたか。 */
  clipping: boolean
  /** 無音が続いている時間 (ms)。0 なら音が入っている。 */
  silentForMs: number
}

export class LevelMeter {
  private ctx?: AudioContext
  private source?: MediaStreamAudioSourceNode
  private analyser?: AnalyserNode
  /**
   * getFloatTimeDomainData は SharedArrayBuffer を裏に持つ配列を受け付けないため、
   * 型引数を ArrayBuffer に固定しておく。
   */
  private buf?: Float32Array<ArrayBuffer>
  private timer?: ReturnType<typeof setInterval>
  private listener?: (level: AudioLevel) => void

  private lastSoundAt = 0
  private clipUntil = 0

  /** 直近の値。UI の初期表示に使う。 */
  current: AudioLevel = { rms: 0, peak: 0, clipping: false, silentForMs: 0 }

  /**
   * ストリームに接続する。
   * 失敗しても録音自体は続けたいので、例外を投げず false を返す。
   */
  attach(stream: MediaStream, onLevel: (level: AudioLevel) => void): boolean {
    try {
      const Ctor =
        window.AudioContext ??
        (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Ctor) return false

      this.ctx = new Ctor()
      this.source = this.ctx.createMediaStreamSource(stream)
      this.analyser = this.ctx.createAnalyser()
      this.analyser.fftSize = 1024
      this.analyser.smoothingTimeConstant = 0.4
      this.source.connect(this.analyser)
      // 出力へは繋がない（繋ぐとハウリングする）

      this.buf = new Float32Array(this.analyser.fftSize)
      this.listener = onLevel
      this.lastSoundAt = Date.now()

      // AudioContext はユーザー操作直後でも suspended で始まることがある
      void this.ctx.resume().catch(() => undefined)

      this.timer = setInterval(() => this.sample(), SAMPLE_INTERVAL_MS)
      return true
    } catch {
      this.detach()
      return false
    }
  }

  private sample(): void {
    const analyser = this.analyser
    const buf = this.buf
    if (!analyser || !buf) return

    /*
     * AudioContext は iOS の割り込み（着信など）やバックグラウンド化で
     * suspended / interrupted になる。この状態では analyser がゼロを返し続けるため、
     * 録音自体は正常なのに「音声が検出されていません」と警告が出続けてしまう。
     * 復帰を試み、走っていない間は無音の判定を進めない。
     */
    const ctx = this.ctx
    if (ctx && ctx.state !== 'running') {
      void ctx.resume().catch(() => undefined)
      // 無音の判定を進めない（録音は正常なのに警告が出るのを防ぐ）
      this.lastSoundAt = Date.now()
      // メーターは直前の値で固まらせず、静止した表示にする
      this.current = { rms: 0, peak: 0, clipping: false, silentForMs: 0 }
      this.listener?.(this.current)
      return
    }

    analyser.getFloatTimeDomainData(buf)

    let sumSquares = 0
    let peak = 0
    for (let i = 0; i < buf.length; i++) {
      const v = buf[i]!
      sumSquares += v * v
      const a = v < 0 ? -v : v
      if (a > peak) peak = a
    }
    const rms = Math.sqrt(sumSquares / buf.length)

    const now = Date.now()
    if (peak >= CLIP_PEAK) this.clipUntil = now + 1200
    if (peak >= SILENCE_PEAK) this.lastSoundAt = now

    this.current = {
      rms,
      peak,
      clipping: now < this.clipUntil,
      silentForMs: peak >= SILENCE_PEAK ? 0 : now - this.lastSoundAt,
    }
    this.listener?.(this.current)
  }

  /** バックグラウンド復帰後に無音判定が誤爆しないようリセットする。 */
  resetSilence(): void {
    this.lastSoundAt = Date.now()
  }

  detach(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    try {
      this.source?.disconnect()
      this.analyser?.disconnect()
    } catch {
      /* noop */
    }
    const ctx = this.ctx
    if (ctx) {
      void ctx.close().catch(() => undefined)
    }
    this.ctx = undefined
    this.source = undefined
    this.analyser = undefined
    this.buf = undefined
    this.listener = undefined
    this.current = { rms: 0, peak: 0, clipping: false, silentForMs: 0 }
  }
}

/**
 * 表示用に対数スケールへ変換する。
 * 生の振幅は小さい値に潰れて見えないため、-60dB を下限としたバー用の 0..1 を返す。
 */
export function levelToBar(amplitude: number, floorDb = -60): number {
  if (amplitude <= 0) return 0
  const db = 20 * Math.log10(amplitude)
  if (db <= floorDb) return 0
  return Math.min(1, (db - floorDb) / -floorDb)
}
