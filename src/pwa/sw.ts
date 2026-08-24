/// <reference lib="webworker" />

/**
 * Service Worker。
 *
 * vite-plugin-pwa の injectManifest 戦略で使う。ビルド時に
 * self.__WB_MANIFEST へハッシュ付きファイルの一覧が埋め込まれる。
 * Workbox のランタイムは使わず、必要な処理だけ手書きしている
 * （挙動を完全に把握したいのと、余計なバイト数を載せたくないため）。
 *
 * 担っている役割は 4 つ。
 *
 *  1. オフライン動作のためのプリキャッシュ
 *  2. COOP/COEP ヘッダの注入（任意）
 *       GitHub Pages は HTTP ヘッダを設定できないため、
 *       SharedArrayBuffer（WASM マルチスレッド）を有効にするには
 *       Service Worker がレスポンスにヘッダを足すしかない。
 *       ただし副作用があるので既定は無効で、設定画面から切り替える。
 *  3. 共有ターゲットの受け口
 *       他アプリから音声ファイルを共有してきたときに受け取る（Android）。
 *  4. 更新の適用（skipWaiting）
 */

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>
}

/*
 * アプリと共有するキャッシュの名前。書き写さない。
 *
 * モデルの保管庫の名前がずれると、下の activate が「知らない mt- キャッシュ」
 * として数百MBのモデルを消す。共有の受け渡し先がずれると、他アプリから
 * 共有した音声が取り込み画面に一切現れない（エラーも出ない）。
 * core/swShared.ts は依存を持たないので、ここから読み込んでも副作用は無い。
 */
import {
  MAX_IMPORT_BYTES as MAX_SHARE_BYTES,
  MODEL_CACHE,
  PARTIAL_CACHE as MODEL_PARTIAL_CACHE,
  SHARE_CACHE,
  SHARED_AUDIO_PATH,
} from '../core/swShared'

const MANIFEST = self.__WB_MANIFEST

/** ビルドごとに変わる短い識別子。キャッシュ名に使う。 */
function fingerprint(): string {
  const source = MANIFEST.map((e) => `${e.url}:${e.revision ?? ''}`).join('|')
  // FNV-1a
  let hash = 0x811c9dc5
  for (let i = 0; i < source.length; i++) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

const VERSION = fingerprint()
const PRECACHE = `mt-precache-${VERSION}`
const RUNTIME = 'mt-runtime-v1'
const CONFIG_CACHE = 'mt-config-v1'

/**
 * 共有されたファイルを一時的に置く URL キー。
 *
 * Cache API のキーは相対 URL を「解決した結果」で比較される。
 * Service Worker（/minute-taker/sw.js）とページ（/minute-taker/app/）では
 * 相対 URL の基準が違うため、絶対 URL に固めて両者で一致させる。
 * 解決の基準は違っても、元になる文字列は共有する。
 */
const SHARE_KEY = new URL(SHARED_AUDIO_PATH, self.registration.scope).href
/** COOP/COEP 注入の有効／無効を保存するキー。 */
const COI_KEY = new URL('config-cross-origin-isolation', self.registration.scope).href

/** 有効なキャッシュ名。これ以外は activate で削除する。 */
const KEEP_CACHES = new Set([
  PRECACHE,
  RUNTIME,
  CONFIG_CACHE,
  SHARE_CACHE,
  MODEL_CACHE,
  MODEL_PARTIAL_CACHE,
])

let coiEnabled = false

/**
 * COOP/COEP フラグの読み込み Promise。
 *
 * Service Worker はアイドルになると終了させられ、次のイベントで
 * スクリプトが再評価されて起き直る。このとき activate は再発火しないため、
 * activate でしかフラグを読まないとモジュール変数が false に戻ったまま
 * ヘッダが付かなくなる（起動ごとに有効／無効が変わる非決定的な挙動になる）。
 * イベント処理側でこの Promise を待つことで、再起動後も必ず復元される。
 */
let coiReady: Promise<boolean> | null = null

// ---------------------------------------------------------------------------
// 設定の読み書き（Cache Storage をフラグ置き場として使う）
// ---------------------------------------------------------------------------

async function readCoiFlag(): Promise<boolean> {
  try {
    const cache = await caches.open(CONFIG_CACHE)
    const response = await cache.match(COI_KEY)
    if (!response) return false
    return (await response.text()) === 'on'
  } catch {
    return false
  }
}

/**
 * フラグが読み込まれていることを保証する。何度呼んでも読み込みは 1 回。
 *
 * ここが拒否されると handleNavigation まで巻き込んで
 * 「オフラインです」の画面になってしまうため、絶対に reject させない。
 */
function ensureCoi(): Promise<boolean> {
  coiReady ??= readCoiFlag()
    .catch(() => false)
    .then((value) => {
      coiEnabled = value
      return value
    })
  return coiReady
}

async function writeCoiFlag(enabled: boolean): Promise<void> {
  const cache = await caches.open(CONFIG_CACHE)
  await cache.put(COI_KEY, new Response(enabled ? 'on' : 'off'))
  coiEnabled = enabled
  // 以降の ensureCoi() が古い値を返さないよう、解決済みに差し替える
  coiReady = Promise.resolve(enabled)
}

// ---------------------------------------------------------------------------
// install / activate
// ---------------------------------------------------------------------------

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(PRECACHE)
      // sw.js からの相対解決で base（/minute-taker/）配下に正しく向く
      const urls = MANIFEST.map((entry) => new URL(entry.url, self.location.href).href)

      const fetchInto = async (url: string): Promise<void> => {
        const response = await fetch(url, { cache: 'no-cache' })
        if (!response.ok) throw new Error(`${response.status} ${url}`)
        await cache.put(url, response)
      }

      // まず全件を並行で取得し、失敗したものだけ 1 回ずつ再試行する
      const first = await Promise.allSettled(urls.map(fetchInto))
      const retryUrls = urls.filter((_, i) => first[i]?.status === 'rejected')

      const stillFailed: string[] = []
      if (retryUrls.length > 0) {
        console.warn(`[sw] ${retryUrls.length} 件を再試行します`)
        const second = await Promise.allSettled(retryUrls.map(fetchInto))
        second.forEach((r, i) => {
          if (r.status === 'rejected') stillFailed.push(retryUrls[i]!)
        })
      }

      /*
       * 1 件でも欠けたら install を失敗させる。
       *
       * 成功扱いにすると activate へ進み、そこで旧世代のキャッシュを削除する。
       * その結果「新しいキャッシュは不完全、古いキャッシュは消えた」状態になり、
       * 次にオフラインで開いたときアプリが起動しなくなる。
       * install を失敗させれば、この Service Worker は有効化されず
       * 従来のものがそのまま使われ続ける（＝オフラインで動く状態が保たれる）。
       */
      if (stillFailed.length > 0) {
        console.error('[sw] プリキャッシュが不完全なため install を中止します', stillFailed.slice(0, 10))
        throw new Error(
          `プリキャッシュに失敗しました（${stillFailed.length}/${urls.length} 件）`,
        )
      }

      console.info(`[sw] ${urls.length} 件をプリキャッシュしました (${VERSION})`)
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await ensureCoi()

      // 古い世代のキャッシュを掃除する
      const names = await caches.keys()
      await Promise.all(
        names.filter((name) => name.startsWith('mt-') && !KEEP_CACHES.has(name)).map((name) => caches.delete(name)),
      )

      // ナビゲーションはキャッシュから返すので、プリロードの通信は無駄になる。
      // 対応環境では明示的に無効化しておく。
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.disable()
        } catch {
          /* noop */
        }
      }

      await self.clients.claim()
      console.info(`[sw] 有効化しました (${VERSION}) COI=${coiEnabled ? 'on' : 'off'}`)
    })(),
  )
})

// ---------------------------------------------------------------------------
// メッセージ
// ---------------------------------------------------------------------------

self.addEventListener('message', (event) => {
  const data = event.data as { type?: string; enabled?: boolean } | undefined
  if (!data?.type) return

  switch (data.type) {
    case 'SKIP_WAITING':
      void self.skipWaiting()
      break

    case 'SET_COI':
      event.waitUntil(
        (async () => {
          /*
           * **失敗しても必ず返す。**
           *
           * writeCoiFlag は Cache Storage への書き込みで、容量が尽きていれば
           * 投げる。以前は try/catch が無かったので、投げた時点でこの下の
           * postMessage に到達しなかった。呼び出し元は返事を待たずに
           * 「切り替えた」と表示してリロードするので、**リロード後に
           * 理由の説明なくスイッチが元へ戻る**（利用者からは
           * 「切り替えたはずなのに勝手に戻った」としか見えない）。
           */
          let ok = true
          try {
            await writeCoiFlag(data.enabled === true)
          } catch (err) {
            ok = false
            console.warn('[sw] クロスオリジン分離の設定を保存できませんでした', err)
          }
          /*
           * 返事は 2 か所へ出す。
           *  ・event.ports[0] … 要求した側が待っている専用の口（成否を見る）
           *  ・event.source   … 画面の表示を合わせるための共通の口
           * 片方だけだと、古い版の呼び出し元か新しい版のどちらかが取り残される。
           */
          const reply = { type: 'COI_UPDATED', enabled: coiEnabled, ok }
          event.ports[0]?.postMessage(reply)
          const source = event.source
          if (source && 'postMessage' in source) {
            ;(source as Client).postMessage(reply)
          }
        })(),
      )
      break

    case 'GET_VERSION': {
      const source = event.source
      if (!source || !('postMessage' in source)) break
      // 再起動直後はフラグが未読なので、読み込んでから答える
      event.waitUntil(
        ensureCoi().then((coi) => {
          ;(source as Client).postMessage({ type: 'VERSION', version: VERSION, coi })
        }),
      )
      break
    }
  }
})

// ---------------------------------------------------------------------------
// COOP/COEP の注入
// ---------------------------------------------------------------------------

/**
 * ドキュメントのレスポンスにクロスオリジン分離のヘッダを足す。
 *
 * これにより crossOriginIsolated が true になり SharedArrayBuffer が使える。
 * 副作用として、CORS/CORP ヘッダを返さないクロスオリジンのリソースが
 * 読み込めなくなる。そのため既定では無効にしている。
 */
function withIsolationHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Cross-Origin-Opener-Policy', 'same-origin')
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp')
  headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * サブリソース（スクリプト・スタイル・Worker）向けのヘッダ。
 *
 * ドキュメントだけに COOP/COEP を付けても足りない。
 * 分離された文書から dedicated worker を作る場合、**Worker スクリプトの応答自体**が
 * COEP: require-corp を持っていないとブラウザに拒否される
 * （実測: クロスオリジン分離を有効にすると bench.worker が onerror で起動しなかった）。
 * このため同一オリジンの応答すべてにヘッダを付ける。
 */
function withResourceIsolationHeaders(response: Response): Response {
  const headers = new Headers(response.headers)
  headers.set('Cross-Origin-Embedder-Policy', 'require-corp')
  headers.set('Cross-Origin-Resource-Policy', 'same-origin')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

// ---------------------------------------------------------------------------
// 共有ターゲット（他アプリから音声ファイルを受け取る）
// ---------------------------------------------------------------------------

async function handleShareTarget(request: Request): Promise<Response> {
  /*
   * manifest の share_target.action と同じ「アプリ本体の取り込み画面」に送る。
   * scope は /minute-taker/ なので app/ を明示的に付ける。
   *
   * クエリはハッシュより前に置く必要がある。後ろに付けるとフラグメントの
   * 一部になってしまい、ページ側の location.search から読めない。
   */
  const importUrl = (reason?: string): string =>
    new URL(
      `app/${reason ? `?share=${reason}` : ''}#/import`,
      self.registration.scope,
    ).href

  /*
   * この POST は他サイトのフォームからも到達しうる。
   * formData() は本体を全部メモリに読むので、その前に Content-Length で弾く。
   * ヘッダが無い（chunked）場合はパース後のサイズで判定する。
   */
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_SHARE_BYTES) {
    console.warn('[sw] 共有の宣言サイズが大きすぎるため読み込まずに破棄しました', declared)
    /*
     * **理由を付ける。** ここを理由なしで返していたため、
     * 「?share=toolarge」の案内はほぼ死んでいた。
     * ブラウザが組み立てる共有 POST には Content-Length が必ず付き、しかも
     * multipart のぶん file.size より大きいので、2GiB 超のファイルでは
     * 必ずこの分岐が先に当たる。下の file.size を見る分岐（＝理由付き）は
     * Content-Length が無い（chunked）ときにしか届かない。
     * 結果、利用者には「共有したのに何も起きない」ようにしか見えなかった。
     */
    return Response.redirect(importUrl('toolarge'), 303)
  }

  try {
    const formData = await request.formData()
    const file = formData.get('audio')
    const title = formData.get('title')

    // この POST は他サイトのフォームからも到達しうる（同一オリジンに縛れない）。
    // 受け取るのは「アプリ内の取り込み画面に候補として出すだけ」だが、
    // 巨大なファイルでキャッシュを埋められないようサイズだけは制限する。
    if (!(file instanceof File) || file.size === 0) {
      console.warn('[sw] 共有に音声ファイルが含まれていませんでした')
      return Response.redirect(importUrl('empty'), 303)
    }
    if (file.size > MAX_SHARE_BYTES) {
      console.warn('[sw] 共有されたファイルが大きすぎるため破棄しました', file.size)
      return Response.redirect(importUrl('toolarge'), 303)
    }

    const cache = await caches.open(SHARE_CACHE)
    await cache.put(
      SHARE_KEY,
      new Response(file, {
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          // ファイル名を後で復元できるようにヘッダへ入れる（URL エンコード）
          'X-File-Name': encodeURIComponent(file.name || 'shared-audio'),
          'X-File-Title': encodeURIComponent(typeof title === 'string' ? title : ''),
        },
      }),
    )
    console.info('[sw] 共有された音声を受け取りました', file.name, file.size)
  } catch (err) {
    console.error('[sw] 共有の受け取りに失敗しました', err)
    // 成功時と同じ URL に飛ばすと、取り込み画面に何も出ず理由も分からない。
    // クエリで失敗を伝えて画面側でメッセージを出す。
    return Response.redirect(importUrl('failed'), 303)
  }

  // 303 で GET にしてアプリを開く（POST のまま開くとリロードで再送される）
  return Response.redirect(importUrl('failed'), 303)
}

// ---------------------------------------------------------------------------
// fetch
// ---------------------------------------------------------------------------

/**
 * プリキャッシュに入っているものはそこから返す。
 *
 * ビルドごとに新しい Service Worker が入り、プリキャッシュも作り直されるため、
 * ここにあるものは「この版で固定された内容」であり再検証は不要。
 *
 * ファイル名のハッシュを正規表現で判定する実装にしていたが、
 * Vite のハッシュは 16 進数ではない（例: app-C9Yg_mOp.js）ため一致せず、
 * プリキャッシュ済みの資産が毎回ネットワークへ出てしまっていた。
 * マニフェストに載っているかどうかで判断するのが確実。
 */
async function fromPrecache(request: Request): Promise<Response | undefined> {
  const cache = await caches.open(PRECACHE)
  return cache.match(request)
}

/** まずキャッシュを返し、裏で更新する。 */
async function staleWhileRevalidate(request: Request, cacheName: string): Promise<Response> {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(request)

  const update = fetch(request)
    .then(async (response) => {
      if (response.ok && response.type !== 'opaque') {
        await cache.put(request, response.clone())
      }
      return response
    })
    .catch(() => undefined)

  if (cached) {
    // 更新は待たない
    void update
    return cached
  }

  const fresh = await update
  if (fresh) return fresh
  throw new Error(`取得できませんでした: ${request.url}`)
}

/** ナビゲーション。プリキャッシュしたシェルを返す（オフライン優先）。 */
async function handleNavigation(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const cache = await caches.open(PRECACHE)

  // Service Worker が再起動している可能性があるのでフラグを確実に読む
  const isolate = await ensureCoi()

  // まず URL そのままで探す
  let cached = await cache.match(url.href, { ignoreSearch: true })

  /*
   * 末尾スラッシュが無く、かつ <パス>/index.html がキャッシュにあるなら、
   * シェルを返さずに末尾スラッシュ付きへリダイレクトする。
   *
   * この判定は下の index.html 探索より **前** に置く必要がある。
   * 後ろに置くと探索が先に当たってリダイレクトに到達せず、
   * /minute-taker/app のまま app/index.html の中身を返してしまう。
   * その場合 HTML 内の相対参照（../manifest.webmanifest など）が親から
   * 解決され、manifest とアイコンが 404 になる。
   */
  if (!cached && !url.pathname.endsWith('/')) {
    const withIndex = `${url.origin}${url.pathname}/index.html`
    if (await cache.match(withIndex, { ignoreSearch: true })) {
      return Response.redirect(`${url.origin}${url.pathname}/${url.search}`, 301)
    }
  }

  /*
   * ディレクトリ指定なら index.html を探す。
   *
   * ここで url.href をそのまま使うとクエリが混ざる。
   * 例: /minute-taker/?utm=x → ".../minute-taker/?utm=xindex.html" となって
   * ランディングページが引けず、下のフォールバックでアプリ本体のシェルが
   * 返ってしまっていた。パスだけを使って組み立てる。
   */
  if (!cached) {
    const base = `${url.origin}${url.pathname}`
    const withIndex = base.endsWith('/') ? `${base}index.html` : `${base}/index.html`
    cached = await cache.match(withIndex, { ignoreSearch: true })
  }

  // それでも無ければアプリのシェルを返す（ハッシュルーティングなので中で解決される）

  if (!cached) {
    const appShell = new URL('app/index.html', self.registration.scope).href
    cached = await cache.match(appShell, { ignoreSearch: true })
  }

  if (cached) return isolate ? withIsolationHeaders(cached) : cached

  // キャッシュが無い（初回アクセス中など）ならネットワークへ
  const response = await fetch(request)
  return isolate ? withIsolationHeaders(response) : response
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)

  /*
   * クロスオリジンは素通しする。**いちばん先に判定する。**
   *
   * このアプリは完全オフライン専用で外部へ要求を出さないため、ここを通るのは
   * 拡張機能などアプリ外の要求だけになる。それでも先頭に置くのは、下の
   * 共有ターゲットの分岐がパスの末尾だけを見ているため。順番が逆だと、
   * **他オリジンの `/app/` への POST まで横取りして**、その本文を
   * 自分のキャッシュへ書き込み、自分のアプリへ 303 で飛ばしてしまう。
   * いまは該当する要求が存在しないので実害は無いが、順番に頼る形は残さない。
   */
  if (url.origin !== self.location.origin) return

  // 共有ターゲットの POST（他アプリから音声が送られてきたとき）
  if (request.method === 'POST' && url.pathname.endsWith('/app/')) {
    event.respondWith(handleShareTarget(request))
    return
  }

  if (request.method !== 'GET') return

  // Range リクエストは音声のシーク再生と、モデルの再開ダウンロードで使われる。
  // 加工せず素通しする
  if (request.headers.has('range')) return

  /*
   * 推論エンジンの WASM（20MB 前後）はここでは保存しない。
   *
   * アプリ側が mt-models へ入れて進捗と削除まで面倒を見ている。
   * ここでも staleWhileRevalidate で拾うと、同じ 20MB を二重に持ち、
   * 「モデルを削除したのに容量が減らない」という状態になる。
   */
  if (url.pathname.endsWith('.wasm')) return

  if (request.mode === 'navigate') {
    event.respondWith(
      handleNavigation(request).catch(
        () =>
          new Response('オフラインです。ネットワークに接続してから再度お試しください。', {
            status: 503,
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          }),
      ),
    )
    return
  }

  event.respondWith(
    (async () => {
      // クロスオリジン分離が有効なら、Worker やスクリプトの応答にも
      // COEP を付けて返す必要がある（付けないと Worker が起動できない）
      const isolate = await ensureCoi()
      const finish = (res: Response) => (isolate ? withResourceIsolationHeaders(res) : res)

      const precached = await fromPrecache(request)
      if (precached) return finish(precached)

      try {
        return finish(await staleWhileRevalidate(request, RUNTIME))
      } catch {
        const cached = await caches.match(request, { ignoreSearch: true })
        if (cached) return finish(cached)
        return new Response('', { status: 504, statusText: 'オフライン' })
      }
    })(),
  )
})
