/**
 * Service Worker の登録と更新管理。
 *
 * registerType は 'prompt' なので、新しい版が用意できたら
 * 自動で切り替えず、ユーザーに確認してから適用する。
 * 録音中に勝手にリロードされると録音が飛ぶため、この方針は重要。
 */

import { SHARE_CACHE, SHARED_AUDIO_PATH } from '../core/swShared'
import { createLogger } from '../core/logger'
import { createStore } from '../state/store'

const log = createLogger('pwa')

export interface ServiceWorkerStatus {
  supported: boolean
  registered: boolean
  /** 新しい版が待機中。 */
  updateReady: boolean
  /** 起動中の SW のビルド識別子。 */
  version: string | null
  /** クロスオリジン分離（COOP/COEP 注入）が有効か。 */
  coiEnabled: boolean
  /** 実際にクロスオリジン分離された状態か（SharedArrayBuffer が使えるか）。 */
  crossOriginIsolated: boolean
}

export const swStore = createStore<ServiceWorkerStatus>({
  supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
  registered: false,
  updateReady: false,
  version: null,
  coiEnabled: false,
  crossOriginIsolated: typeof globalThis !== 'undefined' && globalThis.crossOriginIsolated === true,
})

let registration: ServiceWorkerRegistration | undefined
let reloading = false
/**
 * ユーザーが明示的に更新を選んだかどうか。
 *
 * Service Worker が制御を取ると controllerchange が発火するが、
 * 初回登録でも発火するため、無条件にリロードすると初回アクセスで
 * 画面が一度リロードされてしまう。さらに録音中に勝手にリロードされると
 * 録音が飛ぶ。そのため「更新」を押したときだけリロードする。
 */
let updateRequested = false

function swUrl(): string {
  return `${import.meta.env.BASE_URL}sw.js`
}

function watchWaiting(reg: ServiceWorkerRegistration): void {
  const markReady = (why: string) => {
    if (!navigator.serviceWorker.controller) return
    swStore.patch({ updateReady: true })
    log.info(`新しいバージョンが利用できます（${why}）`)
  }

  const watchInstalling = (installing: ServiceWorker) => {
    installing.addEventListener('statechange', () => {
      if (installing.state === 'installed') markReady('インストール完了')
    })
  }

  if (reg.waiting) markReady('待機中')

  /*
   * 登録が解決した時点で既にインストール中の Service Worker がいることがある
   * （別タブが先に更新を検出した場合など）。この場合 updatefound は
   * すでに発火し終わっているため、そこだけ見ていると
   * そのセッションでは更新案内が出ないままになる。
   */
  if (reg.installing) watchInstalling(reg.installing)

  reg.addEventListener('updatefound', () => {
    if (reg.installing) watchInstalling(reg.installing)
  })
}

export async function registerServiceWorker(): Promise<void> {
  if (!('serviceWorker' in navigator)) {
    log.warn('この環境では Service Worker が使えません。オフライン動作はできません。')
    return
  }
  // 開発サーバーでは SW を登録しない（HMR と干渉するため）
  if (!import.meta.env.PROD) {
    log.info('開発モードのため Service Worker を登録しません')
    return
  }

  navigator.serviceWorker.addEventListener('message', (event) => {
    const data = event.data as {
      type?: string
      version?: string
      enabled?: boolean
      coi?: boolean
      ok?: boolean
    }
    if (data?.type === 'VERSION') {
      swStore.patch({ version: data.version ?? null, coiEnabled: data.coi === true })
    } else if (data?.type === 'COI_UPDATED') {
      swStore.patch({ coiEnabled: data.enabled === true })
    }
  })

  // ユーザーが更新を選んだ場合のみ、制御が移った時点で 1 度だけリロードする
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!updateRequested) {
      log.debug('Service Worker が制御を取りました（初回登録のためリロードしません）')
      return
    }
    if (reloading) return
    reloading = true
    log.info('更新が適用されました。再読み込みします。')
    location.reload()
  })

  try {
    registration = await navigator.serviceWorker.register(swUrl(), {
      scope: import.meta.env.BASE_URL,
      updateViaCache: 'none',
    })
    swStore.patch({ registered: true })
    log.info('Service Worker を登録しました', { scope: registration.scope })

    watchWaiting(registration)

    // 起動中の SW に版情報を尋ねる
    navigator.serviceWorker.ready
      .then((ready) => ready.active?.postMessage({ type: 'GET_VERSION' }))
      .catch(() => undefined)

    // 前面に戻ったときに更新を確認する
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void checkForUpdate()
    })
  } catch (err) {
    log.error('Service Worker の登録に失敗しました', err)
  }
}

export async function checkForUpdate(): Promise<void> {
  if (!registration) return
  try {
    await registration.update()
  } catch (err) {
    log.debug('更新確認に失敗しました', err)
  }
}

/**
 * 待機中の新しい版を適用する。
 * 適用後は controllerchange でページがリロードされる。
 */
/**
 * 更新を適用してよいかの判定を差し込む口。
 *
 * applyUpdate() はページをリロードするため、録音中に呼ばれると録音が飛ぶ。
 * UI 側でもボタンを無効化しているが、呼び出し経路が増えても安全なように
 * ここでも止められるようにしておく。
 */
let updateBlocker: (() => boolean) | null = null

export function setUpdateBlocker(fn: (() => boolean) | null): void {
  updateBlocker = fn
}

export async function applyUpdate(): Promise<void> {
  if (updateBlocker?.()) {
    log.warn('更新の適用が保留されました（進行中の処理があります）')
    return
  }
  updateRequested = true
  const waiting = registration?.waiting
  if (!waiting) {
    location.reload()
    return
  }
  log.info('更新を適用します')
  waiting.postMessage({ type: 'SKIP_WAITING' })

  // skipWaiting が効かない場合の保険（controllerchange が来なければ手動でリロード）
  setTimeout(() => {
    if (!reloading) {
      reloading = true
      location.reload()
    }
  }, 3000)
}

/**
 * クロスオリジン分離（COOP/COEP の注入）を切り替える。
 * 有効化には Service Worker 経由でヘッダを足す必要があり、
 * 反映にはリロードが必要。
 */
export async function setCrossOriginIsolation(enabled: boolean): Promise<void> {
  const active = registration?.active ?? navigator.serviceWorker.controller
  if (!active) {
    throw new Error('Service Worker が動作していないため設定できません')
  }

  /*
   * **Service Worker の返事を待つ。**
   *
   * 以前は postMessage の直後に無条件で成功として扱い、画面は
   * 「反映するために再読み込みします」を出して 900ms 後にリロードしていた。
   * ところが SW 側の書き込みが失敗すると、リロード後の GET_VERSION は
   * 古い値を返すので、スイッチが理由の説明なく元へ戻る。
   *
   * 返事は MessageChannel で受ける（上の共通ハンドラは表示の同期用で、
   * どの要求への返事かを区別できない）。
   */
  const ok = await new Promise<boolean>((resolve) => {
    const channel = new MessageChannel()
    // 返事が来ない環境（古い SW）でも止まらないようにする
    const timer = setTimeout(() => {
      channel.port1.close()
      resolve(true)
    }, 3000)
    channel.port1.onmessage = (event) => {
      clearTimeout(timer)
      channel.port1.close()
      const data = event.data as { ok?: boolean }
      resolve(data?.ok !== false)
    }
    active.postMessage({ type: 'SET_COI', enabled }, [channel.port2])
  })

  if (!ok) {
    throw new Error('クロスオリジン分離の設定を保存できませんでした（空き容量を確認してください）')
  }
  swStore.patch({ coiEnabled: enabled })
  log.info(`クロスオリジン分離を ${enabled ? '有効' : '無効'} にしました`)
}

export interface SharedAudio {
  blob: Blob
  fileName: string
  title: string
}

/**
 * 他アプリから共有された音声を取り出す（Android の共有ターゲット経由）。
 * 取り出したら削除するので、同じファイルを二重に取り込むことはない。
 */
/**
 * Service Worker 側と同じ絶対 URL を作る。
 *
 * 相対 URL のままでは、ページ（/app/ 配下）と SW（base 直下）で
 * 解決結果が異なりキャッシュが引けない。
 */
function sharedAudioKey(): string {
  return new URL(SHARED_AUDIO_PATH, new URL(import.meta.env.BASE_URL, location.origin)).href
}

/**
 * 他アプリから共有された音声を読む（削除はしない）。
 *
 * 削除を分けているのは、読んだ直後にユーザーが画面を離れると
 * ファイルが失われるため。取り込みが確定するか、明示的に破棄されるまで
 * キャッシュに残しておく。
 */
export async function peekSharedAudio(): Promise<SharedAudio | null> {
  if (typeof caches === 'undefined') return null
  try {
    const cache = await caches.open(SHARE_CACHE)
    const response = await cache.match(sharedAudioKey())
    if (!response) return null

    const blob = await response.blob()
    const decode = (value: string | null): string => {
      if (!value) return ''
      try {
        return decodeURIComponent(value)
      } catch {
        return value
      }
    }

    const fileName = decode(response.headers.get('X-File-Name')) || 'shared-audio'
    log.info('共有された音声を読み込みました', { fileName, bytes: blob.size })
    return { blob, fileName, title: decode(response.headers.get('X-File-Title')) }
  } catch (err) {
    log.warn('共有された音声の読み込みに失敗しました', err)
    return null
  }
}

/** 共有された音声をキャッシュから消す（取り込み完了時・破棄時に呼ぶ）。 */
export async function discardSharedAudio(): Promise<void> {
  if (typeof caches === 'undefined') return
  try {
    const cache = await caches.open(SHARE_CACHE)
    await cache.delete(sharedAudioKey())
  } catch (err) {
    log.warn('共有された音声の削除に失敗しました', err)
  }
}
