/**
 * バックアップの暗号化（パスコード付き）。
 *
 * 端末の中のデータは OS が守るが、**書き出したバックアップは守られない。**
 * クラウドや共有フォルダに置かれれば、開ける人は誰でも会議の録音を聞ける。
 * 会議には人事や取引の話が入る。ここは塞いでおく必要がある。
 *
 * 使うのは WebCrypto だけ（AES-GCM ＋ PBKDF2）。暗号を自前で書くことは
 * しない——実装の誤りが「暗号化したつもりで守られていない」に直結する。
 *
 * ## なぜ小分けにして暗号化するのか
 *
 * WebCrypto の encrypt/decrypt は一度に全部を受け取る（途中を流し込めない）。
 * 500MB のバックアップをそのまま渡すと、平文と暗号文の両方がメモリに載って
 * 端末が落ちる。そこで 4MB ずつに区切り、区切りごとに暗号化して Blob へ移す。
 * メモリに載るのは常に 1 区画ぶんだけになる。
 *
 * 区画ごとに認証タグが付くので、途中が書き換えられていればそこで気付ける。
 *
 * ## 使い回さない
 *
 * 同じ鍵で同じ nonce を二度使うと AES-GCM は破れる。nonce は
 * 「バックアップごとの乱数 8 バイト ＋ 区画番号 4 バイト」で組み立て、
 * 塩（salt）もバックアップごとに新しく作る。つまり同じパスコードでも
 * 毎回別の鍵・別の nonce になる。
 */

/** 先頭に置く印。これで「暗号化されたバックアップ」と判別する。 */
const MAGIC = 'MTBAK1\n'
const MAGIC_BYTES = new TextEncoder().encode(MAGIC)

/** 1 区画の平文の大きさ。メモリの上限を決める値。 */
const BLOCK_BYTES = 4 * 1024 * 1024

/** AES-GCM の認証タグ（16 バイト）。区画ごとに付く。 */
const TAG_BYTES = 16

/** nonce の作り。乱数部と番号部に分ける。 */
const NONCE_PREFIX_BYTES = 8
const NONCE_BYTES = 12

/**
 * 鍵の引き伸ばし回数。
 *
 * PBKDF2-SHA256 で 60 万回。スマートフォンで 1 秒前後かかるが、
 * バックアップの読み書きは 1 回だけなので許せる。短いパスコードでも
 * 総当たりに時間を掛けさせるための費用であり、削ってはいけない。
 */
const PBKDF2_ITERATIONS = 600_000
const SALT_BYTES = 16

/**
 * ヘッダから受け取る値の歯止め。
 *
 * **ヘッダは平文である。** 版 2 以降は additionalData で認証しているので
 * 書き換えれば復号そのものが失敗するが、**それは復号を試したあとの話**。
 * 書かれた値をそのまま信じると、試す前の段階で次の 2 つが起きる。
 *
 *   - blockBytes を巨大にされると、その大きさぶんを一度に読み込んでタブが落ちる
 *   - iterations を巨大にされると、鍵の引き伸ばしで何分も固まる
 *
 * どちらも「壊れたファイルを選んでしまった」だけでも起こりうる。
 * 常識的な上限を超えていたら、読む前に断る。
 */
const MAX_BLOCK_BYTES = 64 * 1024 * 1024
const MAX_ITERATIONS = 5_000_000

interface Header {
  /**
   * 形式の版。
   *
   * 2 以降は **ヘッダ自身を認証している**（AES-GCM の additionalData に
   * ヘッダのバイト列を渡す）。1（または未記載）は認証していない古い形式で、
   * 読むときだけ後方互換のために受け入れる。書くのは常に 2。
   */
  v?: number
  /** 鍵の作り方。将来変えるときのために記録する。 */
  kdf: 'PBKDF2-SHA256'
  iterations: number
  /** base64。 */
  salt: string
  /** base64。 */
  noncePrefix: string
  blockBytes: number
  /** 平文の大きさ。復元後に検算する。 */
  plainBytes: number
}

/** パスコードが違う（または中身が書き換えられている）。 */
export class PasscodeError extends Error {
  override readonly name = 'PasscodeError'
}

// ---------------------------------------------------------------------------
// 補助
// ---------------------------------------------------------------------------

function toBase64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!)
  return btoa(out)
}

/*
 * 戻り値の型を Uint8Array<ArrayBuffer> に固定する。
 *
 * 型を緩めると WebCrypto へ渡せない。SharedArrayBuffer に載った配列は
 * 受け付けられないため（クロスオリジン分離を有効にすると実際に起こりうる）、
 * 型のうえでも区別されている。
 */
function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text)
  const bytes = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

function subtle(): SubtleCrypto {
  const c = globalThis.crypto
  if (!c?.subtle) {
    throw new Error(
      'この環境では暗号化できません（WebCrypto が使えません）。' +
        'パスコードなしのバックアップをお使いください。',
    )
  }
  return c.subtle
}

/** 区画番号から nonce を組む。番号は 4 バイトの big endian。 */
function nonceOf(prefix: Uint8Array, index: number): Uint8Array<ArrayBuffer> {
  const buffer = new ArrayBuffer(NONCE_BYTES)
  const nonce = new Uint8Array(buffer)
  nonce.set(prefix.subarray(0, NONCE_PREFIX_BYTES), 0)
  new DataView(buffer).setUint32(NONCE_PREFIX_BYTES, index, false)
  return nonce
}

async function deriveKey(
  passcode: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<CryptoKey> {
  const material = await subtle().importKey(
    'raw',
    new TextEncoder().encode(passcode),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return subtle().deriveKey(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

/** パスコードとして受け付けるか。短すぎるものは守れない。 */
export function validatePasscode(passcode: string): string | null {
  if (passcode.length < 6) return 'パスコードは 6 文字以上にしてください'
  if (passcode.length > 128) return 'パスコードが長すぎます'
  /*
   * 空白だけ、同じ文字の繰り返しは弾く。
   * 総当たりで即座に破られるものを「設定できた」と思わせない。
   */
  if (!passcode.trim()) return 'パスコードを入力してください'
  if (new Set(passcode).size === 1) return '同じ文字の繰り返しは使えません'
  return null
}

// ---------------------------------------------------------------------------
// 暗号化
// ---------------------------------------------------------------------------

/**
 * Blob をパスコードで暗号化する。
 *
 * 出力は「印 ＋ ヘッダ ＋ 区画の並び」。ヘッダは平文（塩と nonce は
 * 秘密ではない）。復号にはパスコードが必要。
 */
export async function encryptBlob(
  plain: Blob,
  passcode: string,
  onProgress?: (done: number, total: number) => void,
): Promise<Blob> {
  const problem = validatePasscode(passcode)
  if (problem) throw new Error(problem)

  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(SALT_BYTES)))
  const noncePrefix = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(NONCE_PREFIX_BYTES)))
  const key = await deriveKey(passcode, salt, PBKDF2_ITERATIONS)

  const header: Header = {
    v: 2,
    kdf: 'PBKDF2-SHA256',
    iterations: PBKDF2_ITERATIONS,
    salt: toBase64(salt),
    noncePrefix: toBase64(noncePrefix),
    blockBytes: BLOCK_BYTES,
    plainBytes: plain.size,
  }
  const headerBytes = new TextEncoder().encode(JSON.stringify(header))
  const headerLength = new Uint8Array(4)
  new DataView(headerLength.buffer).setUint32(0, headerBytes.length, true)

  const parts: BlobPart[] = [MAGIC_BYTES, headerLength, headerBytes]

  const blockCount = Math.max(1, Math.ceil(plain.size / BLOCK_BYTES))
  onProgress?.(0, blockCount)

  for (let index = 0; index < blockCount; index++) {
    const start = index * BLOCK_BYTES
    const slice = plain.slice(start, start + BLOCK_BYTES)
    const bytes = await slice.arrayBuffer()
    const sealed = await subtle().encrypt(
      /*
       * **ヘッダを additionalData として認証する。**
       *
       * ヘッダは平文で置くしかない（鍵を作るのに必要な salt が入っている）。
       * 認証していなかったため、置き場所で 1 バイト書き換えるだけで
       * plainBytes を 0 にでき、**末尾の区画を削っても検出できなかった**
       * （実測: 9,437,184 バイトの平文が 8,388,608 バイトになって「成功」した）。
       * 復元側は正常な ZIP として扱い、末尾の会議が丸ごと欠けたまま
       * 「N 件を復元しました」と表示する。
       *
       * 暗号化を用意した理由が「外に出したファイルは誰も守らない」＝
       * 置き場所を信用しない前提なので、その前提と噛み合っていなかった。
       * AAD なら追加費用ゼロで plainBytes・blockBytes・iterations・salt・
       * noncePrefix がまとめて認証され、書き換えれば復号自体が失敗する。
       */
      { name: 'AES-GCM', iv: nonceOf(noncePrefix, index), additionalData: headerBytes },
      key,
      bytes,
    )
    /*
     * **区画ごとに Blob へ移す。** ArrayBuffer のまま貯めると、
     * このモジュールの冒頭が約束している「メモリに載るのは常に 1 区画ぶんだけ」が
     * 成り立たない。実測で 128MiB の入力に対し保持量が区画数に比例して増え、
     * 最後は平文と同じ量を握ったままだった（0.5 → 36.5 → 68.5 → 100.5 → 132.5 MiB）。
     * Blob なら実体はヒープ外へ逃げる。末尾の new Blob(parts) も、部品が Blob なら
     * バイトを写さず参照を並べるだけになるので、そこでの山も消える。
     */
    parts.push(new Blob([sealed]))
    onProgress?.(index + 1, blockCount)
  }

  return new Blob(parts, { type: 'application/octet-stream' })
}

// ---------------------------------------------------------------------------
// 復号
// ---------------------------------------------------------------------------

/** 暗号化されたバックアップか。先頭の印だけを見る。 */
export async function looksEncrypted(blob: Blob): Promise<boolean> {
  if (blob.size < MAGIC_BYTES.length) return false
  const head = new Uint8Array(await blob.slice(0, MAGIC_BYTES.length).arrayBuffer())
  for (let i = 0; i < MAGIC_BYTES.length; i++) {
    if (head[i] !== MAGIC_BYTES[i]) return false
  }
  return true
}

async function readHeader(
  blob: Blob,
): Promise<{ header: Header; dataStart: number; headerBytes: Uint8Array }> {
  const lengthAt = MAGIC_BYTES.length
  const lengthBytes = await blob.slice(lengthAt, lengthAt + 4).arrayBuffer()
  if (lengthBytes.byteLength < 4) throw new Error('バックアップの先頭が壊れています')
  const headerLength = new DataView(lengthBytes).getUint32(0, true)

  // 常識的な上限。壊れた値で巨大な読み出しをしない
  if (headerLength === 0 || headerLength > 4096) {
    throw new Error('バックアップの先頭が壊れています')
  }

  const start = lengthAt + 4
  const headerRaw = new Uint8Array(await blob.slice(start, start + headerLength).arrayBuffer())
  const headerText = new TextDecoder().decode(headerRaw)
  let header: Header
  try {
    header = JSON.parse(headerText) as Header
  } catch {
    throw new Error('バックアップの先頭が壊れています')
  }
  if (header.kdf !== 'PBKDF2-SHA256' || !header.salt || !header.noncePrefix) {
    throw new Error('このバックアップの暗号化方式には対応していません')
  }

  /*
   * salt / noncePrefix が base64 として解けるかを、ここで確かめる。
   *
   * 真偽だけを見ていたので、1 バイト化けたファイルでは復号の途中で
   * atob が投げ、**英語の DOMException がそのまま利用者の通知に出ていた**
   * （InvalidCharacterError: The string to be decoded is not correctly encoded）。
   * この歯止めが約束しているのは「読む前に日本語で断る」ことなので、
   * それに揃える。長さの下限も見る（短すぎる salt は総当たりを楽にする）。
   */
  try {
    if (fromBase64(header.salt).length < 8) throw new Error('salt が短すぎます')
    if (fromBase64(header.noncePrefix).length < NONCE_PREFIX_BYTES) {
      throw new Error('noncePrefix が短すぎます')
    }
  } catch {
    throw new Error('バックアップの先頭が壊れています')
  }

  // ヘッダは認証されていないので、値を信じる前に歯止めを掛ける
  const badBlock =
    header.blockBytes !== undefined &&
    (!Number.isFinite(header.blockBytes) ||
      header.blockBytes < 0 ||
      header.blockBytes > MAX_BLOCK_BYTES)
  const badIterations =
    header.iterations !== undefined &&
    // 整数性も見る。0.5 を渡すと WebCrypto が英語の OperationError を投げる
    (!Number.isInteger(header.iterations) ||
      header.iterations < 0 ||
      header.iterations > MAX_ITERATIONS)
  if (badBlock || badIterations) {
    throw new Error('バックアップの先頭が壊れています')
  }

  return { header, dataStart: start + headerLength, headerBytes: headerRaw }
}

/**
 * 暗号化されたバックアップを復号する。
 *
 * パスコードが違えば最初の区画で認証に失敗する（総当たりを楽にしないため、
 * どこで失敗したかは伝えない）。
 */
export async function decryptBlob(
  container: Blob,
  passcode: string,
  onProgress?: (done: number, total: number) => void,
): Promise<Blob> {
  if (!(await looksEncrypted(container))) {
    throw new Error('暗号化されたバックアップではありません')
  }
  const { header, dataStart, headerBytes } = await readHeader(container)
  /** 版 2 以降はヘッダを認証している。古いファイルは渡さない（開けなくなる）。 */
  const aad = (header.v ?? 1) >= 2 ? headerBytes : undefined
  const salt = fromBase64(header.salt)
  const noncePrefix = fromBase64(header.noncePrefix)
  const blockBytes = header.blockBytes > 0 ? header.blockBytes : BLOCK_BYTES
  const sealedBlockBytes = blockBytes + TAG_BYTES

  const key = await deriveKey(passcode, salt, header.iterations || PBKDF2_ITERATIONS)

  const total = container.size - dataStart
  const blockCount = Math.max(1, Math.ceil(total / sealedBlockBytes))
  const parts: BlobPart[] = []
  onProgress?.(0, blockCount)

  for (let index = 0; index < blockCount; index++) {
    const start = dataStart + index * sealedBlockBytes
    const slice = container.slice(start, start + sealedBlockBytes)
    if (slice.size === 0) break
    const bytes = await slice.arrayBuffer()
    let opened: ArrayBuffer
    try {
      opened = await subtle().decrypt(
        {
          name: 'AES-GCM',
          iv: nonceOf(noncePrefix, index),
          /*
           * 版 2 以降だけヘッダを認証する。版が無い古いファイルは
           * AAD なしで封をしてあるので、渡すと開けなくなる。
           * 古いファイルを読めなくする方が害が大きいので受け入れる
           * （そちらは従来どおり plainBytes の検算だけが頼り）。
           */
          ...(aad ? { additionalData: aad } : {}),
        },
        key,
        bytes,
      )
    } catch {
      /*
       * 鍵が違う場合と中身が書き換えられた場合を区別しない
       * （AES-GCM の失敗はどちらも同じ形で返る）。
       * 「パスコードが違うのか壊れているのか」を利用者に選ばせるより、
       * 起こりうる方（打ち間違い）を先に伝える。
       */
      throw new PasscodeError(
        'パスコードが違います（または、このバックアップは壊れています）。',
      )
    }
    // 暗号化側と同じ理由でここも Blob へ移す（復号は展開後の全体を握るので更に重い）
    parts.push(new Blob([opened]))
    onProgress?.(index + 1, blockCount)
  }

  const plain = new Blob(parts)

  /*
   * 大きさを検算する。
   *
   * 各区画は認証済みなので中身の改変は検出できるが、**末尾の区画を丸ごと
   * 削られた場合**は検出できない（残りが正しく復号できてしまう）。
   * ヘッダに書いた平文の大きさと比べれば、それも捕まえられる。
   */
  if (header.plainBytes > 0 && plain.size !== header.plainBytes) {
    throw new Error(
      `バックアップが途中で切れています（${plain.size} / ${header.plainBytes} バイト）。`,
    )
  }
  return plain
}
