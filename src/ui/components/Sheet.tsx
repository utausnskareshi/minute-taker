/** 画面下からせり上がるモーダル。選択肢の提示や確認に使う。 */

import { useEffect, useRef, type ReactNode } from 'react'

export interface SheetProps {
  open: boolean
  title?: string
  onClose: () => void
  children: ReactNode
}

export function Sheet({ open, title, onClose, children }: SheetProps) {
  const panelRef = useRef<HTMLDivElement>(null)

  /*
   * onClose は呼び出し側でインライン関数として渡されるため、レンダリングごとに
   * 別の関数になる。これを依存配列に入れると effect が毎レンダリング張り直され、
   * そのたびに panelRef.focus() が走ってフォーカスをパネルへ奪い返してしまう
   * （録音中は 0.5 秒ごとに再レンダリングされるため実害が出る）。
   * ref に逃がして、effect は open の変化だけで動かす。
   */
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open) return

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown)

    // 背後のスクロールを止める
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'

    // 開いたらパネルへフォーカスを移す（読み上げと Esc の受け取りのため）
    panelRef.current?.focus()

    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.body.style.overflow = previousOverflow
    }
  }, [open])

  if (!open) return null

  return (
    <div
      className="sheet-backdrop"
      onClick={(ev) => {
        // 背景のタップだけで閉じる（パネル内のタップは無視）
        if (ev.target === ev.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        className="sheet"
        role="dialog"
        aria-modal="true"
        {...(title ? { 'aria-label': title } : {})}
        tabIndex={-1}
      >
        <div className="sheet__handle" />
        {title ? <h2 className="sheet__title">{title}</h2> : null}
        {children}
      </div>
    </div>
  )
}

/** はい／いいえの確認シート。 */
export function ConfirmSheet({
  open,
  title,
  message,
  confirmLabel = '実行',
  cancelLabel = 'キャンセル',
  danger,
  busy,
  onConfirm,
  onCancel,
}: {
  open: boolean
  title: string
  message: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  busy?: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <Sheet open={open} title={title} onClose={onCancel}>
      <div className="stack">
        <div className="text-sm text-muted">{message}</div>
        <button
          type="button"
          className={`btn btn--block ${danger ? 'btn--danger' : 'btn--primary'}`}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? <span className="spinner" /> : null}
          {confirmLabel}
        </button>
        <button type="button" className="btn btn--ghost btn--block" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </button>
      </div>
    </Sheet>
  )
}
