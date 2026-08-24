/**
 * アプリの起動処理。
 *
 * 順番が意味を持つ:
 *   1. ログ機構を最初に立てる（以降の失敗を記録できるようにする）
 *   2. 設定を読んでテーマを当てる（描画前に当てて画面のちらつきを防ぐ）
 *   3. 中断された録音を検出する（ユーザーに気付かせるのが最優先）
 *   4. 画面を描く
 *   5. 期限を過ぎた音声を削除する（描画の後。片付けで起動を待たせない）
 *   6. Service Worker を登録する（描画をブロックしない）
 */

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { formatBytes } from './core/format'
import { createLogger, flushLog, initLogger } from './core/logger'
import { registerServiceWorker, setUpdateBlocker } from './pwa/register'
import { recording } from './session/RecordingController'
import {
  initSettings,
  invalidateMeetings,
  readVerboseFlag,
  refreshStorageInfo,
} from './state/app'
import { showToast } from './state/toast'
import { reconcileInterrupted } from './storage/meetings'
import { getCachedSettings } from './storage/settings'
import { sweepExpiredAudio } from './storage/retention'
import './styles/global.css'

async function boot(): Promise<void> {
  // 1. ログ
  initLogger({ verbose: readVerboseFlag() })
  const log = createLogger('boot')
  log.info('起動しました', {
    version: __APP_VERSION__,
    build: __BUILD_TIME__,
    url: location.href,
  })

  // 2. 設定とテーマ
  // initSettings() の中でログの詳細度も設定値に合わせ直される
  try {
    await initSettings()
  } catch (err) {
    log.error('設定の読み込みに失敗しました', err)
  }

  // 3. 中断された録音の検出
  let interruptedCount = 0
  let recheckAfterMs: number | null = null
  try {
    const result = await reconcileInterrupted()
    interruptedCount = result.interrupted.length
    recheckAfterMs = result.recheckAfterMs
    if (interruptedCount > 0) invalidateMeetings()
  } catch (err) {
    log.error('中断された録音の確認に失敗しました', err)
  }

  /*
   * 期限を過ぎた音声の削除（実行は描画の後）。
   *
   * 設定が 0（既定）なら何もしない。中断された録音の確認より **後** に
   * 走らせる。前だと、中断のまま 'recording' で残っているレコードが
   * 'interrupted' に直る前に判定され、状態が食い違ったまま消す判断をしうる。
   *
   * **描画は待たせない。** 会議が多いと掃除には時間がかかる（1 件ずつ
   * レコードを読む）。このアプリで最初にしたいことは録音を始めることなので、
   * 片付けのために起動を遅らせない。
   *
   * 失敗しても起動は続ける。容量の掃除は、アプリが立ち上がることより優先しない。
   */
  const sweepLater = async (): Promise<number> => {
    try {
      const days = getCachedSettings().deleteAudioAfterDays
      if (days <= 0) return 0
      const swept = await sweepExpiredAudio(days)
      if (swept.deleted.length > 0) invalidateMeetings()
      return swept.freedBytes
    } catch (err) {
      log.warn('古い音声の削除に失敗しました', err)
      return 0
    }
  }

  // 4. 描画
  const container = document.getElementById('root')
  if (!container) throw new Error('#root が見つかりません')

  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )

  if (interruptedCount > 0) {
    showToast(
      `前回の録音が中断されていました（${interruptedCount} 件）。ホーム画面で確認できます。`,
      'warn',
      { durationMs: 9000 },
    )
  }

  /*
   * 消したことは必ず伝える。
   *
   * 黙って音声が無くなると、利用者からは不具合と区別できない
   * （自分で設定したことでも、数十日後には覚えていない）。
   *
   * **自動で消えない通知にする。** 数十日ぶりに開いたときの数秒間で
   * 見落とすと、音声が消えたことに気付く機会が無くなる。
   * データを消した知らせは、読んで閉じてもらう。
   */
  void sweepLater().then((freedBytes) => {
    if (freedBytes <= 0) return
    showToast(
      `設定に従い、古い会議の音声を削除しました（${formatBytes(freedBytes)} を空けました）。文字起こしと打刻は残っています。`,
      'warn',
      { durationMs: 0 },
    )
  })

  /**
   * 「録音中」のまま残っているレコードの再確認。
   *
   * 起動時点でハートビートが新しいものは、別タブで録音中の可能性があるため
   * 中断と決めつけられない。しかしアプリが落ちてすぐ再起動した場合も同じ見た目に
   * なるので、猶予時間だけ待ってもう一度確認する。これをしないと、
   * 落ちた直後に再起動したユーザーは中断に気付けないまま次回起動まで待つことになる。
   */
  if (recheckAfterMs !== null) {
    setTimeout(
      () => {
        void reconcileInterrupted()
          .then((again) => {
            if (again.interrupted.length === 0) return
            invalidateMeetings()
            showToast(
              `録音が中断されたままの会議が見つかりました（${again.interrupted.length} 件）。ホーム画面で確認できます。`,
              'warn',
              { durationMs: 9000 },
            )
          })
          .catch((err) => log.warn('中断録音の再確認に失敗しました', err))
      },
      recheckAfterMs + 1500,
    )
  }

  // 6. Service Worker とストレージ情報（描画をブロックしない）
  // 録音中は更新の適用（＝リロード）を拒否する
  setUpdateBlocker(() => recording.isActive())
  void registerServiceWorker()
  void refreshStorageInfo()

  log.info('起動処理が完了しました')
}

void boot().catch((err) => {
  // 起動自体が失敗したときはフレームワーク無しで表示する
  console.error('起動に失敗しました', err)
  flushLog()

  const message = err instanceof Error ? err.message : String(err)
  const root = document.getElementById('root')
  if (root) {
    root.innerHTML = `
      <div style="padding:24px;font-family:system-ui,sans-serif;color:#f0f6fc">
        <h1 style="font-size:19px;margin-bottom:12px">起動できませんでした</h1>
        <p style="font-size:14px;line-height:1.7;color:#a3b1c6;margin-bottom:16px">
          ${message.replace(/[<>&]/g, '')}
        </p>
        <p style="font-size:13px;line-height:1.7;color:#6b7c93">
          プライベートブラウズを使っている場合は通常モードでお試しください。
          解決しない場合はページを再読み込みしてください。
        </p>
      </div>
    `
  }
})
