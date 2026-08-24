/** 設定の読み書き。未知のキーは既定値で補完するので、項目追加時の移行が不要。 */

import { createLogger } from '../core/logger'
import { DEFAULT_SETTINGS, type Settings } from '../core/types'
import { kvGet, kvSet, kvUpdate } from './db'

const log = createLogger('settings')
const KEY = 'settings'

let cache: Settings | undefined

export async function loadSettings(): Promise<Settings> {
  if (cache) return cache
  try {
    const stored = await kvGet<Partial<Settings>>(KEY)
    cache = { ...DEFAULT_SETTINGS, ...(stored ?? {}) }
    return cache
  } catch (err) {
    /*
     * 読めなかった場合は既定値を返すが、**キャッシュには入れない**。
     *
     * キャッシュしてしまうと、その後の saveSettings が
     * 「既定値 ＋ 変更分」を書き込み、読めなかっただけで実際には
     * 保存されていたユーザーの設定を丸ごと上書きして消してしまう。
     * 起動時に一度読めなかっただけで全設定が失われることになる。
     *
     * キャッシュしなければ次の呼び出しで読み直され、
     * 一時的な失敗（別タブのバージョン変更でデータベースが閉じた直後など）から
     * 自然に回復する。
     */
    log.warn('設定を読めなかったため既定値を使います（キャッシュせず次回読み直します）', err)
    return { ...DEFAULT_SETTINGS }
  }
}

/**
 * 設定を部分更新する。
 *
 * 土台にするのは **保存されている値** であって、メモリ上のキャッシュではない。
 * キャッシュを土台にすると、起動時に読み込みが失敗していた場合
 * （キャッシュが既定値のままの場合）に、1 項目を変えただけで
 * 保存済みの設定が丸ごと既定値へ戻ってしまう。
 * 読み・マージ・書きを 1 トランザクションで行うので、
 * 別の画面からの同時更新で片方が消えることもない。
 */
export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = await kvUpdate<Partial<Settings>>(KEY, (stored) => ({
    ...DEFAULT_SETTINGS,
    ...(stored ?? {}),
    ...patch,
  }))
  cache = next as Settings
  log.info('設定を更新しました', patch)
  return cache
}

export async function resetSettings(): Promise<Settings> {
  cache = { ...DEFAULT_SETTINGS }
  await kvSet(KEY, cache)
  return cache
}

/** 同期的に取得する（既に読み込まれている前提の場所で使う）。 */
export function getCachedSettings(): Settings {
  return cache ?? DEFAULT_SETTINGS
}

/**
 * モジュールキャッシュを捨てる。データベースを削除した後に必ず呼ぶ。
 *
 * 呼ばないと、削除後の最初の設定変更で saveSettings が
 * 「旧設定 ＋ 変更分」を新しいデータベースへ書き戻してしまい、
 * 消したはずの設定が復活する。
 */
export function clearSettingsCache(): void {
  cache = undefined
  log.info('設定のキャッシュを破棄しました')
}
