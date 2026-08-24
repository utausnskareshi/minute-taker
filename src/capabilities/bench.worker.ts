/**
 * CPU 演算性能の計測。
 *
 * 行列積は音声認識モデルの推論時間の大半を占める処理なので、
 * 単精度の行列積スループットを性能の代理指標にする。
 *
 * Worker で動かすのは、計測中に UI が固まらないようにするため。
 *
 * 注意: これは JavaScript での実測値であり、実際の推論は
 * WASM SIMD や WebGPU を使うのでこれより数倍速くなる。
 * 換算は capabilities/benchmark.ts 側で行う。
 */

export interface CpuBenchRequest {
  /** 行列の一辺。 */
  size: number
  /** この時間を超えるまで繰り返す (ms)。 */
  targetMs: number
}

export interface CpuBenchResponse {
  ok: true
  /** 単精度の実効スループット (GFLOP/s)。 */
  gflops: number
  iterations: number
  elapsedMs: number
  /** 最適化で消されていないことを確認するためのダミー値。 */
  checksum: number
}

export interface CpuBenchError {
  ok: false
  error: string
}

/**
 * 単精度の行列積 C += A × B。
 * k を中間ループに置く順序にして、内側ループが連続アドレスを
 * 走るようにしている（キャッシュに優しく、JIT も素直に最適化できる）。
 */
function matmulAdd(a: Float32Array, b: Float32Array, c: Float32Array, n: number): void {
  for (let i = 0; i < n; i++) {
    const aRow = i * n
    for (let k = 0; k < n; k++) {
      const aik = a[aRow + k]!
      const bRow = k * n
      for (let j = 0; j < n; j++) {
        c[aRow + j] = c[aRow + j]! + aik * b[bRow + j]!
      }
    }
  }
}

function runCpuBench(size: number, targetMs: number): CpuBenchResponse {
  const n = size
  const a = new Float32Array(n * n)
  const b = new Float32Array(n * n)
  const c = new Float32Array(n * n)

  // 0 が多いと分岐予測やゼロスキップで実態を測れないので適当な値で埋める
  for (let i = 0; i < a.length; i++) {
    a[i] = ((i * 1103515245 + 12345) % 1000) / 1000 - 0.5
    b[i] = ((i * 1664525 + 1013904223) % 1000) / 1000 - 0.5
  }

  // JIT を暖める
  matmulAdd(a, b, c, n)
  c.fill(0)

  const flopsPerIteration = 2 * n * n * n
  const start = performance.now()
  let iterations = 0
  let elapsed = 0

  // 最低 3 回は回して、targetMs を超えたら終える
  while (elapsed < targetMs || iterations < 3) {
    matmulAdd(a, b, c, n)
    iterations++
    elapsed = performance.now() - start
    if (iterations > 10_000) break
  }

  // 結果を使うことで計算が最適化で消えないようにする
  let checksum = 0
  for (let i = 0; i < c.length; i += 997) checksum += c[i]!

  return {
    ok: true,
    gflops: (flopsPerIteration * iterations) / (elapsed / 1000) / 1e9,
    iterations,
    elapsedMs: elapsed,
    checksum,
  }
}

self.onmessage = (ev: MessageEvent<CpuBenchRequest>) => {
  try {
    const { size, targetMs } = ev.data
    const result = runCpuBench(size, targetMs)
    ;(self as unknown as Worker).postMessage(result)
  } catch (err) {
    const message: CpuBenchError = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
    ;(self as unknown as Worker).postMessage(message)
  }
}
