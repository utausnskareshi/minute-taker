/**
 * アプリ内ログ。
 *
 * スマートフォンでは DevTools を繋ぎにくく、特に iOS では
 * 「1 時間録音していたら落ちた」ときの原因調査が難しい。
 * そのため次の 2 点を満たす軽量なログ機構を持つ。
 *
 *   1. メモリ上のリングバッファ → アプリ内のログ画面で即座に読める
 *   2. localStorage への定期フラッシュ → 異常終了しても次回起動時に読める
 *
 * localStorage を使うのは同期 API で「落ちる直前」に書けるため。
 * 起動時に前回分を .prev へ退避するので、クラッシュ直前の記録が必ず残る。
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  /** epoch ms */
  t: number
  level: LogLevel
  /** 発生箇所（'recorder' / 'storage' など） */
  scope: string
  msg: string
  /** 付随データ。JSON 化できない値は文字列化する。 */
  data?: unknown
}

const RING_SIZE = 600
const STORAGE_KEY = 'mt.log'
const PREV_STORAGE_KEY = 'mt.log.prev'
const FLUSH_INTERVAL_MS = 2000
/** localStorage は総量 5MB 程度なので上限を決めておく。 */
const MAX_PERSIST_CHARS = 256 * 1024

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 }

let ring: LogEntry[] = []
let dirty = false
let minLevel: LogLevel = 'info'
let flushTimer: ReturnType<typeof setInterval> | undefined
const listeners = new Set<(entries: readonly LogEntry[]) => void>()

/**
 * ログの出口。Worker の中で設定して、メインスレッドへ転送するために使う。
 *
 * Worker には localStorage が無く、リングバッファも別インスタンスになるため、
 * 何もしないと Worker 側の警告はログ画面に一切現れない。スマートフォンでは
 * ログ画面が唯一の調査手段なので、そこに出ないものは実質「無かったこと」になる。
 */
let sink: ((entry: LogEntry) => void) | undefined

export function setLogSink(fn: ((entry: LogEntry) => void) | undefined): void {
  sink = fn
}

/**
 * 別スレッドから受け取ったログを取り込む。
 *
 * emit を直に呼ばないこと。write と同じ後始末（詳細度の判定と、
 * 警告・エラーの即時フラッシュ）を通す必要がある。
 * 通さないと、転送した Worker のエラーが localStorage へ書かれるのは
 * 次の定期フラッシュ（2 秒後）になり、そこで OS に落とされると消える。
 * 「落ちる直前の 1 行を残す」ために転送しているので、それでは意味がない。
 *
 * 受け取り側（メインスレッド）は sink を設定しないこと。
 * 設定すると転送が循環する。
 */
export function appendLogEntry(entry: LogEntry): void {
  if (LEVEL_ORDER[entry.level] < LEVEL_ORDER[minLevel]) return
  emit(entry)
  if (entry.level === 'warn' || entry.level === 'error') flushLog()
}

/** JSON 化できない値でも落ちないようにする。 */
function safeData(data: unknown): unknown {
  if (data === undefined || data === null) return undefined
  if (data instanceof Error) {
    return { name: data.name, message: data.message, stack: data.stack?.split('\n').slice(0, 4) }
  }
  if (typeof data === 'object') {
    try {
      // 循環参照や DOM オブジェクトを弾く
      return JSON.parse(JSON.stringify(data))
    } catch {
      return String(data)
    }
  }
  return data
}

function emit(entry: LogEntry): void {
  ring.push(entry)
  if (ring.length > RING_SIZE) ring = ring.slice(-RING_SIZE)
  dirty = true

  /*
   * リスナには必ず新しい配列を渡す。
   *
   * 同じ配列参照を渡すと、React の useState はそれを「変化なし」と判断して
   * 再レンダリングを省く。その結果、ログ画面が開いている間に増えた行が
   * 表示されないままになる。
   */
  if (listeners.size > 0) {
    const snapshot = ring.slice()
    for (const fn of listeners) {
      try {
        fn(snapshot)
      } catch {
        /* リスナの失敗はログ機構を壊さない */
      }
    }
  }

  if (sink) {
    try {
      sink(entry)
    } catch {
      /* 転送の失敗でログ機構を壊さない */
    }
  }

  // コンソールにも流す（PC でのデバッグ用）
  const tag = `[${entry.scope}]`
  const fn =
    entry.level === 'error'
      ? console.error
      : entry.level === 'warn'
        ? console.warn
        : entry.level === 'debug'
          ? console.debug
          : console.info
  if (entry.data !== undefined) fn(tag, entry.msg, entry.data)
  else fn(tag, entry.msg)
}

function write(level: LogLevel, scope: string, msg: string, data?: unknown): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return
  emit({ t: Date.now(), level, scope, msg, data: safeData(data) })

  /*
   * 警告とエラーは即座に書き出す。
   *
   * 定期フラッシュ（2 秒間隔）に任せると、異常終了の直前に出た
   * 「まさに原因を示す 1 行」が失われる。調査に最も必要な行だけが
   * 残らないのは本末転倒なので、この 2 段階だけは同期で確定させる。
   */
  if (level === 'warn' || level === 'error') flushLog()
}

/** メモリのリングバッファを localStorage へ書き出す。 */
export function flushLog(): void {
  if (!dirty) return
  dirty = false
  try {
    let json = JSON.stringify(ring)
    if (json.length > MAX_PERSIST_CHARS) {
      // 直近半分だけ残す
      ring = ring.slice(-Math.floor(ring.length / 2))
      json = JSON.stringify(ring)
    }
    localStorage.setItem(STORAGE_KEY, json)
  } catch {
    /* 容量超過やプライベートモードでは黙って諦める */
  }
}

/** 前回起動時のログ（異常終了の直前まで）を返す。 */
export function loadPreviousLog(): LogEntry[] {
  try {
    const raw = localStorage.getItem(PREV_STORAGE_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as LogEntry[]) : []
  } catch {
    return []
  }
}

export function getLog(): readonly LogEntry[] {
  return ring
}

export function subscribeLog(fn: (entries: readonly LogEntry[]) => void): () => void {
  listeners.add(fn)
  fn(ring)
  return () => listeners.delete(fn)
}

export function clearLog(): void {
  ring = []
  dirty = true
  flushLog()
  for (const fn of listeners) fn(ring)
}

/**
 * 保存されているログを**キーごと**消す。
 *
 * clearLog は今の輪を空にして書き直すだけなので、**前回起動ぶん
 * （mt.log.prev）が残る**。会議名を含む行が入っているので、
 * 「すべてのデータを削除」ではこちらを使うこと。
 *
 * キーの名前をこのモジュールの外へ出さないために関数にしてある。
 * 以前は設定画面が 'mt.log' / 'mt.log.prev' を直に書いており、
 * ここでキーを変えると**全削除だけが古いキーを消しに行く**形だった。
 */
export function purgeStoredLog(): void {
  clearLog()
  try {
    localStorage.removeItem(STORAGE_KEY)
    localStorage.removeItem(PREV_STORAGE_KEY)
  } catch {
    /* プライベートモードでは無視 */
  }
}

export function setLogLevel(level: LogLevel): void {
  minLevel = level
}

/** 共有・貼り付け用のプレーンテキスト。 */
export function formatLogText(entries: readonly LogEntry[]): string {
  return entries
    .map((e) => {
      const ts = new Date(e.t).toISOString().slice(11, 23)
      const data = e.data === undefined ? '' : ` ${JSON.stringify(e.data)}`
      return `${ts} ${e.level.toUpperCase().padEnd(5)} [${e.scope}] ${e.msg}${data}`
    })
    .join('\n')
}

/**
 * ログ機構を初期化する。アプリ起動時に一度だけ呼ぶ。
 * 前回分を .prev へ退避し、定期フラッシュとページ離脱時フラッシュを仕掛ける。
 */
export function initLogger(opts: { verbose?: boolean } = {}): void {
  if (flushTimer !== undefined) return
  minLevel = opts.verbose ? 'debug' : 'info'

  try {
    const prev = localStorage.getItem(STORAGE_KEY)
    if (prev) localStorage.setItem(PREV_STORAGE_KEY, prev)
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* noop */
  }

  flushTimer = setInterval(flushLog, FLUSH_INTERVAL_MS)

  // pagehide は iOS Safari でタブ破棄前に最も確実に発火する
  addEventListener('pagehide', flushLog)
  addEventListener('freeze', flushLog)
  addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushLog()
  })

  // 捕捉されなかった例外もログに残す
  addEventListener('error', (ev) => {
    write('error', 'window', `未捕捉のエラー: ${ev.message}`, {
      file: ev.filename,
      line: ev.lineno,
      col: ev.colno,
    })
    flushLog()
  })
  addEventListener('unhandledrejection', (ev) => {
    write('error', 'window', '未処理の Promise 拒否', ev.reason)
    flushLog()
  })
}

/** スコープを固定したロガーを作る。 */
export function createLogger(scope: string) {
  return {
    debug: (msg: string, data?: unknown) => write('debug', scope, msg, data),
    info: (msg: string, data?: unknown) => write('info', scope, msg, data),
    warn: (msg: string, data?: unknown) => write('warn', scope, msg, data),
    error: (msg: string, data?: unknown) => write('error', scope, msg, data),
  }
}

export type Logger = ReturnType<typeof createLogger>
