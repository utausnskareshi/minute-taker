/**
 * 推論エンジン（ONNX Runtime Web の WASM）の在り処と、使うバックエンドの決定。
 *
 * ここが担う一番大事な役目は **外部 CDN を使わせないこと**。
 *
 * transformers.js は既定で ORT の WASM を jsdelivr から取得する
 * （dist を読んで確認: `https://cdn.jsdelivr.net/npm/onnxruntime-web@.../dist/`）。
 * 放置すると「完全オフライン」が破れるだけでなく、機内モードでは
 * 文字起こしがそもそも始まらない。そのため必ず自オリジンへ向ける。
 *
 * WASM 本体は vite.config.ts のプラグインが node_modules から dist/ort/ へ複写する。
 * リポジトリには含めない（数十MBのバイナリを git に入れないため）。
 * 併せて出力される ort/manifest.json に正確なサイズが載る。
 */

import type { Capabilities } from '../capabilities/detect'
import { createLogger } from '../core/logger'
import type { Precision } from './catalog'

const log = createLogger('models')

export type Backend = 'webgpu' | 'wasm'

/** ORT の資産の置き場。vite.config.ts の ORT_DIR と揃える。 */
const ORT_DIR = 'ort'

/**
 * Safari かどうか。transformers.js の isSafari() と同じ判定を写している。
 *
 * 写している理由: WASM の種類（asyncify 版か素の版か）の選び分けを
 * ライブラリの既定と一致させたいため。ライブラリが想定していない
 * 組み合わせを自分で作ると、動かないときに切り分けができなくなる。
 *
 * **メインスレッドでしか正しく判定できない。**
 * `navigator.vendor` は Worker には存在せず（実測）、Worker の中で呼ぶと
 * Apple 製と判定されない。そのため
 *   - メインスレッド: 素の版を落とす
 *   - Worker: asyncify 版を要求する
 * という食い違いが起き、落としたはずのモデルが「準備できていません」に
 * なる（iPhone の実機で実際に起きた）。
 * Worker へは決めた結果を渡すこと。ここを呼び直させない。
 */
export function isSafariLike(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent
  const vendor = 'vendor' in navigator ? (navigator.vendor ?? '') : ''
  const appleVendor = vendor.includes('Apple')
  const notOther =
    !/CriOS|FxiOS|EdgiOS|OPiOS|mercury|brave/i.test(ua) &&
    !ua.includes('Chrome') &&
    !ua.includes('Android')
  return appleVendor && notOther
}

/**
 * 使う WASM の組。
 *
 * asyncify 版は WebGPU（JSEP）に対応する代わりに倍近く大きい。
 * Safari には素の版を渡す（transformers.js の既定と同じ）。
 * つまり iOS は WASM 実行になる。
 *
 * 拡張子を .mjs から .js に変えて複写している。GitHub Pages が .mjs に
 * JavaScript の MIME を付けるとは限らず、付かないと動的 import が拒否される。
 */
export function ortFileNames(): { wasm: string; factory: string } {
  return isSafariLike()
    ? { wasm: 'ort-wasm-simd-threaded.wasm', factory: 'ort-wasm-simd-threaded.js' }
    : {
        wasm: 'ort-wasm-simd-threaded.asyncify.wasm',
        factory: 'ort-wasm-simd-threaded.asyncify.js',
      }
}

/**
 * 資産の絶対 URL。
 *
 * **絶対 URL でなければならない。** transformers.js は受け取った値を
 * location.href を基準に解決する。ダウンロードするのはメインスレッド、
 * 読み出すのは Worker なので、相対 URL では基準が違って
 * キャッシュのキーが一致しなくなる。
 */
export function ortAssetUrl(fileName: string): string {
  return new URL(`${import.meta.env.BASE_URL}${ORT_DIR}/${fileName}`, location.origin).href
}

export interface OrtManifest {
  /** onnxruntime-web のバージョン。取り違えの調査用。 */
  version: string
  /** ファイル名 → バイト数。 */
  files: Record<string, number>
}

let manifestPromise: Promise<OrtManifest | undefined> | undefined

/**
 * ビルド時に書き出したサイズ表を読む。
 *
 * サイズを定数で持たない理由: onnxruntime-web の版を上げると変わるため。
 * 定数だと黙ってずれ、サイズ検証（破損検知）が誤発火する。
 */
export function loadOrtManifest(): Promise<OrtManifest | undefined> {
  manifestPromise ??= (async () => {
    try {
      const response = await fetch(ortAssetUrl('manifest.json'), { cache: 'no-store' })
      if (!response.ok) throw new Error(String(response.status))
      const parsed = (await response.json()) as OrtManifest
      if (!parsed || typeof parsed.files !== 'object') throw new Error('形式が不正です')
      return parsed
    } catch (err) {
      /*
       * 読めなくても致命的ではない。サイズ検証を省いてダウンロードは続けられる。
       *
       * ただし **失敗を記憶しない**。`??=` は undefined を返した Promise ごと
       * 覚えてしまうので、一度でも読めなかったセッションでは以降ずっと
       * サイズ検証が外れたままになる（取り込みのシートが「サイズが一致しない
       * ものは受け付けません」と断言しているのに、推論エンジンだけ素通しになる）。
       * 機内モードで一時的に読めなかっただけ、という場合が普通にある。
       */
      log.warn('推論エンジンのサイズ表を読めませんでした', String(err))
      manifestPromise = undefined
      return undefined
    }
  })()
  return manifestPromise
}

export interface OrtAsset {
  url: string
  /** 分かっていれば期待サイズ。分からなければ undefined（検証を省く）。 */
  bytes?: number
  label: string
}

/** この端末で必要な ORT の資産一覧。 */
export async function ortAssets(): Promise<OrtAsset[]> {
  const names = ortFileNames()
  const manifest = await loadOrtManifest()
  const size = (name: string): number | undefined => manifest?.files[name]
  return [
    { url: ortAssetUrl(names.wasm), bytes: size(names.wasm), label: '推論エンジン本体' },
    { url: ortAssetUrl(names.factory), bytes: size(names.factory), label: '推論エンジンの読み込み処理' },
  ]
}

// ---------------------------------------------------------------------------
// バックエンドの決定
// ---------------------------------------------------------------------------

export interface BackendChoice {
  backend: Backend
  precision: Precision
  /** なぜこの組み合わせになったか。画面にそのまま出す。 */
  reason: string
  /** WebGPU があるのに使わない場合の理由。無ければ undefined。 */
  webgpuSkipped?: string
}

/**
 * 端末診断の結果から、実際に使うバックエンドと重みの精度を決める。
 *
 * fp16 に対応しない WebGPU では WASM を選ぶ。int8 の重みを WebGPU で
 * 動かすと未対応の演算が CPU へ落ちて、かえって遅くなることがあるため。
 * 「速いはずの経路を選んだのに遅い」より「予想どおり遅い」ほうが扱いやすい。
 */
export function resolveBackend(caps: Capabilities): BackendChoice {
  const gpu = caps.compute.webgpu

  if (isSafariLike()) {
    return {
      backend: 'wasm',
      precision: 'q8',
      reason: 'この端末では WASM（CPU）で実行します。',
      ...(gpu.supported
        ? { webgpuSkipped: 'Safari では WebGPU 対応版の推論エンジンを使えないため WASM を使います。' }
        : {}),
    }
  }

  if (gpu.supported && gpu.shaderF16) {
    return {
      backend: 'webgpu',
      precision: 'fp16',
      reason: 'WebGPU（GPU）で実行します。もっとも速い経路です。',
    }
  }

  if (gpu.supported) {
    return {
      backend: 'wasm',
      precision: 'q8',
      reason: 'WASM（CPU）で実行します。',
      webgpuSkipped: 'GPU が fp16 に対応していないため、WASM のほうが安定して速くなります。',
    }
  }

  return {
    backend: 'wasm',
    precision: 'q8',
    reason: caps.compute.wasm.simd
      ? 'WASM（CPU・SIMD あり）で実行します。'
      : 'WASM（CPU・SIMD なし）で実行します。かなり遅くなります。',
  }
}

/**
 * WASM のスレッド数。
 *
 * SharedArrayBuffer が使えない（クロスオリジン分離が無効）なら 1 に落とす。
 * 落とさないと ORT が内部で例外を投げる端末がある。
 */
export function wasmThreads(caps: Capabilities): number {
  if (!caps.compute.wasm.threads) return 1
  const cores = caps.device.hardwareConcurrency ?? 4
  // 全コアを使うと UI ごと固まるので上限を設ける
  return Math.max(1, Math.min(4, cores - 1))
}
