import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import { resolve } from 'node:path'
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'

const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')) as {
  version: string
}

/**
 * GitHub Pages のサブパス配信に合わせて base を固定する。
 * 公開URL: https://utausnskareshi.github.io/minute-taker/
 *   /minute-taker/       → ランディングページ（説明・導入手順）
 *   /minute-taker/app/   → PWA 本体
 *
 * 開発時も同じ base を使う。理由は 2 つ。
 *  - vite preview は command が 'serve' なので build と分岐できず、
 *    base を切り替えるとビルド済み HTML の参照先とずれる
 *  - Service Worker のスコープが本番と同じになり、挙動の差が出ない
 *
 * このため開発サーバーも http://localhost:5173/minute-taker/ で開く。
 */
const REPO_BASE = '/minute-taker/'

// ---------------------------------------------------------------------------
// 推論エンジン（ONNX Runtime Web の WASM）の同梱
// ---------------------------------------------------------------------------

/** 配信するディレクトリ名。src/models/runtime.ts の ORT_DIR と揃える。 */
const ORT_DIR = 'ort'

const ORT_SOURCE_DIR = resolve(__dirname, 'node_modules/onnxruntime-web/dist')

/**
 * 同梱する ORT の資産。
 *
 * asyncify 版は WebGPU に対応する代わりに倍近く大きい。どちらを使うかは
 * 実行時に端末で決まる（Safari は素の版）ため、両方を置いて必要な片方だけ
 * ダウンロードさせる。
 *
 * .mjs を .js として配信するのは MIME タイプの事故を避けるため。
 * GitHub Pages が .mjs に JavaScript の MIME を付ける保証がなく、
 * 付かないと動的 import が拒否されて推論が始まらない。
 */
const ORT_FILES: { source: string; served: string }[] = [
  { source: 'ort-wasm-simd-threaded.wasm', served: 'ort-wasm-simd-threaded.wasm' },
  { source: 'ort-wasm-simd-threaded.mjs', served: 'ort-wasm-simd-threaded.js' },
  {
    source: 'ort-wasm-simd-threaded.asyncify.wasm',
    served: 'ort-wasm-simd-threaded.asyncify.wasm',
  },
  { source: 'ort-wasm-simd-threaded.asyncify.mjs', served: 'ort-wasm-simd-threaded.asyncify.js' },
]

function ortVersion(): string {
  try {
    const json = readFileSync(resolve(__dirname, 'node_modules/onnxruntime-web/package.json'), 'utf8')
    return (JSON.parse(json) as { version: string }).version
  } catch {
    return 'unknown'
  }
}

function ortManifest(): string {
  const files: Record<string, number> = {}
  for (const file of ORT_FILES) {
    const path = resolve(ORT_SOURCE_DIR, file.source)
    if (existsSync(path)) files[file.served] = statSync(path).size
  }
  return JSON.stringify({ version: ortVersion(), files }, null, 2)
}

// ---------------------------------------------------------------------------
// 第三者ライブラリのライセンス表記
// ---------------------------------------------------------------------------

/**
 * バンドルに含まれる依存とそのライセンス。
 *
 * MIT も Apache-2.0 も「配布物に著作権表示とライセンス本文を含めること」を
 * 求めている。ところがビルドの最小化はコメントを全部落とすため、
 * 公開しているファイルからは表記が消えてしまう。
 * 依存の LICENSE を集めて 1 枚のテキストとして配信し、これを満たす。
 *
 * onnxruntime-web / onnxruntime-common はパッケージに LICENSE を同梱して
 * いないので、リポジトリの表示（MIT）を書き添える。
 */
const BUNDLED_DEPENDENCIES: { name: string; license: string; fallbackNotice?: string }[] = [
  { name: 'react', license: 'MIT' },
  { name: 'react-dom', license: 'MIT' },
  { name: 'scheduler', license: 'MIT' },
  { name: '@huggingface/transformers', license: 'Apache-2.0' },
  { name: '@huggingface/jinja', license: 'MIT' },
  { name: '@huggingface/tokenizers', license: 'Apache-2.0' },
  {
    name: 'onnxruntime-web',
    license: 'MIT',
    fallbackNotice:
      'Copyright (c) Microsoft Corporation. All rights reserved.\n' +
      'Licensed under the MIT License.\n' +
      'https://github.com/microsoft/onnxruntime/blob/main/LICENSE',
  },
  {
    name: 'onnxruntime-common',
    license: 'MIT',
    fallbackNotice:
      'Copyright (c) Microsoft Corporation. All rights reserved.\n' +
      'Licensed under the MIT License.\n' +
      'https://github.com/microsoft/onnxruntime/blob/main/LICENSE',
  },
]

function readDependencyLicense(name: string): { version: string; text: string } | null {
  const dir = resolve(__dirname, 'node_modules', name)
  if (!existsSync(dir)) return null

  let version = 'unknown'
  try {
    version = (JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8')) as { version: string })
      .version
  } catch {
    /* 版が読めなくても表記自体は出す */
  }

  for (const candidate of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
    const file = resolve(dir, candidate)
    if (existsSync(file)) return { version, text: readFileSync(file, 'utf8') }
  }
  return { version, text: '' }
}

/**
 * 実行時に利用者の端末が取得するモデル。
 *
 * アプリには**含まれていない**（配布元から直接ダウンロードされる）ので、
 * 上の一覧とは分けて書く。それでも表示義務のあるライセンス（CC-BY）が
 * あるため、ここに記載する。
 */
const RUNTIME_MODELS: { name: string; license: string; notice: string }[] = [
  {
    name: 'onnx-community/whisper-{tiny,base,small}',
    license: 'Apache-2.0',
    notice:
      'OpenAI Whisper を ONNX に変換したもの。\n' +
      'https://huggingface.co/onnx-community\n' +
      'https://github.com/openai/whisper/blob/main/LICENSE',
  },
  {
    name: 'onnx-community/wespeaker-voxceleb-resnet34-LM',
    license: 'CC-BY-4.0',
    notice:
      'WeSpeaker の話者埋め込みモデルを ONNX に変換したもの（声の聞き分けに使用）。\n' +
      'https://huggingface.co/onnx-community/wespeaker-voxceleb-resnet34-LM\n' +
      'https://github.com/wenet-e2e/wespeaker\n' +
      'https://creativecommons.org/licenses/by/4.0/',
  },
]

function buildThirdPartyNotices(): string {
  const lines: string[] = [
    'Minute Taker — 第三者ソフトウェアのライセンス表記',
    '',
    'このアプリには以下のオープンソースソフトウェアが含まれています。',
    'それぞれの著作権は各権利者に帰属します。',
    '',
  ]

  for (const dep of BUNDLED_DEPENDENCIES) {
    const info = readDependencyLicense(dep.name)
    lines.push('='.repeat(72))
    lines.push(`${dep.name}${info ? ` ${info.version}` : ''} (${dep.license})`)
    lines.push('='.repeat(72), '')
    const body = info?.text.trim()
    lines.push(body && body.length > 0 ? body : (dep.fallbackNotice ?? '(ライセンス本文を取得できませんでした)'))
    lines.push('')
  }

  lines.push('='.repeat(72))
  lines.push('実行時に取得されるモデル（アプリには含まれていません）')
  lines.push('='.repeat(72), '')
  for (const model of RUNTIME_MODELS) {
    lines.push(`${model.name} (${model.license})`)
    lines.push(model.notice, '')
  }

  return lines.join('\n')
}

/**
 * ORT の WASM を自オリジンから配信する。
 *
 * リポジトリには入れない。40MB 近いバイナリを git に持たせると
 * clone と push が重くなるだけで、node_modules から複写すれば済む。
 * CI も npm ci を通るので同じ手が使える。
 *
 * 同梱しないと transformers.js が jsdelivr（外部 CDN）へ取りに行く。
 * 「完全オフライン」が破れ、機内モードでは文字起こしが始まらない。
 */
function ortAssetsPlugin(): Plugin {
  const urlPrefix = `${REPO_BASE}${ORT_DIR}/`

  return {
    name: 'mt-ort-assets',

    // 開発サーバーでは node_modules から直に返す（複写を挟まない）
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = req.url ?? ''
        if (!url.startsWith(urlPrefix)) return next()

        const name = url.slice(urlPrefix.length).split('?')[0] ?? ''

        if (name === 'manifest.json') {
          res.setHeader('Content-Type', 'application/json; charset=utf-8')
          res.end(ortManifest())
          return
        }

        const entry = ORT_FILES.find((f) => f.served === name)
        if (!entry) return next()

        const path = resolve(ORT_SOURCE_DIR, entry.source)
        if (!existsSync(path)) {
          res.statusCode = 404
          res.end('not found')
          return
        }

        res.setHeader(
          'Content-Type',
          name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript; charset=utf-8',
        )
        res.setHeader('Content-Length', String(statSync(path).size))

        // 23MB を一度にメモリへ載せない。
        // 失敗を拾わないと応答が終わらず、開発サーバーで原因不明の
        // 「読み込みが終わらない」状態になる。
        const stream = createReadStream(path)
        stream.on('error', (err) => {
          console.error(`[mt-ort-assets] ${entry.served} を読めませんでした`, err)
          res.statusCode = 500
          res.end()
        })
        stream.pipe(res)
      })
    },

    // ビルド時は dist/ort/ へ複写する
    writeBundle(options) {
      const outDir = options.dir ?? resolve(__dirname, 'dist')
      const targetDir = resolve(outDir, ORT_DIR)
      mkdirSync(targetDir, { recursive: true })

      const missing: string[] = []
      for (const file of ORT_FILES) {
        const from = resolve(ORT_SOURCE_DIR, file.source)
        if (!existsSync(from)) {
          missing.push(file.source)
          continue
        }
        copyFileSync(from, resolve(targetDir, file.served))
      }

      writeFileSync(resolve(targetDir, 'manifest.json'), ortManifest())

      // 第三者ライブラリのライセンス表記（最小化でコメントが落ちるため別ファイルで配る）
      writeFileSync(resolve(outDir, 'third-party-notices.txt'), buildThirdPartyNotices())

      /*
       * Rollup が assets/ にも WASM を吐くので取り除く。
       *
       * onnxruntime-web は自分の WASM を `new URL(..., import.meta.url)` で
       * 参照しており、Vite がそれを資産として取り込む（23MB の二重出力になる）。
       * 実行時に使うのは env.backends.onnx.wasm.wasmPaths で指し示す /ort/ の方
       * （src/transcribe/engine.ts）なので、こちらは誰も読まない。
       * 残すと配信物が 23MB 太り、どちらが使われているのか読めなくなる。
       */
      const assetsDir = resolve(outDir, 'assets')
      if (existsSync(assetsDir)) {
        for (const name of readdirSync(assetsDir)) {
          if (/^ort-wasm-.*\.wasm$/.test(name)) {
            rmSync(resolve(assetsDir, name))
            this.warn(`重複した WASM を取り除きました: assets/${name}（/ort/ から配信します）`)
          }
          /*
           * 対応する .js が無い sourcemap を消す。
           *
           * 案内ページは CSS しか持たないエントリなので、Vite が「純 CSS の
           * かたまり」として JS を捨てるのに、sourcemap: true のせいで .map だけが
           * 取り残される。どこからも参照されないまま公開され、
           * 「どのファイルが実際に配信されているか」を読めなくする。
           * 上の重複 WASM を消しているのと同じ理由。
           */
          if (name.endsWith('.js.map') && !existsSync(resolve(assetsDir, name.slice(0, -4)))) {
            rmSync(resolve(assetsDir, name))
            this.warn(`対応する .js が無い sourcemap を取り除きました: assets/${name}`)
          }
        }
      }

      /*
       * 1 つでも欠けたらビルドを失敗させる。
       *
       * 欠けたまま公開すると、その端末向けの WASM だけが 404 になり
       * 「特定の機種でだけ文字起こしが始まらない」という追いにくい不具合になる。
       */
      if (missing.length > 0) {
        this.error(
          `推論エンジンの WASM が見つかりません: ${missing.join(', ')}\n` +
            'npm install で onnxruntime-web が入っているか確認してください。',
        )
      }
    },
  }
}

export default defineConfig({
  base: REPO_BASE,

  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __BUILD_TIME__: JSON.stringify(new Date().toISOString()),
  },

  plugins: [
    react(),
    ortAssetsPlugin(),
    VitePWA({
      // Service Worker は自分で書く（キャッシュ戦略と COOP/COEP 注入を制御したいため）。
      // injectManifest 戦略により、ビルド後のハッシュ付きファイル一覧が
      // self.__WB_MANIFEST に注入される。
      strategies: 'injectManifest',
      srcDir: 'src/pwa',
      filename: 'sw.ts',
      injectRegister: null, // 登録は src/pwa/register.ts で明示的に行う
      registerType: 'prompt',

      // manifest は public/manifest.webmanifest を手書きで管理する
      manifest: false,

      injectManifest: {
        globDirectory: 'dist',
        /*
         * json を含めるのは ort/manifest.json（推論エンジンのサイズ表）のため。
         *
         * 外すと Service Worker の stale-while-revalidate 経由になり、
         * **古い写しが先に返る**。loadOrtManifest は cache: 'no-store' を
         * 指定しているが、SW の応答はそれでは避けられない。
         *
         * このサイズ表はビルド時に生成され、同じビルドの .wasm の大きさを
         * 書いたもの。古い表と新しいバイナリが組み合わさると putFile の
         * サイズ検証が落ち、その回は推論エンジンを用意できない
         * （onnxruntime-web を上げた直後に起きる）。
         * プリキャッシュに入れれば版と結び付き、activate で掃除もされる。
         *
         * dist にある json はこの 254 バイト 1 件だけなので、増える量は無い。
         */
        /*
         * txt を含める理由: third-party-notices.txt（ライセンス表記）が
         * プリキャッシュから漏れていた。漏れると Service Worker の
         * ナビゲーション・フォールバックがアプリのシェルを返すので、
         * フッターのリンクを踏むと**表記の代わりにアプリが起動する**。
         * 表示義務を果たすファイルなので、確実に配れる側に入れておく。
         */
        globPatterns: ['**/*.{js,css,html,svg,png,ico,webmanifest,woff2,json,txt}'],
        // モデルファイル等の巨大ファイルを誤ってプリキャッシュしないよう上限を設ける
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
      },

      devOptions: {
        enabled: false, // 開発時は SW を無効（HMR と干渉するため）
      },
    }),
  ],

  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      input: {
        // ランディングページ（Pages のルート）
        landing: resolve(__dirname, 'index.html'),
        // PWA 本体
        app: resolve(__dirname, 'app/index.html'),
      },
    },
  },

  worker: {
    format: 'es',
  },

  server: {
    host: true, // LAN 経由で実機確認できるようにする
    port: 5173,
  },

  preview: {
    host: true,
    port: 4173,
  },
})
