/**
 * 画面ロックの抑止。
 *
 * 画面がロックされると iOS では録音が止まることがあるため、
 * 録音中は Screen Wake Lock API で画面を点けたままにする。
 *
 * 注意: Wake Lock はページが非表示になると自動解放される。
 * 復帰時に取り直す必要があるので visibilitychange を監視している。
 *
 * 未対応環境（iOS 16.3 以前など）では取得できない。
 * その場合は UI 側で端末設定による対処を案内する。
 */

import { createLogger } from '../core/logger'

const log = createLogger('wakelock')

export function isWakeLockSupported(): boolean {
  return typeof navigator !== 'undefined' && 'wakeLock' in navigator
}

export class WakeLockGuard {
  private sentinel: WakeLockSentinel | null = null
  private wanted = false
  private visibilityHandler?: () => void
  private onChange?: (active: boolean) => void
  /** 取得処理が進行中なら、その Promise。多重取得を防ぐ。 */
  private pending: Promise<boolean> | null = null

  get active(): boolean {
    return this.sentinel !== null && !this.sentinel.released
  }

  setChangeListener(fn: (active: boolean) => void): void {
    this.onChange = fn
  }

  /** 取得を試みる。未対応・拒否でも例外を投げず false を返す。 */
  async request(): Promise<boolean> {
    this.wanted = true

    if (!isWakeLockSupported()) {
      log.warn('この端末は Screen Wake Lock に未対応です')
      return false
    }
    if (this.active) return true

    // 多重呼び出し（復帰イベントと明示的な要求が重なる等）でセンチネルを
    // 二重に取ると、片方が解放されないまま残って画面が点いたままになる。
    if (this.pending) return this.pending
    this.pending = this.acquire().finally(() => {
      this.pending = null
    })
    return this.pending
  }

  private async acquire(): Promise<boolean> {
    // 非表示中は取得できない仕様なので、表示に戻ってから取る
    if (document.visibilityState !== 'visible') {
      this.watchVisibility()
      return false
    }

    try {
      const wakeLock = navigator.wakeLock as WakeLock
      const sentinel = await wakeLock.request('screen')

      // 取得を待っている間に release() が呼ばれていたら、取れたものを即座に返す。
      // そうしないと解放されないセンチネルが残り、画面が点いたままになる。
      if (!this.wanted) {
        void sentinel.release().catch(() => undefined)
        log.info('取得中に解放が要求されたため、取得した Wake Lock を返しました')
        return false
      }

      this.sentinel = sentinel
      this.sentinel.addEventListener('release', () => {
        log.info('Wake Lock が解放されました')
        this.sentinel = null
        this.onChange?.(false)
        // 意図せず解放された場合は復帰時に取り直す
        if (this.wanted) this.watchVisibility()
      })
      this.watchVisibility()
      log.info('Wake Lock を取得しました')
      this.onChange?.(true)
      return true
    } catch (err) {
      // ユーザーが省電力モードにしている場合などに失敗する
      log.warn('Wake Lock を取得できませんでした', err)
      this.sentinel = null
      this.watchVisibility()
      return false
    }
  }

  private watchVisibility(): void {
    if (this.visibilityHandler) return
    this.visibilityHandler = () => {
      if (!this.wanted) return
      if (document.visibilityState === 'visible' && !this.active) {
        void this.request()
      }
    }
    document.addEventListener('visibilitychange', this.visibilityHandler)
  }

  /** 解放する。録音終了時に必ず呼ぶ（呼ばないと画面が点いたままになる）。 */
  async release(): Promise<void> {
    this.wanted = false

    if (this.visibilityHandler) {
      document.removeEventListener('visibilitychange', this.visibilityHandler)
      this.visibilityHandler = undefined
    }

    const sentinel = this.sentinel
    this.sentinel = null
    if (sentinel && !sentinel.released) {
      try {
        await sentinel.release()
        log.info('Wake Lock を解放しました')
      } catch (err) {
        log.warn('Wake Lock の解放に失敗しました', err)
      }
    }
    this.onChange?.(false)
  }
}
