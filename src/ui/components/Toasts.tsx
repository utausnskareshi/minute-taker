/** 画面下部の通知表示。 */

import { dismissToast, toastStore } from '../../state/toast'
import { useStore } from '../../state/store'
import { Icon } from './Icon'

export function Toasts() {
  const { items } = useStore(toastStore)
  if (items.length === 0) return null

  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((toast) => (
        <div key={toast.id} className={`toast toast--${toast.kind}`}>
          <span className="toast__message">{toast.message}</span>

          {/*
            当たり判定は tap44 で 44px まで広げる。見た目は変えない。
            トーストは常時出ているものではないので、画面ごとの寸法確認では
            見落とされていた（実測で 46x30 と 30x30 だった）。
            通知は「読んで閉じる」ためのものなので、閉じられないと居座り続ける。
          */}
          <button
            type="button"
            className="icon-btn tap44"
            style={{ width: 30, height: 30 }}
            aria-label="閉じる"
            onClick={() => dismissToast(toast.id)}
          >
            <Icon name="close" style={{ width: 16, height: 16 }} />
          </button>
        </div>
      ))}
    </div>
  )
}
