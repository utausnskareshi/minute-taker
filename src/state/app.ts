/**
 * アプリ全体で共有する状態。
 *
 * 会議一覧は複数の画面から更新される（詳細画面で削除、録音画面で追加）ので、
 * 変更を知らせるための版番号を持つ。各画面は版番号が変わったら読み直す。
 */

import { setLogLevel } from '../core/logger'
import { DEFAULT_SETTINGS, type Settings } from '../core/types'
import { clearSettingsCache, loadSettings, saveSettings } from '../storage/settings'
import { getStorageInfo, type StorageInfo } from '../storage/quota'
import { createStore } from './store'

// ---------------------------------------------------------------------------
// 会議一覧の更新通知
// ---------------------------------------------------------------------------

export const meetingsRevision = createStore<{ value: number }>({ value: 0 })

/** 会議データを変更したあとに呼ぶ。購読している画面が読み直す。 */
export function invalidateMeetings(): void {
  meetingsRevision.set((prev) => ({ value: prev.value + 1 }))
}

// ---------------------------------------------------------------------------
// 設定
// ---------------------------------------------------------------------------

export const settingsStore = createStore<{ settings: Settings; loaded: boolean }>({
  settings: DEFAULT_SETTINGS,
  loaded: false,
})

/**
 * ログの詳細度を保存する localStorage のキー。
 *
 * 設定は IndexedDB にあるが、ログ機構はそれより先に（非同期の読み込みを待たずに）
 * 立ち上げる必要があるため、起動時に同期で読める場所へ写しを置く。
 */
const VERBOSE_KEY = 'mt.verbose'

/**
 * 起動時に同期で読む「詳細ログ」の写し。
 *
 * キーをこのモジュールの外へ出さないために関数にしてある。
 * main.tsx が 'mt.verbose' を直に書いていたので、ここで名前を変えると
 * 起動時だけ設定が効かなくなる形だった。
 */
export function readVerboseFlag(): boolean {
  try {
    return localStorage.getItem(VERBOSE_KEY) === '1'
  } catch {
    /* プライベートモードでは読めない */
    return false
  }
}

/** ログの詳細度を即座に反映し、次回起動用に写しを保存する。 */
function applyVerboseLogging(verbose: boolean): void {
  setLogLevel(verbose ? 'debug' : 'info')
  try {
    localStorage.setItem(VERBOSE_KEY, verbose ? '1' : '0')
  } catch {
    /* プライベートモードでは無視 */
  }
}

export async function initSettings(): Promise<Settings> {
  const settings = await loadSettings()
  settingsStore.set({ settings, loaded: true })
  applyTheme(settings.theme)
  watchSystemTheme()
  applyVerboseLogging(settings.verboseLogging)
  return settings
}

/**
 * 設定を初期状態に戻す（データベース削除後の後始末）。
 *
 * ストレージ側のキャッシュも捨てないと、次の設定変更で旧値が
 * 新しいデータベースへ書き戻ってしまう。
 */
export function resetSettingsState(): void {
  clearSettingsCache()
  settingsStore.set({ settings: DEFAULT_SETTINGS, loaded: true })
  applyTheme(DEFAULT_SETTINGS.theme)
  applyVerboseLogging(DEFAULT_SETTINGS.verboseLogging)
}

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  const settings = await saveSettings(patch)
  settingsStore.set({ settings, loaded: true })
  if (patch.theme) applyTheme(settings.theme)
  // 詳細ログは再起動を待たずに切り替わるようにする
  if (patch.verboseLogging !== undefined) applyVerboseLogging(settings.verboseLogging)
}

/** OS がダークを求めているか。matchMedia が無い環境ではダーク扱い。 */
function prefersDark(): boolean {
  return typeof matchMedia !== 'function' || matchMedia('(prefers-color-scheme: dark)').matches
}

/**
 * テーマを DOM へ反映する。
 *
 * **'system' もここで解決して data-theme に入れる。** 属性を外す実装だったが、
 * CSS には prefers-color-scheme の規則が無く、ライトの配色は
 * `:root[data-theme='light']` にしか無い。つまり属性を外すと
 * **OS の設定に関わらず常にダークで表示されていた**。それでいて
 * ステータスバーの色（meta[theme-color]）だけは OS を見て決めていたため、
 * OS がライトだと画面はダークのまま上端だけ白くなる。
 *
 * CSS 側に prefers-color-scheme のブロックを足す手もあるが、ライトの変数を
 * 二重に持つことになる。ここで解決すれば持ち場は 1 つで済み、
 * ステータスバーの色も同じ判断から導ける。
 */
export function applyTheme(theme: Settings['theme']): void {
  /*
   * **未知の値はダークへ丸める。** theme をそのまま通していたので、
   * 細工した（あるいは壊れた）バックアップの settings.json に "Dark" のような
   * 文字列が入っていると data-theme="Dark" が付く。CSS は
   * `:root[data-theme='light']` にしか当たらないので画面はダーク、
   * 一方 meta[theme-color] は `resolved === 'dark'` が偽なのでライト色になり、
   * **この関数が防いだはずの「画面はダークのまま上端だけ白い」が戻る**。
   * 型は 'dark' | 'light' | 'system' だが、外から入る値は型で守られない。
   */
  const resolved: 'dark' | 'light' =
    theme === 'light' || (theme === 'system' && !prefersDark()) ? 'light' : 'dark'
  document.documentElement.setAttribute('data-theme', resolved)

  // ステータスバーの色も同じ判断から決める（別々に決めると食い違う）
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0B0F17' : '#F6F8FB')
}

/**
 * OS のテーマ変更に追従する。起動時に一度だけ仕掛ける。
 *
 * 「端末に合わせる」を選んでいる間に OS 側を切り替えても、
 * 仕掛けが無いと再読み込みするまで変わらない。
 */
let systemThemeWatched = false

function watchSystemTheme(): void {
  if (systemThemeWatched || typeof matchMedia !== 'function') return
  systemThemeWatched = true
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (settingsStore.get().settings.theme === 'system') applyTheme('system')
  })
}

// ---------------------------------------------------------------------------
// ストレージ容量
// ---------------------------------------------------------------------------

export const storageStore = createStore<{ info: StorageInfo | null }>({ info: null })

export async function refreshStorageInfo(): Promise<void> {
  const info = await getStorageInfo()
  storageStore.set({ info })
}
