/**
 * モデルと推論エンジンのダウンロード。
 *
 * 設計の要点は 3 つ。
 *
 *  1. **区分（16MB）ごとに保存する** — メモリに 1 区分ぶんしか抱えない。
 *     150MB のファイルを一括で組み立てると、ピークで倍のメモリを要求して
 *     スマートフォンでは落ちる
 *  2. **中断したら続きから再開する** — Range 要求と保存済みの区分を使う。
 *     モバイル回線で 250MB を落とし直させるわけにはいかない
 *  3. **サイズを検証してから完成扱いにする** — 配布元が 200 で
 *     エラーページを返した場合など、壊れたものを「準備完了」と表示すると
 *     原因不明の推論失敗として抱え込むことになる
 */

import { createLogger } from '../core/logger'
import {
  clearSegments,
  deleteFile,
  partialInfo,
  putFile,
  putSegment,
  readSegments,
  statFile,
  SEGMENT_BYTES,
} from './store'

const log = createLogger('models')

/** 通信の失敗に対する再試行の回数（1 ファイルあたり）。 */
const MAX_ATTEMPTS = 3
/** 「先頭から取り直す」判断を繰り返す上限。 */
const MAX_RESTARTS = 2
/** 再試行までの待ち時間。 */
const RETRY_DELAY_MS = 1200

export interface DownloadTarget {
  url: string
  /** 期待サイズ。分かっていれば検証と進捗に使う。 */
  bytes?: number
  label: string
  /** 無くても動くファイル。失敗しても全体を失敗にしない。 */
  optional?: boolean
}

export interface DownloadProgress {
  /** 取得済みの合計バイト数（既に保管済みのぶんを含む）。 */
  loadedBytes: number
  /** 全体のバイト数。 */
  totalBytes: number
  /** 0..1。totalBytes が 0 なら 0。 */
  ratio: number
  /** いま何番目か（1 始まり）。 */
  fileIndex: number
  fileCount: number
  /** いま取得しているものの名前。 */
  label: string
}

export interface DownloadFailure {
  url: string
  label: string
  message: string
  optional: boolean
}

export interface DownloadOutcome {
  /** 必須ファイルがすべて揃ったか。 */
  ok: boolean
  /** 利用者が中断したか。 */
  aborted: boolean
  failures: DownloadFailure[]
  /** この呼び出しで実際に通信して取得したバイト数。 */
  fetchedBytes: number
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}

/**
 * 再試行しても直らない失敗。
 *
 * 見つからない・拒否された、といった応答は何度試しても同じ結果になる。
 * 待ち時間を挟んで 3 回繰り返すのは、利用者を待たせるだけで何も得られない。
 */
class PermanentError extends Error {}

/** 失敗の説明に入れるファイル名。URL 全体を出すと画面で読めない。 */
function fileNameOf(url: string): string {
  const name = url.split('?')[0]?.split('/').pop()
  return name && name.length > 0 ? name : url
}

/**
 * 空き容量が尽きたことによる失敗か。
 *
 * これは再試行しても直らない。3 回試して待ち時間を挟むのは、
 * 通信量と時間を捨てているだけで、しかも失敗の理由が
 * ブラウザ固有の文言でしか伝わらない。
 */
function isQuotaError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'
  }
  return err instanceof Error && /quota/i.test(err.message)
}

function message(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('中断されました', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('中断されました', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

interface FetchOneResult {
  /** この呼び出しで実際に通信したバイト数。保管済みなら 0。 */
  fetched: number
  /** 保管庫に入っているファイルの最終サイズ。 */
  size: number
}

/**
 * 1 ファイルを取得して保管庫に入れる。
 */
async function fetchOne(
  target: DownloadTarget,
  opts: {
    signal?: AbortSignal
    /** 進捗の通知。引数は「このファイルの取得済みバイト数」。 */
    onFileProgress: (loadedInFile: number) => void
  },
): Promise<FetchOneResult> {
  const { url, bytes: expected } = target

  // 1) すでにあるか。サイズが合わないものは壊れているので捨てる。
  const stored = await statFile(url)
  if (stored) {
    if (expected === undefined || stored.bytes === expected) {
      opts.onFileProgress(stored.bytes)
      return { fetched: 0, size: stored.bytes }
    }
    log.warn('保管済みのサイズが合わないため取り直します', {
      url,
      stored: stored.bytes,
      expected,
    })
    await deleteFile(url)
    await clearSegments(url)
  }

  // 2) 途中データがあれば続きから
  let partial = await partialInfo(url)

  /*
   * 期待サイズを超えている途中データは信用できない。
   * 配布元の差し替えや以前の不具合で混ざったものが残っている場合、
   * 続きを繋ぐと壊れたファイルができる。
   */
  if (expected !== undefined && partial.bytes >= expected) {
    log.warn('途中データが期待サイズ以上あるため捨てます', {
      url,
      partial: partial.bytes,
      expected,
    })
    await clearSegments(url)
    partial = { count: 0, bytes: 0 }
  }

  let fetchedBytes = 0

  /**
   * 通信の失敗による再試行の回数。
   *
   * 「先頭から取り直す」判断（範囲指定が効かない・配布元が差し替わった）は
   * ここには数えない。数えると、そのやり直しで再試行の残り回数を使い切って
   * しまい、本来 1 回で終わる取り直しが失敗として扱われる。
   */
  let attempt = 0
  /** 先頭からの取り直しの回数。際限なく繰り返さないための上限。 */
  let restarts = 0

  for (;;) {
    if (opts.signal?.aborted) throw new DOMException('中断されました', 'AbortError')

    try {
      const headers: Record<string, string> = {}
      if (partial.bytes > 0) headers['Range'] = `bytes=${partial.bytes}-`

      /*
       * cache: 'no-store' にする。
       * ブラウザの HTTP キャッシュに数百MBの写しを作らせないため。
       * 保管はこのアプリが Cache Storage で行うので、二重に持つ意味がない。
       */
      const response = await fetch(url, {
        headers,
        cache: 'no-store',
        ...(opts.signal ? { signal: opts.signal } : {}),
      })

      /*
       * 416 は「要求した範囲がファイルの外」。
       *
       * 途中データが完成サイズまで届いているのに完成扱いにできていない場合
       * （保存の直前で中断した、期待サイズを知らないファイルだった）に起きる。
       * 何度試しても同じ結果になるので、途中データを捨てて先頭から取り直す。
       * 放っておくと、そのファイルは永久に取得できないまま詰む。
       */
      if (response.status === 416 && partial.bytes > 0) {
        void response.body?.cancel()
        if (restarts >= MAX_RESTARTS) {
          throw new Error('範囲指定が無効なまま取り直せませんでした')
        }
        restarts += 1
        log.warn('要求した範囲が無効なため先頭から取り直します', {
          url,
          partial: partial.bytes,
        })
        await clearSegments(url)
        partial = { count: 0, bytes: 0 }
        continue
      }

      if (!response.ok) {
        void response.body?.cancel()

        /*
         * 404 は「そのファイルが配信されていない」。
         *
         * 取りうる原因が 2 つあり、対処がまったく違うので分けて書く。
         *   - 自オリジン … 公開が終わっていない・公開を止めた・別の場所へ配置した
         *   - 配布元 …… モデルの置き場が変わった
         *
         * どちらなのかを、ファイル名と宛先から利用者が判断できるようにする。
         * 状態番号だけ出しても「404」としか分からず、何をすればよいか伝わらない。
         */
        if (response.status === 404) {
          const sameOrigin = url.startsWith(location.origin)
          throw new PermanentError(
            sameOrigin
              ? `${fileNameOf(url)} が公開先に見つかりません（404）。` +
                'デプロイが完了しているか、公開ページが開けるかを確認してください。'
              : `${fileNameOf(url)} が配布元に見つかりません（404）。` +
                'モデルの配布場所が変わった可能性があります。',
          )
        }

        // 権限や消滅もやり直しでは変わらない
        const permanent =
          response.status === 401 || response.status === 403 || response.status === 410
        const detail = `${fileNameOf(url)} を取得できませんでした（${response.status}${
          response.statusText ? ` ${response.statusText}` : ''
        }）`
        throw permanent ? new PermanentError(detail) : new Error(detail)
      }

      const etag = response.headers.get('etag') ?? undefined

      /*
       * Range を付けたのに 206 でない場合、サーバーは範囲指定を
       * 無視して全体を返している。途中データを捨てて先頭から入れ直す。
       */
      let segmentIndex = partial.count
      let loadedInFile = partial.bytes
      if (partial.bytes > 0 && response.status !== 206) {
        log.info('範囲指定が使えないため先頭から取得します', { url })
        await clearSegments(url)
        segmentIndex = 0
        loadedInFile = 0
        partial = { count: 0, bytes: 0 }
      } else if (partial.bytes > 0 && partial.etag && etag && partial.etag !== etag) {
        /*
         * 配布元のファイルが差し替わっている。前半と後半で違うファイルを
         * 繋ぐと、サイズ検証では気付けない壊れ方をする。
         */
        void response.body?.cancel()
        if (restarts >= MAX_RESTARTS) {
          throw new Error('配布元のファイルが変わり続けているため取得できませんでした')
        }
        restarts += 1
        log.warn('配布元のファイルが変わったため先頭から取得します', { url })
        await clearSegments(url)
        partial = { count: 0, bytes: 0 }
        // 続きを要求してしまっているので、この試行は捨ててやり直す
        continue
      }

      opts.onFileProgress(loadedInFile)

      const body = response.body
      if (!body) throw new Error('応答に本体がありません')

      const reader = body.getReader()
      /** まだ保存していない断片。 */
      let pending: BlobPart[] = []
      let pendingBytes = 0
      /** 区分の保存に一度失敗したら、以降は諦めてメモリに溜める。 */
      let persistDisabled = false

      /** 溜まった断片を 1 区分として書き出す。 */
      const flushSegment = async (): Promise<void> => {
        if (pendingBytes === 0 || persistDisabled) return
        const ok = await putSegment(url, segmentIndex, new Blob(pending), etag)
        if (!ok) {
          // 保存できなかったぶんはメモリに残す。区分番号は進めない
          // （進めると存在しない区分を数えて繋ぎ間違える）。
          persistDisabled = true
          return
        }
        segmentIndex += 1
        pending = []
        pendingBytes = 0
      }

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue

          pending.push(value)
          pendingBytes += value.byteLength
          loadedInFile += value.byteLength
          fetchedBytes += value.byteLength
          opts.onFileProgress(loadedInFile)

          if (pendingBytes >= SEGMENT_BYTES) await flushSegment()
        }
      } catch (err) {
        /*
         * 中断されたときは、溜まっているぶんを保存してから抜ける。
         * 捨ててしまうと、再開のたびに最後の 16MB を落とし直すことになる。
         */
        if (isAbort(err)) await flushSegment().catch(() => undefined)
        throw err
      } finally {
        reader.releaseLock()
      }

      // 3) 完成品を組み立てる。Blob は参照なので、ここで中身は複写されない。
      const saved = await partialInfo(url)
      const parts: BlobPart[] = [...(await readSegments(url, Math.min(saved.count, segmentIndex)))]
      if (pendingBytes > 0) parts.push(new Blob(pending))
      const blob = new Blob(parts, { type: response.headers.get('content-type') ?? undefined })

      await putFile(url, blob, expected === undefined ? {} : { expectedBytes: expected })
      await clearSegments(url)
      return { fetched: fetchedBytes, size: blob.size }
    } catch (err) {
      if (isAbort(err)) throw err

      if (err instanceof PermanentError) throw err

      if (isQuotaError(err)) {
        throw new Error(
          '端末の空き容量が足りません。不要な録音やモデルを削除してから、もう一度お試しください。',
        )
      }

      attempt += 1

      // 次の試行は保存済みの区分の続きから
      partial = await partialInfo(url)

      if (attempt >= MAX_ATTEMPTS) throw err
      log.warn(`取得に失敗しました（${attempt}/${MAX_ATTEMPTS} 回目）`, {
        url,
        message: message(err),
      })
      await delay(RETRY_DELAY_MS * attempt, opts.signal)
    }
  }
}

/**
 * 一覧をまとめて取得する。
 *
 * 並行はしない。モバイル回線で数百MBを同時に流すと、どれも遅くなって
 * 進捗も読めなくなる。1 本ずつ順に落とすほうが速く、途中で止めても
 * 「どこまで終わったか」が明確になる。
 */
export async function downloadTargets(
  targets: readonly DownloadTarget[],
  opts: { signal?: AbortSignal; onProgress?: (progress: DownloadProgress) => void } = {},
): Promise<DownloadOutcome> {
  const totalBytes = targets.reduce((sum, t) => sum + (t.bytes ?? 0), 0)
  const failures: DownloadFailure[] = []
  let fetchedBytes = 0
  let doneBytes = 0

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!

    const report = (loadedInFile: number) => {
      const loadedBytes = doneBytes + loadedInFile
      opts.onProgress?.({
        loadedBytes,
        totalBytes,
        ratio: totalBytes > 0 ? Math.min(1, loadedBytes / totalBytes) : 0,
        fileIndex: i + 1,
        fileCount: targets.length,
        label: target.label,
      })
    }
    report(0)

    try {
      const result = await fetchOne(target, {
        ...(opts.signal ? { signal: opts.signal } : {}),
        onFileProgress: report,
      })
      fetchedBytes += result.fetched
      /*
       * 進捗の土台は「期待サイズ」ではなく実際のサイズにする。
       * 期待サイズが分からないファイル（推論エンジンなど）で 0 を足すと、
       * 次のファイルに移った瞬間に進捗が巻き戻って見える。
       */
      doneBytes += target.bytes ?? result.size
    } catch (err) {
      if (isAbort(err)) {
        log.info('ダウンロードを中断しました', { url: target.url })
        return { ok: false, aborted: true, failures, fetchedBytes }
      }
      log.error('ファイルを取得できませんでした', { url: target.url, message: message(err) })
      failures.push({
        url: target.url,
        label: target.label,
        message: message(err),
        optional: target.optional === true,
      })
      doneBytes += target.bytes ?? 0
    }
  }

  const ok = failures.every((f) => f.optional)
  log.info('ダウンロードが終わりました', {
    ok,
    files: targets.length,
    fetchedMB: Math.round(fetchedBytes / 1024 / 1024),
    failures: failures.length,
  })
  return { ok, aborted: false, failures, fetchedBytes }
}
