/**
 * モデルファイルの保管庫。
 *
 * 保管先は Cache Storage。IndexedDB ではなく Cache Storage を使う理由は 2 つ。
 *
 *  1. transformers.js の `env.customCache` が Cache API と同じ形
 *     （match / put）を要求するので、そのまま差し込める
 *  2. 100MB を超える Blob を「本体を読まずに」返せる。IndexedDB だと
 *     取り出すたびに ArrayBuffer へ載せることになり、端末のメモリを圧迫する
 *
 * **キーは transformers.js が要求する絶対 URL そのもの。**
 * ダウンロードするのはメインスレッド、読み出すのは Worker なので、
 * 相対 URL を使うと基準（location.href）が違って一致しなくなる。
 * models/catalog.ts の fileUrl() と models/runtime.ts の ortAssets() が
 * 唯一の URL の作り手であり、両者を必ず経由すること。
 *
 * 注意: このキャッシュ名は Service Worker の KEEP_CACHES にも載せてある。
 * 載せ忘れると次のデプロイの activate で消され、数百MBの再取得になる。
 */

import { createLogger } from '../core/logger'

const log = createLogger('models')

/*
 * 保管庫の名前は core/swShared.ts が持つ。Service Worker も同じ値を使うため、
 * ここに書き写さない（ずれると activate が数百MBのモデルを消す）。
 * 従来どおりこのモジュールからも読めるよう、そのまま公開し直す。
 */
import { MODEL_CACHE, PARTIAL_CACHE } from '../core/swShared'
export { MODEL_CACHE, PARTIAL_CACHE }

/*
 * 途中データは「区分（segment）」に割って保管する。1 件あたり SEGMENT_BYTES。
 * 1 つの大きな Blob を書き直す方式は 2 つの理由で採らない。
 *
 *  1. 書き込み量が二乗で増える。150MB のファイルを 16MB ごとに
 *     書き直すと、合計で 1.4GB 近くを書くことになる（スマホの
 *     フラッシュを無駄に消耗させる）
 *  2. 完成まで全体をメモリに抱えることになる。150MB のモデルで
 *     ピーク 300MB を要求すると、端末によっては落ちる
 *
 * 区分方式なら書き込みは一巡だけ、メモリは 1 区分ぶんで足りる。
 */

/** 途中データを書き出す単位。 */
export const SEGMENT_BYTES = 16 * 1024 * 1024

/**
 * 再開時に「同じ中身の続き」であることを確かめるためのヘッダ。
 *
 * 配布元のファイルが差し替わった状態で続きを繋ぐと、前半と後半で
 * 別のファイルが混ざった壊れたモデルができる。サイズ検証では
 * 気付けない（差し替えでサイズが変わらない場合がある）。
 */
const ETAG_HEADER = 'X-MT-ETag'

/**
 * 保存したバイト数を持たせるヘッダ。
 *
 * 容量を数えるために毎回 Blob を読み出すのは避けたい（数百MBを読むことになる）。
 * ヘッダなら本体に触らずに読める。
 */
const BYTES_HEADER = 'X-MT-Bytes'
const SAVED_AT_HEADER = 'X-MT-Saved-At'

export interface StoredFile {
  url: string
  bytes: number
  savedAt: number
}

function isAvailable(): boolean {
  return typeof caches !== 'undefined'
}

async function openCache(name: string): Promise<Cache | undefined> {
  if (!isAvailable()) return undefined
  try {
    return await caches.open(name)
  } catch (err) {
    log.warn('キャッシュを開けませんでした', { name, err: String(err) })
    return undefined
  }
}

/** 保存用のレスポンスを組み立てる。ヘッダにサイズと時刻を残す。 */
function toStoredResponse(blob: Blob, contentType?: string): Response {
  return new Response(blob, {
    status: 200,
    statusText: 'OK',
    headers: {
      'Content-Type': contentType || blob.type || 'application/octet-stream',
      [BYTES_HEADER]: String(blob.size),
      [SAVED_AT_HEADER]: String(Date.now()),
    },
  })
}

function readBytes(response: Response): number {
  const header = response.headers.get(BYTES_HEADER) ?? response.headers.get('content-length')
  const value = Number(header)
  return Number.isFinite(value) && value >= 0 ? value : 0
}

// ---------------------------------------------------------------------------
// 完成したファイル
// ---------------------------------------------------------------------------

/**
 * 保存する。
 *
 * 期待サイズと違う場合は保存しない。HuggingFace が 200 でエラーページ（HTML）を
 * 返したり、通信が途中で切れた場合、そのまま保存すると
 * 「準備完了と表示されるのに推論で必ず失敗する」状態になる。
 * 落とし直せば直るものを、原因不明の不具合として抱え込むことになる。
 */
export async function putFile(
  url: string,
  blob: Blob,
  opts: { expectedBytes?: number; contentType?: string } = {},
): Promise<void> {
  const { expectedBytes } = opts
  if (expectedBytes !== undefined && blob.size !== expectedBytes) {
    throw new Error(
      `サイズが一致しません（期待 ${expectedBytes} / 実際 ${blob.size}）: ${url}`,
    )
  }
  const cache = await openCache(MODEL_CACHE)
  if (!cache) throw new Error('この端末ではモデルを保存できません（Cache Storage が使えません）')
  await cache.put(url, toStoredResponse(blob, opts.contentType))
}

/** 読み出す。無ければ undefined。 */
export async function matchFile(url: string): Promise<Response | undefined> {
  const cache = await openCache(MODEL_CACHE)
  if (!cache) return undefined
  try {
    return await cache.match(url)
  } catch (err) {
    log.warn('モデルファイルの読み出しに失敗しました', { url, err: String(err) })
    return undefined
  }
}

/** 存在とサイズだけを調べる（本体は読まない）。 */
export async function statFile(url: string): Promise<{ bytes: number } | undefined> {
  const response = await matchFile(url)
  if (!response) return undefined
  return { bytes: readBytes(response) }
}

/**
 * 期待するサイズと一致する保管物だけを返す。
 *
 * **存在だけを見てはいけない場所がある。** 推論エンジン（onnxruntime-web）の
 * URL はハッシュを含まないので、版を上げても同じ URL のまま中身だけが変わる。
 * 存在で判定すると、**旧版を抱えたまま「準備済み」と言い続ける**。
 * 新しいアプリが古い wasm を読むので、動くとしても意図した組み合わせではない。
 *
 * 書き込み側（putFile / import.ts / download.ts の fetchOne）は既にすべて
 * 「保管サイズ＝期待サイズ」を強制しているので、読み出し側もそれに合わせる。
 *
 * サイズ表が読めなかった端末では expected が undefined になり、
 * 従来どおり存在だけの判定になる（守れないが、壊しもしない）。
 */
export async function statFileMatching(
  url: string,
  expected?: number,
): Promise<{ bytes: number } | undefined> {
  const stored = await statFile(url)
  if (!stored) return undefined
  if (expected !== undefined && stored.bytes !== expected) return undefined
  return stored
}

export async function deleteFile(url: string): Promise<boolean> {
  const cache = await openCache(MODEL_CACHE)
  if (!cache) return false
  try {
    return await cache.delete(url)
  } catch {
    return false
  }
}

/** 保管しているファイルの一覧。容量表示に使う。 */
export async function listFiles(): Promise<StoredFile[]> {
  const cache = await openCache(MODEL_CACHE)
  if (!cache) return []
  const out: StoredFile[] = []
  try {
    for (const request of await cache.keys()) {
      const response = await cache.match(request)
      if (!response) continue
      out.push({
        url: request.url,
        bytes: readBytes(response),
        savedAt: Number(response.headers.get(SAVED_AT_HEADER) ?? 0),
      })
    }
  } catch (err) {
    log.warn('保管中のモデルを列挙できませんでした', err)
  }
  return out
}

// ---------------------------------------------------------------------------
// 途中まで落としたデータ（区分）
// ---------------------------------------------------------------------------

/**
 * 区分のキー。
 *
 * クエリで番号を付ける。断片（#）は Cache API のキーから落とされるので使えない。
 * このキーが入るのは PARTIAL_CACHE だけなので、完成品と衝突しない。
 */
function segmentKey(url: string, index: number): string {
  const parsed = new URL(url)
  parsed.searchParams.set('mt-seg', String(index))
  return parsed.href
}

export interface PartialInfo {
  /** 連続して揃っている区分の数。 */
  count: number
  /** その合計バイト数（＝続きを要求する開始位置）。 */
  bytes: number
  /** 保存時の ETag。無ければ undefined。 */
  etag?: string
}

/**
 * 途中データの状態を調べる。
 *
 * **先頭から連続している分しか数えない。** 途中に欠けがある状態で
 * 合計だけを見ると、実際には存在しない位置から続きを繋いでしまう。
 */
export async function partialInfo(url: string): Promise<PartialInfo> {
  const cache = await openCache(PARTIAL_CACHE)
  if (!cache) return { count: 0, bytes: 0 }

  let count = 0
  let bytes = 0
  let etag: string | undefined
  try {
    for (;;) {
      const response = await cache.match(segmentKey(url, count))
      if (!response) break
      const size = readBytes(response)
      // サイズが読めない区分は信用できない。そこで打ち切る。
      if (size <= 0) break
      if (count === 0) etag = response.headers.get(ETAG_HEADER) ?? undefined
      bytes += size
      count += 1
    }
  } catch (err) {
    log.warn('途中データを調べられませんでした', { url, err: String(err) })
  }
  return etag === undefined ? { count, bytes } : { count, bytes, etag }
}

/** 区分を 1 つ保存する。容量不足で失敗しても、ダウンロード自体は続けられる。 */
export async function putSegment(
  url: string,
  index: number,
  blob: Blob,
  etag?: string,
): Promise<boolean> {
  const cache = await openCache(PARTIAL_CACHE)
  if (!cache) return false
  try {
    const response = new Response(blob, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        [BYTES_HEADER]: String(blob.size),
        [SAVED_AT_HEADER]: String(Date.now()),
        ...(etag ? { [ETAG_HEADER]: etag } : {}),
      },
    })
    await cache.put(segmentKey(url, index), response)
    return true
  } catch (err) {
    log.warn('途中データを保存できませんでした', { url, index, err: String(err) })
    return false
  }
}

/**
 * 保存済みの区分を Blob として順に返す。
 *
 * Blob は参照であって中身の複写ではないので、ここでメモリに
 * 数百MBが載ることはない。
 */
export async function readSegments(url: string, count: number): Promise<Blob[]> {
  const cache = await openCache(PARTIAL_CACHE)
  if (!cache) return []
  const out: Blob[] = []
  for (let i = 0; i < count; i++) {
    const response = await cache.match(segmentKey(url, i))
    if (!response) throw new Error(`途中データの区分 ${i} が見つかりません: ${url}`)
    out.push(await response.blob())
  }
  return out
}

/**
 * ある URL の区分をすべて捨てる。
 *
 * 番号を 0 から順に消していく方式は採らない。前回のほうが長く進んでいた
 * 場合に飛び番の残骸が残り（消す途中でアプリが終了した場合も同じ）、
 * それが容量表示にいつまでも「取得途中」として出続ける。
 * 鍵を数え上げて突き合わせれば、取りこぼしなく消える。
 */
export async function clearSegments(url: string): Promise<void> {
  const cache = await openCache(PARTIAL_CACHE)
  if (!cache) return
  try {
    for (const request of await cache.keys()) {
      const key = new URL(request.url)
      const index = key.searchParams.get('mt-seg')
      if (index === null) continue
      /*
       * 突き合わせは **鍵を作った関数そのもの** で行う。
       *
       * 「番号を外して元の URL と比べる」書き方だと、URLSearchParams が
       * 通した時点で表記が変わる場合に一致しなくなる
       * （`?a=b%20c` が `?a=b+c` になる、`?` だけの URL から ? が消える）。
       * 一致しなければ区分は消えず、容量表示に「取得途中」として
       * いつまでも残り続ける。同じ関数で組み立てて比べれば必ず一致する。
       */
      if (request.url !== segmentKey(url, Number(index))) continue
      await cache.delete(request)
    }
  } catch (err) {
    log.warn('途中データを削除できませんでした', { url, err: String(err) })
  }
}

/** 途中データの合計サイズ。容量表示で「まだ使えない分」として見せる。 */
export async function partialBytes(): Promise<number> {
  const cache = await openCache(PARTIAL_CACHE)
  if (!cache) return 0
  let total = 0
  try {
    for (const request of await cache.keys()) {
      const response = await cache.match(request)
      if (response) total += readBytes(response)
    }
  } catch {
    /* noop */
  }
  return total
}

// ---------------------------------------------------------------------------
// 全消去
// ---------------------------------------------------------------------------

/** 保管庫を空にする。「すべてのデータを削除」と、モデル画面の削除から呼ぶ。 */
export async function clearAllModels(): Promise<void> {
  if (!isAvailable()) return
  try {
    await Promise.all([caches.delete(MODEL_CACHE), caches.delete(PARTIAL_CACHE)])
    log.info('モデルの保管庫を空にしました')
  } catch (err) {
    log.warn('モデルの保管庫を空にできませんでした', err)
  }
}
