/** 画面下部に出す短い通知。 */

import { shortId } from '../core/ids'
import { createStore } from './store'

export type ToastKind = 'info' | 'success' | 'warn' | 'error'

export interface Toast {
  id: string
  kind: ToastKind
  message: string
  /** 表示時間 (ms)。0 なら手動で閉じるまで残る。 */
  durationMs: number
}

/*
 * ここに「任意の操作ボタン」（action）があった。**消した。**
 * 呼び出し 77 件のうち渡しているものが 1 件も無く、画面側の分岐も CSS も
 * どこからも描かれない枝だった。11a078b で当たり判定を 44px へ広げたのも
 * この死んだ枝で、実測の記録まで「出せない要素」に対して取ってしまっていた。
 * 必要になったら型・画面・CSS の 3 か所を同時に足すこと。
 */

export const toastStore = createStore<{ items: Toast[] }>({ items: [] })

const DEFAULT_DURATION: Record<ToastKind, number> = {
  info: 3200,
  success: 3200,
  warn: 5000,
  // エラーは読み切れるよう長めに出す
  error: 7000,
}

export function showToast(
  message: string,
  kind: ToastKind = 'info',
  options: { durationMs?: number } = {},
): string {
  const toast: Toast = {
    id: shortId('toast'),
    kind,
    message,
    durationMs: options.durationMs ?? DEFAULT_DURATION[kind],
  }

  toastStore.set((prev) => ({ items: [...prev.items, toast] }))

  if (toast.durationMs > 0) {
    setTimeout(() => dismissToast(toast.id), toast.durationMs)
  }
  return toast.id
}

export function dismissToast(id: string): void {
  toastStore.set((prev) => {
    const items = prev.items.filter((t) => t.id !== id)
    return items.length === prev.items.length ? prev : { items }
  })
}

/** 例外を受けてエラートーストを出す小さなヘルパー。 */
export function showError(err: unknown, fallback = '処理に失敗しました'): void {
  const message = err instanceof Error ? err.message : String(err)
  showToast(message || fallback, 'error')
}
