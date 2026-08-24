/**
 * IndexedDB の薄いラッパ。
 *
 * ライブラリを入れずに素の IndexedDB を使うが、次の 2 点に注意して書いてある。
 *
 *  - トランザクションは「保留中のリクエストが無くなった時点」で自動コミットされる。
 *    そのためトランザクション内で IndexedDB 以外の Promise を await してはいけない。
 *    ここではトランザクションを閉じた形の小さな関数に切り出して事故を防ぐ。
 *  - Safari は稀に接続が切れる（"InvalidStateError"）ため、接続をキャッシュしつつ
 *    close イベントで破棄して次回に開き直す。
 */

import { createLogger } from '../core/logger'

const log = createLogger('storage')

export const DB_NAME = 'minute-taker'
export const DB_VERSION = 1

export const STORE = {
  /** 会議レコード（音声チャンクは含まない） */
  meetings: 'meetings',
  /** 音声チャンク。キーは [meetingId, seq] */
  chunks: 'chunks',
  /** 設定・アプリ状態の key-value */
  kv: 'kv',
  /** 話者名簿（Phase 3） */
  participants: 'participants',
  /** 声紋（話者埋め込み）（Phase 3） */
  voiceprints: 'voiceprints',
} as const

export type StoreName = (typeof STORE)[keyof typeof STORE]

/** データベース削除の待ち時間の上限。超えたら操作可能なエラーにする。 */
const DELETE_TIMEOUT_MS = 8000

let dbPromise: Promise<IDBDatabase> | undefined

/** IDBRequest を Promise にする。 */
export function req<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
  })
}

/** トランザクションの完了を待つ。 */
function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

/**
 * 足りないストアを作る。
 *
 * 「まだ無ければ作る」形にしてあるのは、版だけが進んでストアが欠けた
 * データベースから復帰できるようにするため。`oldVersion < 1` の条件で
 * 作る書き方だと、その状態から二度と作り直せない
 * （版が同じなら onupgradeneeded は発火しない）。
 */
function ensureStores(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(STORE.meetings)) {
    const meetings = db.createObjectStore(STORE.meetings, { keyPath: 'id' })
    meetings.createIndex('by-startedAt', 'startedAt')
    meetings.createIndex('by-status', 'status')
  }

  if (!db.objectStoreNames.contains(STORE.chunks)) {
    const chunks = db.createObjectStore(STORE.chunks, { keyPath: ['meetingId', 'seq'] })
    chunks.createIndex('by-meeting', 'meetingId')
  }

  if (!db.objectStoreNames.contains(STORE.kv)) {
    db.createObjectStore(STORE.kv, { keyPath: 'key' })
  }

  if (!db.objectStoreNames.contains(STORE.participants)) {
    const participants = db.createObjectStore(STORE.participants, { keyPath: 'id' })
    participants.createIndex('by-name', 'name')
  }

  if (!db.objectStoreNames.contains(STORE.voiceprints)) {
    db.createObjectStore(STORE.voiceprints, { keyPath: 'id' })
  }
}

function upgrade(db: IDBDatabase, oldVersion: number): void {
  log.info(`スキーマを更新します`, { from: oldVersion, to: DB_VERSION })

  ensureStores(db)

  // 将来のマイグレーションはここに追記する
  //   if (oldVersion < 2) { ... }
}

/** 期待するストアがすべて揃っているか。 */
function hasAllStores(db: IDBDatabase): boolean {
  return Object.values(STORE).every((name) => db.objectStoreNames.contains(name))
}

/**
 * データベースを開く。
 *
 * 手順を 2 段階に分けている。
 *
 *  1. **版を指定せずに開く** — いまの版が分かる。存在しなければ版 1 で
 *     作られ、その場でストアも用意される
 *  2. 版が古い、またはストアが欠けている場合だけ、版を上げて開き直す
 *
 * 最初から `open(名前, DB_VERSION)` としない理由:
 * 何らかの理由で保存されている版のほうが新しいと VersionError で開けず、
 * アプリが起動しなくなる（ストア欠けの修復で版を上げた直後がまさにそれ）。
 * 版を指定せずに開けば、その事故は起きない。
 */
export function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise

  dbPromise = (async () => {
    const current = await openWithVersion(undefined)

    const missing = !hasAllStores(current)
    const outdated = current.version < DB_VERSION

    if (!missing && !outdated) return attach(current)

    const next = missing ? Math.max(DB_VERSION, current.version + 1) : DB_VERSION
    if (missing) {
      log.warn('ストアが欠けているため作り直します', {
        version: current.version,
        missing: Object.values(STORE).filter((name) => !current.objectStoreNames.contains(name)),
      })
    }
    current.close()

    const repaired = await openWithVersion(next)
    if (!hasAllStores(repaired)) {
      repaired.close()
      throw new Error('データベースの構造を復元できませんでした')
    }
    return attach(repaired)
  })()

  // 失敗したものを覚えたままにしない（次の呼び出しで開き直す）
  dbPromise.catch(() => {
    dbPromise = undefined
  })

  return dbPromise
}

/** 接続が切れたら次回開き直せるようにする。 */
function attach(db: IDBDatabase): IDBDatabase {
  db.onclose = () => {
    log.warn('IndexedDB の接続が閉じられました')
    dbPromise = undefined
  }
  db.onversionchange = () => {
    log.warn('別タブがバージョン変更を要求したため接続を閉じます')
    db.close()
    dbPromise = undefined
  }
  return db
}

function openWithVersion(version: number | undefined): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('この環境では IndexedDB が使えません（プライベートブラウズの可能性）'))
      return
    }

    const request =
      version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version)

    request.onupgradeneeded = (ev) => {
      try {
        upgrade(request.result, ev.oldVersion)
      } catch (err) {
        log.error('スキーマ更新に失敗しました', err)
        throw err
      }
    }

    request.onblocked = () => {
      log.warn('別のタブが古いバージョンで開いています。そのタブを閉じてください。')
    }

    request.onsuccess = () => resolve(request.result)

    request.onerror = () => {
      reject(request.error ?? new Error('IndexedDB を開けませんでした'))
    }
  })
}

/**
 * 読み取り専用トランザクションで処理を行う。
 * fn の中で IndexedDB 以外の await をしないこと。
 */
export async function read<T>(
  stores: StoreName | StoreName[],
  fn: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return runTransaction(stores, 'readonly', fn)
}

/**
 * 読み書きトランザクションで処理を行う。
 * fn の中で IndexedDB 以外の await をしないこと。
 */
export async function write<T>(
  stores: StoreName | StoreName[],
  fn: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  return runTransaction(stores, 'readwrite', fn)
}

async function runTransaction<T>(
  stores: StoreName | StoreName[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  const db = await openDB()
  const tx = db.transaction(stores, mode)

  // 完了ハンドラは fn を実行する前に登録する。
  // fn の後に登録すると、既にトランザクションがコミット済みの場合に
  // complete イベントを取り逃して永久に解決しない Promise になりうる。
  const done = txDone(tx)

  try {
    const result = await fn(tx)
    await done
    return result
  } catch (err) {
    // fn が失敗した場合はトランザクションを明示的に中止する。
    // 放置すると書き込みが中途半端にコミットされる可能性がある。
    try {
      tx.abort()
    } catch {
      /* 既に完了・中止済みなら何もしない */
    }
    // abort によって done が拒否されるが、原因は fn 側の err なのでそちらを投げる。
    // ここで待って捨てることで未処理の Promise 拒否を防ぐ。
    await done.catch(() => undefined)
    throw err
  }
}

// ---------------------------------------------------------------------------
// kv ストア（設定や一時的な状態）
// ---------------------------------------------------------------------------

interface KvRecord {
  key: string
  value: unknown
}

export async function kvGet<T>(key: string): Promise<T | undefined> {
  return read(STORE.kv, async (tx) => {
    const rec = await req<KvRecord | undefined>(tx.objectStore(STORE.kv).get(key))
    return rec?.value as T | undefined
  })
}

export async function kvSet(key: string, value: unknown): Promise<void> {
  await write(STORE.kv, async (tx) => {
    await req(tx.objectStore(STORE.kv).put({ key, value } satisfies KvRecord))
  })
}

/**
 * 保存されている値を読んで、更新して、書き戻す。すべて 1 トランザクション。
 *
 * kvGet して kvSet する書き方だと、読みに失敗した場合や
 * 途中で別の更新が入った場合に、古い（あるいは既定の）値を土台にして
 * 書き戻してしまい、保存済みの内容を消す。
 */
export async function kvUpdate<T>(key: string, update: (current: T | undefined) => T): Promise<T> {
  return write(STORE.kv, async (tx) => {
    const store = tx.objectStore(STORE.kv)
    const rec = await req<KvRecord | undefined>(store.get(key))
    const next = update(rec?.value as T | undefined)
    await req(store.put({ key, value: next } satisfies KvRecord))
    return next
  })
}

export async function kvDelete(key: string): Promise<void> {
  await write(STORE.kv, async (tx) => {
    await req(tx.objectStore(STORE.kv).delete(key))
  })
}

/**
 * データベースを丸ごと削除する（設定画面の「すべて消す」用）。
 * 開いている接続を閉じてから削除する。
 */
export async function deleteDatabase(): Promise<void> {
  if (dbPromise) {
    try {
      const db = await dbPromise
      db.close()
    } catch {
      /* noop */
    }
    dbPromise = undefined
  }

  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.deleteDatabase(DB_NAME)
    let blocked = false

    /*
     * ブロック時に resolve してはいけない。
     *
     * onblocked は「他の接続が残っていて削除がまだ始まっていない」状態であり、
     * この時点で成功として返すと呼び出し側が「削除しました」と表示して
     * 画面遷移してしまう（実際のデータは残っている）。
     * さらに IndexedDB の要求は DB 名ごとに順に処理されるため、保留中の削除が
     * 終わるまで後続の open が始まらず、一覧の読み込みが止まったままになる。
     * ここでは待ち、時間内に終わらなければ操作可能なエラーとして返す。
     */
    const timer = setTimeout(() => {
      reject(
        new Error(
          blocked
            ? '他のタブがこのアプリを開いているため削除できませんでした。すべてのタブを閉じてから再試行してください。'
            : 'データベースの削除が完了しませんでした。アプリを再読み込みしてから再試行してください。',
        ),
      )
    }, DELETE_TIMEOUT_MS)

    request.onsuccess = () => {
      clearTimeout(timer)
      resolve()
    }
    request.onerror = () => {
      clearTimeout(timer)
      reject(request.error ?? new Error('データベースの削除に失敗しました'))
    }
    request.onblocked = () => {
      blocked = true
      log.warn('他のタブが開いているため削除がブロックされています。完了を待ちます。')
    }
  })

  log.info('データベースを削除しました')
}
