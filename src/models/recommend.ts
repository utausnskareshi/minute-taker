/**
 * どのモデルを勧めるかの判断。
 *
 * 既定値をコードに埋め込まない方針。実機の数値をまだ持っていない段階で
 * 「既定は base」と決め打ちすると、実機で外したときに直す場所が散らばる。
 * 端末診断（capabilities）と、あればベンチマークの結果から毎回導く。
 *
 * ベンチマークが済んでいればそれを優先する。診断だけの判断は
 * 「WebGPU があるか」「SIMD があるか」といった機能の有無しか見ておらず、
 * 同じ機能を持つ端末どうしの速度差（数倍ある）を拾えない。
 */

import type { BenchmarkResult } from '../capabilities/benchmark'
import type { Capabilities } from '../capabilities/detect'
import type { ModelId } from './catalog'
import type { BackendChoice } from './runtime'

export interface Recommendation {
  modelId: ModelId
  /** そう勧める理由。画面にそのまま出す。 */
  reason: string
  /** ベンチマークの結果を使ったか。使っていなければ精度が落ちる。 */
  fromBenchmark: boolean
}

/**
 * @param backend 実際に使う経路（resolveBackend の結果）。
 *
 *   **渡すこと。** 端末が WebGPU に対応していても、使うとは限らない。
 *   Safari は WebGPU 対応版の推論エンジンを使えないため、
 *   resolveBackend が対応端末でも WASM へ倒す。ここでそれを見ないと
 *   「GPU なので small でも実用的な速さが出ます」と案内しながら、
 *   実際は CPU で何倍もの時間がかかる、という食い違いが起きる。
 *   iPhone は必ずこの経路に入るので、外すと最も困る端末で外れる。
 */
export function recommendModel(
  caps: Capabilities,
  bench?: BenchmarkResult | null,
  backend?: BackendChoice | null,
): Recommendation {
  /*
   * GPU を使わない端末で、計測が GPU 前提だった場合の扱い。
   *
   * bench.estimate.tier は **GPU の実測値から決まる**（benchmark.ts の
   * gpuGflops >= 400 なら A）。ところが resolveBackend は Safari を無条件で
   * WASM へ倒すので、iPhone では「tier A なのに実行は CPU」が普通に起きる。
   * その tier をそのまま信じると、実行は WASM / q8 なのに
   * 「精度重視の small が現実的な時間で終わります」と案内し、しかも
   * 「実測に基づく」バッジが付いて**いちばん信用される**。
   * 244M のモデルを数百MB落とさせたうえで、CPU で何倍もかかる。
   *
   * この場合は tier を捨て、CPU の実測（estimatedWasmGflops）で決め直す。
   * 閾値は benchmark.ts の非 GPU 経路（wasmGflops >= 6 で C、未満は D）に合わせる。
   */
  const gpuEstimateUnusable =
    bench != null && bench.estimate.backend === 'webgpu' && backend != null && backend.backend !== 'webgpu'

  if (bench && gpuEstimateUnusable) {
    const wasmGflops = bench.cpu?.estimatedWasmGflops ?? 0
    return wasmGflops >= 6
      ? {
          modelId: 'whisper-base',
          reason:
            'この端末は GPU を使わず CPU で処理します（計測は GPU 前提の値でした）。' +
            'CPU の実測では base が釣り合いの取れる上限です。',
          fromBenchmark: true,
        }
      : {
          modelId: 'whisper-tiny',
          reason:
            'この端末は GPU を使わず CPU で処理します（計測は GPU 前提の値でした）。' +
            'CPU の実測では base 以上は待ち時間が長くなりすぎます。',
          fromBenchmark: true,
        }
  }

  // 1) 実測があるならそれに従う
  if (bench) {
    const { tier } = bench.estimate
    if (tier === 'A') {
      return {
        modelId: 'whisper-small',
        reason: '計測結果が最上位（A）でした。精度重視の small が現実的な時間で終わります。',
        fromBenchmark: true,
      }
    }
    if (tier === 'D') {
      return {
        modelId: 'whisper-tiny',
        reason: '計測結果が最下位（D）でした。base 以上は待ち時間が長くなりすぎます。',
        fromBenchmark: true,
      }
    }
    return {
      modelId: 'whisper-base',
      reason: `計測結果は ${tier} でした。base が速さと精度の釣り合いで最適です。`,
      fromBenchmark: true,
    }
  }

  // 2) 機能の有無だけで判断する（端末診断のベンチマークを実行すれば精度が上がる）
  const gpu = caps.compute.webgpu
  const wasm = caps.compute.wasm
  const cores = caps.device.hardwareConcurrency ?? 2
  const memoryGB = caps.device.deviceMemoryGB

  /*
   * GPU があっても、実際に使わないなら判断材料にしない。
   * backend を渡さなかった場合だけ、従来どおり機能の有無で見る。
   */
  const usesGpu = backend ? backend.backend === 'webgpu' : true

  if (usesGpu && gpu.supported && gpu.shaderF16 && (gpu.maxBufferMB ?? 0) >= 1024) {
    return {
      modelId: 'whisper-small',
      reason: 'GPU が fp16 と大きなバッファに対応しています。small でも実用的な速さが出ます。',
      fromBenchmark: false,
    }
  }

  if (usesGpu && gpu.supported && gpu.shaderF16) {
    return {
      modelId: 'whisper-base',
      reason: 'GPU で実行できます。base が無理のない選択です。',
      fromBenchmark: false,
    }
  }

  if (!wasm.simd) {
    return {
      modelId: 'whisper-tiny',
      reason: 'SIMD に対応していないため、tiny 以外は実用的な時間で終わりません。',
      fromBenchmark: false,
    }
  }

  if (cores >= 6 || (memoryGB !== null && memoryGB >= 4)) {
    return {
      modelId: 'whisper-base',
      reason: 'CPU（WASM）で実行します。コア数と搭載メモリから base までは無理がありません。',
      fromBenchmark: false,
    }
  }

  return {
    modelId: 'whisper-tiny',
    reason: 'CPU（WASM）で実行します。控えめな構成のため、まず tiny で試すことを勧めます。',
    fromBenchmark: false,
  }
}

export interface CapacityCheck {
  enough: boolean
  /** 不足している場合のメッセージ。 */
  message?: string
}

/**
 * 空き容量が足りるかを見る。
 *
 * quota は「使ってよい上限」であって空き容量そのものではないが、
 * ブラウザから取れるのはこれだけなのでこれで判断する。
 * 余裕を 1.3 倍見るのは、ダウンロード中は途中データと完成品が
 * 一時的に同時に存在するため。
 */
export function checkCapacity(caps: Capabilities, requiredBytes: number): CapacityCheck {
  const quota = caps.storage.quotaBytes
  const usage = caps.storage.usageBytes
  if (quota === null || usage === null) return { enough: true }

  const free = quota - usage
  const needed = requiredBytes * 1.3
  if (free >= needed) return { enough: true }

  const freeMB = Math.round(free / 1024 / 1024)
  const neededMB = Math.round(needed / 1024 / 1024)
  return {
    enough: false,
    message: `空き容量が足りない可能性があります（使える見込み ${freeMB}MB / 必要 ${neededMB}MB）。端末の空き容量を増やすか、小さいモデルを選んでください。`,
  }
}
