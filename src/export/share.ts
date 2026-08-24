/**
 * ファイルの転送とダウンロード。
 *
 * 「スマホから別に転送する」手段として Web Share API（ファイル共有）を主に使う。
 * これが使えると AirDrop / LINE / メール / Slack / ファイルアプリなどへ
 * ワンタップで渡せる。使えない環境では通常のダウンロードにフォールバックする。
 *
 * 重要な制約:
 *   navigator.share() はユーザー操作の直後（transient activation 中）にしか
 *   呼べない。特に iOS Safari は厳しい。そのため時間のかかる変換処理
 *   （WAV 変換など）は **先に済ませてから** この関数を呼ぶこと。
 *   準備 → 共有ボタン表示 → 共有、の 2 段階にするのが安全。
 */

import { createLogger } from '../core/logger'

const log = createLogger('export/share')

export interface ShareableFile {
  blob: Blob
  fileName: string
}

export type ShareOutcome =
  /** 共有シートで送信された（または閉じられた。区別はできない） */
  | 'shared'
  /** 共有に対応していないためダウンロードした */
  | 'downloaded'
  /** ユーザーが共有シートを閉じた */
  | 'cancelled'
  /** 失敗した */
  | 'failed'

export interface ShareResult {
  outcome: ShareOutcome
  error?: string
}

/** ファイル共有に対応しているか。 */
export function canShareFiles(): boolean {
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
    return false
  }
  try {
    const probe = new File([new Uint8Array([0])], 'probe.txt', { type: 'text/plain' })
    return navigator.canShare({ files: [probe] })
  } catch {
    return false
  }
}

function toFiles(files: ShareableFile[]): File[] {
  return files.map(
    (f) =>
      new File([f.blob], f.fileName, {
        type: f.blob.type || 'application/octet-stream',
        lastModified: Date.now(),
      }),
  )
}

/**
 * 共有シートを開く。対応していなければダウンロードにフォールバックする。
 * 呼び出しはユーザー操作のハンドラ内から、変換処理を挟まずに行うこと。
 */
export async function shareFiles(
  files: ShareableFile[],
  opts: { title: string; text?: string } = { title: 'Minute Taker' },
): Promise<ShareResult> {
  if (files.length === 0) return { outcome: 'failed', error: '共有するファイルがありません' }

  if (!canShareFiles()) {
    log.info('ファイル共有に未対応のためダウンロードします', { count: files.length })
    await downloadFiles(files)
    return { outcome: 'downloaded' }
  }

  const payload: ShareData = {
    files: toFiles(files),
    title: opts.title,
    ...(opts.text ? { text: opts.text } : {}),
  }

  // 念のため、この組み合わせで共有できるか最終確認する
  if (!navigator.canShare(payload)) {
    log.warn('この内容は共有できないためダウンロードします')
    await downloadFiles(files)
    return { outcome: 'downloaded' }
  }

  try {
    await navigator.share(payload)
    log.info('共有しました', { count: files.length, names: files.map((f) => f.fileName) })
    return { outcome: 'shared' }
  } catch (err) {
    const name = err instanceof Error ? err.name : ''
    if (name === 'AbortError') {
      log.info('共有はキャンセルされました')
      return { outcome: 'cancelled' }
    }
    // NotAllowedError はユーザー操作から離れて呼んだときに出る
    const message = err instanceof Error ? err.message : String(err)
    log.warn('共有に失敗したためダウンロードします', { name, message })
    await downloadFiles(files)
    return { outcome: 'downloaded', error: message }
  }
}

/**
 * 複数ファイルをダウンロードする。
 *
 * ブラウザは短時間に連続する自動ダウンロードをブロックすることがあるため、
 * 少し間隔を空ける。間隔を空けないとパート分割された音声の 2 個目以降が
 * 黙って落ちる。
 */
export async function downloadFiles(files: ShareableFile[]): Promise<void> {
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!
    downloadBlob(file.blob, file.fileName)
    if (i < files.length - 1) await new Promise((r) => setTimeout(r, 400))
  }
}

/** ファイルをダウンロードする。 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = fileName
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    log.info('ダウンロードを開始しました', { fileName, bytes: blob.size })
  } finally {
    // 即座に revoke するとダウンロードが始まらない端末があるため少し待つ
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
}

/** テキストをクリップボードにコピーする。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch (err) {
    log.warn('クリップボード API が使えませんでした', err)
  }

  // 権限やコンテキストの問題で失敗した場合の古典的な代替手段
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '-1000px'
    document.body.appendChild(textarea)
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    textarea.remove()
    return ok
  } catch {
    return false
  }
}
