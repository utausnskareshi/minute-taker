/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />
/// <reference types="@webgpu/types" />

/** vite.config.ts の define で注入される。package.json の version。 */
declare const __APP_VERSION__: string
/** ビルド時刻の ISO 文字列。 */
declare const __BUILD_TIME__: string

/**
 * Screen Wake Lock API。
 * TypeScript の標準 lib に含まれない環境向けの補完。
 */
interface WakeLockSentinel extends EventTarget {
  readonly released: boolean
  readonly type: 'screen'
  release(): Promise<void>
  onrelease: ((this: WakeLockSentinel, ev: Event) => unknown) | null
}

interface WakeLock {
  request(type?: 'screen'): Promise<WakeLockSentinel>
}

interface Navigator {
  readonly wakeLock?: WakeLock
}
