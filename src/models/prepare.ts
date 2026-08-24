/**
 * 「このモデルを使える状態か」の判定と、そこへ持っていくための一覧作り。
 *
 * 使える状態＝次の 2 つが揃っていること。
 *   - モデル本体（設定・トークナイザ・重み）
 *   - 推論エンジン（ONNX Runtime の WASM）
 *
 * 推論エンジンはモデル間で共通なので、2 つめ以降のモデルでは
 * 落とし直しにならない。
 */

import { formatBytes } from '../core/format'
import { createLogger } from '../core/logger'
import {
  bytesFor,
  fileUrl,
  filesFor,
  requiredBytesFor,
  type ModelSpec,
  type Precision,
} from './catalog'
import type { DownloadTarget } from './download'
import { ortAssets } from './runtime'
import { clearSegments, deleteFile, statFile, statFileMatching } from './store'

const log = createLogger('models')

/** モデル本体の取得対象。 */
function modelTargets(spec: ModelSpec, precision: Precision): DownloadTarget[] {
  return filesFor(spec, precision).map((file) => ({
    url: fileUrl(spec, file.path),
    bytes: file.bytes,
    label: fileLabel(file.path),
    ...(file.optional ? { optional: true } : {}),
  }))
}

/** 画面に出すファイル名。パスそのままでは何のことか分からない。 */
function fileLabel(path: string): string {
  if (path.includes('encoder')) return '音声を解析する部分'
  if (path.includes('decoder')) return '文字に起こす部分'
  if (path.startsWith('tokenizer')) return '文字の辞書'
  return '設定ファイル'
}

/**
 * 準備に必要な取得対象。推論エンジンを先に置く。
 *
 * エンジンを先にするのは、失敗するならモデル本体の数百MBを落とす前に
 * 分かったほうがよいため。
 */
export async function buildTargets(
  spec: ModelSpec,
  precision: Precision,
): Promise<DownloadTarget[]> {
  const engine = await ortAssets()
  return [...engine, ...modelTargets(spec, precision)]
}

export interface EngineState {
  ready: boolean
  /** 必要なバイト数。サイズ表が読めなければ 0。 */
  bytes: number
  presentBytes: number
}

/**
 * 推論エンジンの状態。
 *
 * モデルとは別に見せる。1 つめのモデルだけ 20MB 余分にかかる理由が
 * 分からないと「表示より多く落ちている」と受け取られる。
 */
export async function checkEngine(): Promise<EngineState> {
  const assets = await ortAssets()
  let bytes = 0
  let presentBytes = 0
  let ready = true
  for (const asset of assets) {
    bytes += asset.bytes ?? 0
    // サイズまで見る。存在だけだと ORT を上げたあとも旧版を「準備済み」と言う
    const stored = await statFileMatching(asset.url, asset.bytes)
    if (stored) presentBytes += stored.bytes
    else ready = false
  }
  return { ready, bytes, presentBytes }
}

export interface Readiness {
  /** モデル本体と推論エンジンの必須ファイルがすべて揃っているか。 */
  ready: boolean
  /** 推論エンジンが揃っているか。 */
  engineReady: boolean
  /** 揃っているバイト数。 */
  presentBytes: number
  /** 必要なバイト数（任意ファイルを含む上限）。 */
  totalBytes: number
  /** まだ足りない必須ファイルの説明。 */
  missing: string[]
  /** 中断して途中まで進んでいるか。 */
  partiallyDownloaded: boolean
}

/**
 * 揃っているかを調べる。
 *
 * ファイルの本体は読まない（ヘッダのサイズだけ見る）。
 * 数百MBを読み出すと、画面を開くたびに固まる。
 */
export async function checkReadiness(spec: ModelSpec, precision: Precision): Promise<Readiness> {
  const targets = await buildTargets(spec, precision)

  let presentBytes = 0
  let engineReady = true
  const missing: string[] = []
  const engineUrls = new Set((await ortAssets()).map((a) => a.url))

  for (const target of targets) {
    /*
     * サイズまで見るのは**推論エンジンだけ**にする。
     *
     * モデル本体まで広げると、catalog.ts のバイト数を誰かが直しただけで、
     * 既に入っている数百MBが一斉に「未取得」へ落ちて落とし直しになる。
     * エンジンは 23MB 程度で、しかも URL が版で変わらないので保護が要る。
     */
    const isEngine = engineUrls.has(target.url)
    const stored = isEngine
      ? await statFileMatching(target.url, target.bytes)
      : await statFile(target.url)
    if (stored) {
      presentBytes += stored.bytes
      continue
    }
    if (target.optional) continue
    missing.push(target.label)
    if (isEngine) engineReady = false
  }

  const totalBytes = targets.reduce((sum, t) => sum + (t.bytes ?? 0), 0)

  return {
    ready: missing.length === 0,
    engineReady,
    presentBytes,
    totalBytes,
    missing,
    partiallyDownloaded: presentBytes > 0 && missing.length > 0,
  }
}

/** 画面に出す「必要な容量」。任意ファイルを含む上限で示す。 */
export function sizeLabel(spec: ModelSpec, precision: Precision): string {
  return formatBytes(bytesFor(spec, precision))
}

/** 「最低これだけ」のバイト数。空き容量の判定に使う。 */
export function requiredBytes(spec: ModelSpec, precision: Precision): number {
  return requiredBytesFor(spec, precision)
}

/**
 * モデルを削除する。
 *
 * 精度を問わず、そのモデルのファイルをすべて消す。
 * 推論エンジンは他のモデルでも使うので残す。
 */
export async function removeModel(spec: ModelSpec): Promise<void> {
  const paths = new Set<string>([
    ...spec.shared.map((f) => f.path),
    ...spec.weights.q8.map((f) => f.path),
    ...spec.weights.fp16.map((f) => f.path),
  ])
  for (const path of paths) {
    const url = fileUrl(spec, path)
    await deleteFile(url)
    await clearSegments(url)
  }
  log.info('モデルを削除しました', { id: spec.id, files: paths.size })
}
