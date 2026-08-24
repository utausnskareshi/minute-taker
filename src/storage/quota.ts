/**
 * ストレージ容量の見積りと永続化要求。
 *
 * 長時間の会議録音では容量が現実的な制約になるため、
 * 「あと何時間録音できるか」をユーザーに見せられるようにする。
 */

import { createLogger } from '../core/logger'

const log = createLogger('quota')

export interface StorageInfo {
  /** navigator.storage.estimate() が使えるか。 */
  supported: boolean
  /** 使用中バイト数。 */
  usage: number | null
  /** 割り当て上限バイト数。 */
  quota: number | null
  /** 残りバイト数。 */
  available: number | null
  /** 0..1 */
  usageRatio: number | null
  /** ストレージが永続化されているか（ブラウザが自動削除しない状態）。 */
  persisted: boolean
}

export async function getStorageInfo(): Promise<StorageInfo> {
  const storage = navigator.storage as StorageManager | undefined

  if (!storage || typeof storage.estimate !== 'function') {
    return {
      supported: false,
      usage: null,
      quota: null,
      available: null,
      usageRatio: null,
      persisted: false,
    }
  }

  let usage: number | null = null
  let quota: number | null = null
  try {
    const est = await storage.estimate()
    usage = est.usage ?? null
    quota = est.quota ?? null
  } catch (err) {
    log.warn('容量の取得に失敗しました', err)
  }

  let persisted = false
  try {
    persisted = typeof storage.persisted === 'function' ? await storage.persisted() : false
  } catch {
    /* noop */
  }

  const available = usage !== null && quota !== null ? Math.max(0, quota - usage) : null

  return {
    supported: true,
    usage,
    quota,
    available,
    usageRatio: usage !== null && quota ? usage / quota : null,
    persisted,
  }
}

/**
 * ストレージの永続化を要求する。
 *
 * 許可されると、ブラウザは容量が足りなくなっても
 * このサイトのデータを自動削除しなくなる。
 * ホーム画面に追加された PWA では概ね許可される。
 */
export async function requestPersistence(): Promise<boolean> {
  const storage = navigator.storage as StorageManager | undefined
  if (!storage || typeof storage.persist !== 'function') return false

  try {
    if (typeof storage.persisted === 'function' && (await storage.persisted())) return true
    const granted = await storage.persist()
    log.info(granted ? 'ストレージの永続化が許可されました' : 'ストレージの永続化は許可されませんでした')
    return granted
  } catch (err) {
    log.warn('永続化の要求に失敗しました', err)
    return false
  }
}

/**
 * 残り容量で録音できる時間 (ms) を見積もる。
 *
 * bitsPerSecond は Opus/AAC の目標ビットレート。
 * コンテナのオーバーヘッドを 6% 程度、
 * さらに他のデータ用に 15% の余白を見て安全側に丸める。
 */
export function estimateRecordableMs(availableBytes: number, bitsPerSecond: number): number {
  if (availableBytes <= 0 || bitsPerSecond <= 0) return 0
  const bytesPerSecond = (bitsPerSecond / 8) * 1.06
  const usable = availableBytes * 0.85
  return Math.floor((usable / bytesPerSecond) * 1000)
}

/** 1 時間あたりの概算サイズ（設定画面の説明用）。 */
export function bytesPerHour(bitsPerSecond: number): number {
  return Math.round((bitsPerSecond / 8) * 1.06 * 3600)
}
