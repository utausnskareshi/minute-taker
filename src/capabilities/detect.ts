/**
 * 端末能力の検出。
 *
 * Phase 2（文字起こし）と Phase 3（話者分離）の実装方針を
 * 実機の事実にもとづいて決めるための材料を集める。
 * 結果は JSON として書き出せるようにしてある。
 */

import { listSupportedMimeTypes } from '../audio/formats'
import { createLogger } from '../core/logger'
import { getStorageInfo } from '../storage/quota'

const log = createLogger('capabilities')

export interface WebGpuInfo {
  supported: boolean
  adapterVendor?: string
  adapterArchitecture?: string
  adapterDescription?: string
  /** f16 に対応していれば推論を高速化できる。 */
  shaderF16?: boolean
  maxBufferMB?: number
  maxStorageBufferMB?: number
  maxComputeInvocations?: number
  error?: string
}

export interface WasmInfo {
  supported: boolean
  simd: boolean
  /** SharedArrayBuffer が使えるか（マルチスレッド WASM の前提）。 */
  threads: boolean
  bulkMemory: boolean
}

export interface Capabilities {
  collectedAt: number
  app: {
    version: string
    baseUrl: string
    /** ホーム画面から起動しているか。 */
    standalone: boolean
    displayMode: string
  }
  device: {
    userAgent: string
    platform: string
    languages: string[]
    hardwareConcurrency: number | null
    /** Chrome 系のみ取得可能。単位 GB。 */
    deviceMemoryGB: number | null
    screen: { width: number; height: number; dpr: number }
    colorScheme: 'dark' | 'light'
    /** iOS / Android / その他の推定。 */
    osGuess: string
    /** ブラウザエンジンの推定。 */
    engineGuess: string
  }
  context: {
    secureContext: boolean
    crossOriginIsolated: boolean
    https: boolean
  }
  recording: {
    mediaDevices: boolean
    mediaRecorder: boolean
    supportedMimeTypes: string[]
    audioContext: boolean
    sampleRate: number | null
    audioWorklet: boolean
    /**
     * WebCodecs。長時間音声を分割デコードできる。
     *
     * **いまは使っていない。** 録音を 20 分でパートに区切ることで
     * decodeAudioData に渡す長さを抑えたので、分割デコードが要らなくなった
     * （src/transcribe/decode.ts 参照）。端末診断で参考として出すだけ。
     */
    audioDecoder: boolean
    audioDecoderOpus: boolean | null
    audioDecoderAac: boolean | null
  }
  compute: {
    wasm: WasmInfo
    webgpu: WebGpuInfo
    webgl2: boolean
  }
  storage: {
    indexedDB: boolean
    /** Origin Private File System。大きなファイルの扱いに有利。 */
    opfs: boolean
    cacheStorage: boolean
    quotaBytes: number | null
    usageBytes: number | null
    persisted: boolean
  }
  pwa: {
    serviceWorker: boolean
    wakeLock: boolean
    webShare: boolean
    /** ファイル共有（議事録・音声の転送に使う）。 */
    webShareFiles: boolean
    shareTarget: boolean
    notification: boolean
  }
}

// ---------------------------------------------------------------------------
// WASM
// ---------------------------------------------------------------------------

/**
 * WASM の機能検出。
 * wasm-feature-detect と同じ、対象命令だけを含む最小モジュールを検証する。
 */
function detectWasm(): WasmInfo {
  const supported = typeof WebAssembly === 'object' && typeof WebAssembly.validate === 'function'
  if (!supported) return { supported: false, simd: false, threads: false, bulkMemory: false }

  const validate = (bytes: number[]): boolean => {
    try {
      return WebAssembly.validate(new Uint8Array(bytes))
    } catch {
      return false
    }
  }

  // v128 型と i8x16.splat / v128.any_true を含むモジュール
  const simd = validate([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0,
    253, 15, 253, 98, 11,
  ])

  // memory.copy を含むモジュール
  const bulkMemory = validate([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 10, 14, 1, 12, 0,
    65, 0, 65, 0, 65, 0, 252, 10, 0, 0, 11,
  ])

  // マルチスレッドは SharedArrayBuffer が必要で、
  // それには COOP/COEP による crossOriginIsolated が必要。
  let threads = false
  try {
    threads =
      typeof SharedArrayBuffer !== 'undefined' &&
      globalThis.crossOriginIsolated === true &&
      new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer instanceof
        SharedArrayBuffer
  } catch {
    threads = false
  }

  return { supported, simd, threads, bulkMemory }
}

// ---------------------------------------------------------------------------
// WebGPU
// ---------------------------------------------------------------------------

interface GpuAdapterInfoLike {
  vendor?: string
  architecture?: string
  description?: string
}

async function detectWebGpu(): Promise<WebGpuInfo> {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu
  if (!gpu) return { supported: false }

  try {
    const adapter = await gpu.requestAdapter()
    if (!adapter) {
      return { supported: false, error: 'GPU アダプタを取得できませんでした' }
    }

    // adapter.info は新しい仕様。古い実装は requestAdapterInfo() を持つ。
    let info: GpuAdapterInfoLike = {}
    const withInfo = adapter as GPUAdapter & {
      info?: GpuAdapterInfoLike
      requestAdapterInfo?: () => Promise<GpuAdapterInfoLike>
    }
    if (withInfo.info) info = withInfo.info
    else if (typeof withInfo.requestAdapterInfo === 'function') {
      try {
        info = await withInfo.requestAdapterInfo()
      } catch {
        /* 取得できなくても致命的ではない */
      }
    }

    const limits = adapter.limits
    const toMB = (bytes: number | undefined) =>
      bytes === undefined ? undefined : Math.round(bytes / (1024 * 1024))

    return {
      supported: true,
      ...(info.vendor ? { adapterVendor: info.vendor } : {}),
      ...(info.architecture ? { adapterArchitecture: info.architecture } : {}),
      ...(info.description ? { adapterDescription: info.description } : {}),
      shaderF16: adapter.features?.has('shader-f16') ?? false,
      maxBufferMB: toMB(limits?.maxBufferSize),
      maxStorageBufferMB: toMB(limits?.maxStorageBufferBindingSize),
      maxComputeInvocations: limits?.maxComputeInvocationsPerWorkgroup,
    }
  } catch (err) {
    return { supported: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------------------------------------------------------------------------
// WebCodecs
// ---------------------------------------------------------------------------

async function detectAudioDecoder(): Promise<{
  supported: boolean
  opus: boolean | null
  aac: boolean | null
}> {
  const Decoder = (globalThis as { AudioDecoder?: typeof AudioDecoder }).AudioDecoder
  if (!Decoder || typeof Decoder.isConfigSupported !== 'function') {
    return { supported: false, opus: null, aac: null }
  }

  const check = async (config: AudioDecoderConfig): Promise<boolean> => {
    try {
      const result = await Decoder.isConfigSupported(config)
      return result.supported === true
    } catch {
      return false
    }
  }

  const [opus, aac] = await Promise.all([
    check({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }),
    check({ codec: 'mp4a.40.2', sampleRate: 44100, numberOfChannels: 1 }),
  ])

  return { supported: true, opus, aac }
}

// ---------------------------------------------------------------------------
// その他
// ---------------------------------------------------------------------------

function detectDisplayMode(): { standalone: boolean; displayMode: string } {
  const modes = ['standalone', 'fullscreen', 'minimal-ui', 'window-controls-overlay', 'browser']
  let displayMode = 'unknown'
  for (const mode of modes) {
    if (window.matchMedia?.(`(display-mode: ${mode})`).matches) {
      displayMode = mode
      break
    }
  }
  // iOS Safari は display-mode を長く実装していなかったため独自プロパティも見る
  const iosStandalone = (navigator as Navigator & { standalone?: boolean }).standalone === true
  return {
    standalone: iosStandalone || displayMode === 'standalone' || displayMode === 'fullscreen',
    displayMode: iosStandalone && displayMode === 'unknown' ? 'standalone (iOS)' : displayMode,
  }
}

function guessPlatform(): { osGuess: string; engineGuess: string } {
  const ua = navigator.userAgent
  const maxTouch = navigator.maxTouchPoints ?? 0

  let osGuess = 'unknown'
  if (/iPhone|iPod/.test(ua)) osGuess = 'iOS'
  else if (/iPad/.test(ua)) osGuess = 'iPadOS'
  // iPad は既定で Mac として名乗るため、タッチ点数で見分ける
  else if (/Macintosh/.test(ua) && maxTouch > 1) osGuess = 'iPadOS'
  else if (/Android/.test(ua)) osGuess = 'Android'
  else if (/Macintosh/.test(ua)) osGuess = 'macOS'
  else if (/Windows/.test(ua)) osGuess = 'Windows'
  else if (/Linux/.test(ua)) osGuess = 'Linux'

  let engineGuess = 'unknown'
  // iOS のブラウザは中身が全部 WebKit なので、まず iOS 判定を優先する
  if (osGuess === 'iOS' || osGuess === 'iPadOS') engineGuess = 'WebKit (iOS)'
  else if (/Edg\//.test(ua)) engineGuess = 'Blink (Edge)'
  else if (/OPR\//.test(ua)) engineGuess = 'Blink (Opera)'
  else if (/SamsungBrowser/.test(ua)) engineGuess = 'Blink (Samsung)'
  else if (/Firefox\//.test(ua)) engineGuess = 'Gecko'
  else if (/Chrome\//.test(ua)) engineGuess = 'Blink (Chrome)'
  else if (/Safari\//.test(ua)) engineGuess = 'WebKit (Safari)'

  return { osGuess, engineGuess }
}

function detectWebShareFiles(): boolean {
  if (typeof navigator.canShare !== 'function') return false
  try {
    const probe = new File([new Uint8Array([0])], 'probe.txt', { type: 'text/plain' })
    return navigator.canShare({ files: [probe] })
  } catch {
    return false
  }
}

function detectWebGl2(): boolean {
  try {
    const canvas = document.createElement('canvas')
    const gl = canvas.getContext('webgl2')
    /*
     * 対応の有無を見るためだけのコンテキストなので、その場で手放す。
     *
     * ブラウザが同時に持てる WebGL コンテキストには上限があり（Chrome では
     * 16 前後で古いものから失われる）、この関数は端末診断の再測定や
     * 文字起こしの開始のたびに呼ばれる。破棄したキャンバスの回収を待つと
     * 解放の時期が読めないので、使わないと分かっている時点で返す。
     *
     * **手元の Chromium では、解放せずに 40 個作っても null にはならず
     * 警告も出なかった**（実測）。つまり現状これで直る不具合があるわけではない。
     * 上限そのものは実在し、端末によって値も挙動も違うため、
     * 「借りたら返す」形にしておく。
     */
    gl?.getExtension('WEBGL_lose_context')?.loseContext()
    return gl !== null
  } catch {
    return false
  }
}

function detectAudio(): { audioContext: boolean; sampleRate: number | null; audioWorklet: boolean } {
  const Ctor =
    window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return { audioContext: false, sampleRate: null, audioWorklet: false }

  let sampleRate: number | null = null
  let audioWorklet = false
  let ctx: AudioContext | undefined
  try {
    ctx = new Ctor()
    sampleRate = ctx.sampleRate
    audioWorklet = typeof ctx.audioWorklet !== 'undefined'
  } catch {
    /* noop */
  } finally {
    void ctx?.close().catch(() => undefined)
  }
  return { audioContext: true, sampleRate, audioWorklet }
}

// ---------------------------------------------------------------------------
// 収集
// ---------------------------------------------------------------------------

/**
 * 直近の結果を短時間だけ使い回す。
 *
 * 収集のたびに AudioContext を作って閉じ、GPU アダプタを要求する。
 * 文字起こしを 1 回動かすだけで（画面・司令塔から）数回呼ばれるため、
 * 素通しにすると無駄が積み上がる。iOS は同時に持てる AudioContext の
 * 数にも上限がある。
 *
 * 端末診断の画面は「いまの状態」を見せる場所なので fresh を指定する。
 */
let memo: { at: number; caps: Promise<Capabilities> } | undefined
const MEMO_TTL_MS = 30_000

/**
 * 端末能力を集める。
 *
 * 覚えておくのは **結果ではなく Promise**。結果だけを覚えると、
 * 同時に呼ばれたぶんはどちらも「まだ無い」と判断して二重に走る
 * （画面と司令塔から同時に呼ばれる経路が実際にある）。
 * 失敗したものは覚えたままにしない。次の呼び出しで測り直す。
 */
export function collectCapabilities(opts: { fresh?: boolean } = {}): Promise<Capabilities> {
  // 経過時間は端末の時刻変更に影響されない performance.now() で測る
  if (!opts.fresh && memo && performance.now() - memo.at < MEMO_TTL_MS) return memo.caps

  const promise = collect()
  memo = { at: performance.now(), caps: promise }
  promise.catch(() => {
    if (memo?.caps === promise) memo = undefined
  })
  return promise
}

async function collect(): Promise<Capabilities> {
  const { standalone, displayMode } = detectDisplayMode()
  const { osGuess, engineGuess } = guessPlatform()
  const audio = detectAudio()

  const [webgpu, decoder, storage] = await Promise.all([
    detectWebGpu(),
    detectAudioDecoder(),
    getStorageInfo(),
  ])

  const caps: Capabilities = {
    collectedAt: Date.now(),
    app: {
      version: __APP_VERSION__,
      baseUrl: import.meta.env.BASE_URL,
      standalone,
      displayMode,
    },
    device: {
      userAgent: navigator.userAgent,
      platform: navigator.platform ?? 'unknown',
      languages: [...(navigator.languages ?? [navigator.language])],
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
      deviceMemoryGB: (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null,
      screen: {
        width: window.screen?.width ?? window.innerWidth,
        height: window.screen?.height ?? window.innerHeight,
        dpr: window.devicePixelRatio ?? 1,
      },
      colorScheme: window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      osGuess,
      engineGuess,
    },
    context: {
      secureContext: window.isSecureContext === true,
      crossOriginIsolated: globalThis.crossOriginIsolated === true,
      https: location.protocol === 'https:',
    },
    recording: {
      mediaDevices: typeof navigator.mediaDevices?.getUserMedia === 'function',
      mediaRecorder: typeof MediaRecorder !== 'undefined',
      supportedMimeTypes: listSupportedMimeTypes(),
      audioContext: audio.audioContext,
      sampleRate: audio.sampleRate,
      audioWorklet: audio.audioWorklet,
      audioDecoder: decoder.supported,
      audioDecoderOpus: decoder.opus,
      audioDecoderAac: decoder.aac,
    },
    compute: {
      wasm: detectWasm(),
      webgpu,
      webgl2: detectWebGl2(),
    },
    storage: {
      indexedDB: typeof indexedDB !== 'undefined',
      opfs: typeof navigator.storage?.getDirectory === 'function',
      cacheStorage: typeof caches !== 'undefined',
      quotaBytes: storage.quota,
      usageBytes: storage.usage,
      persisted: storage.persisted,
    },
    pwa: {
      serviceWorker: 'serviceWorker' in navigator,
      wakeLock: 'wakeLock' in navigator,
      webShare: typeof navigator.share === 'function',
      webShareFiles: detectWebShareFiles(),
      shareTarget: 'launchQueue' in window || osGuess === 'Android',
      notification: 'Notification' in window,
    },
  }

  log.info('端末能力を収集しました', {
    os: osGuess,
    engine: engineGuess,
    webgpu: webgpu.supported,
    simd: caps.compute.wasm.simd,
    threads: caps.compute.wasm.threads,
    mime: caps.recording.supportedMimeTypes[0],
  })

  return caps
}
