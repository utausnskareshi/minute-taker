/**
 * 端末の演算性能を測り、文字起こしにかかる時間を概算する。
 *
 * 重要な前提:
 *   ここで出す「60分の会議にかかる時間」は **概算** である。
 *   実際に文字起こしを走らせた時間ではなく、行列積スループットから
 *   外挿した目安にすぎない。
 *
 *   文字起こしを実装したあとも、この外挿のままにしてある。
 *   実測へ置き換えるには 60 分ぶんのモデル実行が要り、
 *   「使えるかどうかを試す前に知りたい」という用途に合わないため。
 *   桁のオーダーが分かれば足りる、という割り切り。
 *
 *   幅（realtimeFactorLow / High）を必ず添えるのはそのため。
 *   1 つの数字で出すと、外挿であることが伝わらない。
 */

import { createLogger } from '../core/logger'
import { kvGet, kvSet } from '../storage/db'
import CpuBenchWorker from './bench.worker?worker'
import type { CpuBenchError, CpuBenchRequest, CpuBenchResponse } from './bench.worker'

const log = createLogger('benchmark')

const CPU_MATRIX_SIZE = 160
const CPU_TARGET_MS = 700

/**
 * JS の行列積から WASM SIMD 実行時の性能を推定する倍率。
 * 128bit SIMD による 4 レーン並列と、より良いレジスタ割り当てを見込んだ控えめな値。
 * 端末によって 2〜5 倍の幅があるため、あくまで桁を合わせるための係数。
 */
const JS_TO_WASM_SIMD_FACTOR = 3

export interface CpuBenchmark {
  /** JavaScript での実測スループット。 */
  jsGflops: number
  /** WASM SIMD 換算の推定スループット。 */
  estimatedWasmGflops: number
  iterations: number
  elapsedMs: number
}

export interface GpuBenchmark {
  supported: boolean
  gflops?: number
  elapsedMs?: number
  error?: string
}

export type PerformanceTier = 'A' | 'B' | 'C' | 'D'

export interface TranscriptionEstimate {
  tier: PerformanceTier
  /** 実行に使われると想定されるバックエンド。 */
  backend: 'webgpu' | 'wasm-simd' | 'wasm'
  /** 60 分の音声にかかる時間の目安（分）。下限と上限。 */
  minutesFor60minLow: number
  minutesFor60minHigh: number
  /** 実時間に対する倍率の目安（1.0 なら実時間と同じ）。 */
  realtimeFactorLow: number
  realtimeFactorHigh: number
  summary: string
  advice: string
}

export interface BenchmarkResult {
  cpu: CpuBenchmark | null
  gpu: GpuBenchmark
  estimate: TranscriptionEstimate
  ranAt: number
}

// ---------------------------------------------------------------------------
// CPU
// ---------------------------------------------------------------------------

export function runCpuBenchmark(): Promise<CpuBenchmark> {
  return new Promise((resolve, reject) => {
    let worker: Worker
    try {
      worker = new CpuBenchWorker()
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }

    const timeout = setTimeout(() => {
      worker.terminate()
      reject(new Error('CPU ベンチマークがタイムアウトしました'))
    }, 20_000)

    worker.onmessage = (ev: MessageEvent<CpuBenchResponse | CpuBenchError>) => {
      clearTimeout(timeout)
      worker.terminate()
      const data = ev.data
      if (!data.ok) {
        reject(new Error(data.error))
        return
      }
      resolve({
        jsGflops: data.gflops,
        estimatedWasmGflops: data.gflops * JS_TO_WASM_SIMD_FACTOR,
        iterations: data.iterations,
        elapsedMs: data.elapsedMs,
      })
    }

    worker.onerror = (ev) => {
      clearTimeout(timeout)
      worker.terminate()
      reject(new Error(ev.message || 'CPU ベンチマークに失敗しました'))
    }

    const request: CpuBenchRequest = { size: CPU_MATRIX_SIZE, targetMs: CPU_TARGET_MS }
    worker.postMessage(request)
  })
}

// ---------------------------------------------------------------------------
// GPU (WebGPU)
// ---------------------------------------------------------------------------

const WORKGROUP_SIZE = 64
const WORKGROUPS = 1024
/** 1 スレッドあたりの FMA 反復回数。 */
const GPU_ITERATIONS = 8000
/** 1 反復で 4 本の積和 → 8 FLOP。 */
const FLOPS_PER_ITERATION = 8

function gpuShader(iterations: number): string {
  return /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> out: array<f32>;

@compute @workgroup_size(${WORKGROUP_SIZE})
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let seed = f32(gid.x) * 0.0001;
  let m = 1.0000001;

  // 依存の連鎖を 4 本に分けて命令レベル並列性を確保する
  var a0 = seed;
  var a1 = seed + 0.25;
  var a2 = seed + 0.5;
  var a3 = seed + 0.75;

  for (var i = 0u; i < ${iterations}u; i = i + 1u) {
    a0 = fma(a0, m, 0.5);
    a1 = fma(a1, m, 0.5);
    a2 = fma(a2, m, 0.5);
    a3 = fma(a3, m, 0.5);
  }

  // 結果を書き出すことで計算が最適化で削除されるのを防ぐ
  out[gid.x] = a0 + a1 + a2 + a3;
}
`
}

export async function runGpuBenchmark(): Promise<GpuBenchmark> {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu
  if (!gpu) return { supported: false, error: 'WebGPU に未対応です' }

  let device: GPUDevice | undefined
  try {
    const adapter = await gpu.requestAdapter()
    if (!adapter) return { supported: false, error: 'GPU アダプタを取得できませんでした' }
    device = await adapter.requestDevice()

    // シェーダのコンパイルエラーを黙って飲まないようにする
    let deviceError: string | undefined
    device.addEventListener?.('uncapturederror', (ev) => {
      deviceError = (ev as GPUUncapturedErrorEvent).error.message
    })

    const threads = WORKGROUP_SIZE * WORKGROUPS
    const outputBytes = threads * 4

    const buffer = device.createBuffer({
      size: outputBytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC,
    })

    const module = device.createShaderModule({ code: gpuShader(GPU_ITERATIONS) })
    const pipeline = device.createComputePipeline({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    })
    const bindGroup = device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer } }],
    })

    const dispatch = () => {
      const encoder = device!.createCommandEncoder()
      const pass = encoder.beginComputePass()
      pass.setPipeline(pipeline)
      pass.setBindGroup(0, bindGroup)
      pass.dispatchWorkgroups(WORKGROUPS)
      pass.end()
      device!.queue.submit([encoder.finish()])
    }

    // ウォームアップ（シェーダのコンパイルと電力状態の立ち上げ）
    dispatch()
    await device.queue.onSubmittedWorkDone()

    const runs = 3
    const start = performance.now()
    for (let i = 0; i < runs; i++) dispatch()
    await device.queue.onSubmittedWorkDone()
    const elapsedMs = performance.now() - start

    buffer.destroy()
    device.destroy()
    device = undefined

    if (deviceError) return { supported: true, error: deviceError }
    if (elapsedMs <= 0) return { supported: true, error: '計測時間を取得できませんでした' }

    const totalFlops = threads * GPU_ITERATIONS * FLOPS_PER_ITERATION * runs
    return {
      supported: true,
      gflops: totalFlops / (elapsedMs / 1000) / 1e9,
      elapsedMs,
    }
  } catch (err) {
    try {
      device?.destroy()
    } catch {
      /* noop */
    }
    return { supported: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------------------------------------------------------------------------
// 推定
// ---------------------------------------------------------------------------

/**
 * 性能から文字起こし時間を概算する。
 *
 * 判定に使う閾値は、Whisper base 相当のモデルを
 * WebGPU / WASM SIMD で動かした場合の公開ベンチマークの
 * おおまかなオーダーに合わせている。精度ではなく桁を合わせるのが目的。
 */
export function estimateTranscription(
  cpu: CpuBenchmark | null,
  gpu: GpuBenchmark,
  hasSimd: boolean,
): TranscriptionEstimate {
  const gpuGflops = gpu.supported && gpu.gflops ? gpu.gflops : 0
  const wasmGflops = cpu?.estimatedWasmGflops ?? 0

  const useGpu = gpuGflops >= 30
  const backend: TranscriptionEstimate['backend'] = useGpu
    ? 'webgpu'
    : hasSimd
      ? 'wasm-simd'
      : 'wasm'

  // 実時間に対する倍率（1.0 = 音声と同じ時間かかる）の範囲を決める
  let rtfLow: number
  let rtfHigh: number
  let tier: PerformanceTier

  if (useGpu && gpuGflops >= 400) {
    tier = 'A'
    rtfLow = 0.05
    rtfHigh = 0.2
  } else if (useGpu && gpuGflops >= 120) {
    tier = 'B'
    rtfLow = 0.15
    rtfHigh = 0.45
  } else if (useGpu || wasmGflops >= 6) {
    tier = 'C'
    rtfLow = 0.4
    rtfHigh = 1.2
  } else {
    tier = 'D'
    rtfLow = 1.0
    rtfHigh = 3.0
  }

  // SIMD が使えない場合は大幅に遅くなる
  if (!useGpu && !hasSimd) {
    rtfLow *= 2.5
    rtfHigh *= 2.5
    tier = 'D'
  }

  const summaries: Record<PerformanceTier, string> = {
    A: '非常に快適。長時間の会議も現実的な時間で処理できます。',
    B: '快適。1 時間程度の会議なら待てる範囲です。',
    C: '実用範囲。処理中は充電しながら放置する運用が向きます。',
    D: '厳しい。短い打ち合わせ向け、または軽量モデルの利用を推奨します。',
  }

  const advices: Record<PerformanceTier, string> = {
    A: '既定モデルは精度重視（small 相当）にできます。',
    B: '既定モデルは base 相当が最適です。長い会議では small も選択できます。',
    C: '既定モデルは base 相当、長時間の会議では tiny 相当を推奨します。処理中は画面を点けたまま充電してください。',
    D: 'tiny 相当の軽量モデルを推奨します。長時間の会議は分割して処理するか、PC 側での処理を検討してください。',
  }

  return {
    tier,
    backend,
    realtimeFactorLow: rtfLow,
    realtimeFactorHigh: rtfHigh,
    minutesFor60minLow: Math.round(60 * rtfLow),
    minutesFor60minHigh: Math.round(60 * rtfHigh),
    summary: summaries[tier],
    advice: advices[tier],
  }
}

/** CPU と GPU の両方を測って推定まで行う。 */
export async function runBenchmark(hasSimd: boolean): Promise<BenchmarkResult> {
  log.info('ベンチマークを開始します')

  let cpu: CpuBenchmark | null = null
  try {
    cpu = await runCpuBenchmark()
  } catch (err) {
    log.warn('CPU ベンチマークに失敗しました', err)
  }

  const gpu = await runGpuBenchmark()
  const estimate = estimateTranscription(cpu, gpu, hasSimd)

  log.info('ベンチマークが完了しました', {
    jsGflops: cpu?.jsGflops?.toFixed(2),
    gpuGflops: gpu.gflops?.toFixed(1),
    tier: estimate.tier,
    backend: estimate.backend,
  })

  return { cpu, gpu, estimate, ranAt: Date.now() }
}

// ---------------------------------------------------------------------------
// 保存
// ---------------------------------------------------------------------------

/**
 * 直近の計測結果を残す。
 *
 * モデルの推奨（src/models/recommend.ts）がこれを使う。
 * 機能の有無だけで判断すると、同じ機能を持つ端末どうしの
 * 数倍の速度差を拾えないため、一度でも実測があるなら優先したい。
 */
const BENCH_KEY = 'bench.last'

export async function saveBenchmark(result: BenchmarkResult): Promise<void> {
  try {
    await kvSet(BENCH_KEY, result)
  } catch (err) {
    // 残せなくても診断そのものは成立している
    log.warn('計測結果を保存できませんでした', err)
  }
}

export async function loadLastBenchmark(): Promise<BenchmarkResult | null> {
  try {
    return (await kvGet<BenchmarkResult>(BENCH_KEY)) ?? null
  } catch (err) {
    log.warn('計測結果を読み込めませんでした', err)
    return null
  }
}
