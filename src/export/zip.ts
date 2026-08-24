/**
 * 最小限の ZIP 書き出し。
 *
 * .docx は zip の中に XML を並べたものなので、これがあれば
 * 外部ライブラリを足さずに Word 文書を作れる。
 *
 * 圧縮はしない（格納のみ）。理由は 2 つ。
 *   - 議事録は数十KBで、圧縮しても体感は変わらない
 *   - 圧縮を自前で実装すると、壊れたファイルを作ったときの調査が難しい。
 *     格納なら中身をそのまま目で追える
 *
 * 仕様: PKWARE APPNOTE の Local file header / Central directory / EOCD。
 * UTF-8 のファイル名を使うため、汎用フラグの bit 11 を立てる。
 */

export interface ZipEntry {
  /** zip 内のパス。区切りは / 固定。 */
  path: string
  content: string | Uint8Array
}

/**
 * バックアップ用のエントリ。中身に Blob を許す。
 *
 * 音声は数百MBになるので、Uint8Array で受けると全部が JS ヒープに載る。
 * Blob なら実体はヒープ外に置かれ、CRC を計算する 1 件ぶんだけが載る。
 */
export interface ZipBlobEntry {
  path: string
  content: string | Uint8Array | Blob
}

/**
 * zip の 32bit の上限。
 *
 * ZIP64 には対応しない（実装が増えるだけで、この用途では届かない）。
 * 超える場合は途中で気付けるよう、作る前に失敗させる。
 */
const MAX_ZIP_BYTES = 0xffffffff

/**
 * zip に入れられるエントリの数。
 *
 * 末尾の目録（EOCD）は件数を 16bit で持つ。超えると桁が落ちて、
 * **作るときは成功したように見えるのに、読むときに手前で打ち切られる**。
 * 復元して初めて会議が消えていると分かる、最も気付きにくい壊れ方になる。
 *
 * バイト数の上限では捕まらない。音声の断片は 1 つが数十KBなので、
 * 5 秒ごとの断片なら 65,535 件は約 91 時間ぶん（約 2.6GB）で、
 * 4GB に届く前にこちらへ当たる。
 *
 * ZIP64 には対応しない（実装が増える）。作る前に失敗させる。
 */
export const MAX_ZIP_ENTRIES = 0xffff

// ---------------------------------------------------------------------------
// CRC32
// ---------------------------------------------------------------------------

let crcTable: Uint32Array | undefined

function getCrcTable(): Uint32Array {
  if (crcTable) return crcTable
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  crcTable = table
  return table
}

function crc32(bytes: Uint8Array): number {
  const table = getCrcTable()
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc >>> 8) ^ table[(crc ^ bytes[i]!) & 0xff]!
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** 中身を読まずに CRC を求められないため、切れ切れに読んで積み上げる。 */
async function crc32OfBlob(blob: Blob): Promise<number> {
  const table = getCrcTable()
  const SLICE = 1 << 20 // 1MB ずつ
  let crc = 0xffffffff
  for (let start = 0; start < blob.size; start += SLICE) {
    const bytes = new Uint8Array(await blob.slice(start, start + SLICE).arrayBuffer())
    for (let i = 0; i < bytes.length; i++) {
      crc = (crc >>> 8) ^ table[(crc ^ bytes[i]!) & 0xff]!
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

// ---------------------------------------------------------------------------
// 組み立て
// ---------------------------------------------------------------------------

const encoder = new TextEncoder()

/**
 * 中身をバイト列にそろえる。
 *
 * 渡された Uint8Array は複写する。SharedArrayBuffer に載った配列は
 * Blob に渡せず（クロスオリジン分離を有効にすると実際に起こりうる）、
 * 型のうえでも区別されるため。
 */
function toBytes(content: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof content === 'string') return encoder.encode(content)
  const copy = new Uint8Array(content.byteLength)
  copy.set(content)
  return copy
}

/** 数値を little endian で書き込む。 */
function writeUint32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value >>> 0, true)
}

function writeUint16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value & 0xffff, true)
}

/**
 * エントリを 1 本の zip にまとめる。
 *
 * 日時は「1980-01-01 00:00」で固定する。同じ内容から同じバイト列が
 * できるほうが、生成物の比較や調査がしやすい。議事録の日時は
 * 中身とファイル名に入っているので、zip の日時に情報はない。
 */
export function buildZip(entries: readonly ZipEntry[]): Blob {
  return assemble(
    entries.map((entry) => {
      const data = toBytes(entry.content)
      return { nameBytes: encoder.encode(entry.path), data, size: data.length, crc: crc32(data) }
    }),
  )
}

/**
 * Blob を含むエントリから zip を作る（バックアップ用）。
 *
 * CRC の計算のために 1 件ずつ読むが、**読んだバイト列は保持しない**。
 * zip 本体には Blob の参照をそのまま並べるので、数百MBのバックアップでも
 * JS ヒープに載るのは 1MB ずつになる。
 */
export async function buildZipFromBlobs(entries: readonly ZipBlobEntry[]): Promise<Blob> {
  const files: ZipFile[] = []
  let total = 0

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.path)
    if (entry.content instanceof Blob) {
      const crc = await crc32OfBlob(entry.content)
      files.push({ nameBytes, data: entry.content, size: entry.content.size, crc })
      total += entry.content.size
    } else {
      const data = toBytes(entry.content)
      files.push({ nameBytes, data, size: data.length, crc: crc32(data) })
      total += data.length
    }
    total += 30 + 46 + nameBytes.length * 2

    if (total > MAX_ZIP_BYTES) {
      throw new Error(
        'バックアップが大きすぎます（4GB まで）。古い会議を削除するか、分けて書き出してください。',
      )
    }
    /*
     * 件数も途中で見る。assemble でも必ず弾くが、そこまで進むと
     * 数百MB ぶんの CRC を計算し終えてから失敗することになる。
     */
    if (files.length > MAX_ZIP_ENTRIES) {
      throw new Error(
        `バックアップに入れるファイルが多すぎます（上限 ${MAX_ZIP_ENTRIES} 件）。` +
          '古い会議を削除するか、音声の自動削除を有効にしてから、もう一度お試しください。',
      )
    }
  }

  return assemble(files)
}

interface ZipFile {
  nameBytes: Uint8Array
  data: BlobPart
  size: number
  crc: number
}

function assemble(files: readonly ZipFile[]): Blob {
  /*
   * 件数の歯止めはここに置く。EOCD を書くのはこの関数だけなので、
   * 呼び出し側がどれだけ増えても素通りしない。
   */
  if (files.length > MAX_ZIP_ENTRIES) {
    throw new Error(
      `ファイルの数が多すぎます（${files.length} 件 / 上限 ${MAX_ZIP_ENTRIES} 件）。` +
        '古い会議を削除するか、音声の自動削除を有効にしてから、もう一度お試しください。',
    )
  }

  const LOCAL_HEADER = 30
  const CENTRAL_HEADER = 46
  const EOCD = 22

  const parts: BlobPart[] = []
  const central: Uint8Array<ArrayBuffer>[] = []
  let offset = 0

  for (const file of files) {
    const header = new Uint8Array(LOCAL_HEADER + file.nameBytes.length)
    const view = new DataView(header.buffer)
    writeUint32(view, 0, 0x04034b50) // ローカルヘッダの署名
    writeUint16(view, 4, 20) // 展開に必要なバージョン (2.0)
    writeUint16(view, 6, 0x0800) // 汎用フラグ: ファイル名は UTF-8
    writeUint16(view, 8, 0) // 圧縮方法: 格納
    writeUint16(view, 10, 0) // 時刻
    writeUint16(view, 12, 0x0021) // 日付 (1980-01-01)
    writeUint32(view, 14, file.crc)
    writeUint32(view, 18, file.size) // 圧縮後サイズ
    writeUint32(view, 22, file.size) // 元のサイズ
    writeUint16(view, 26, file.nameBytes.length)
    writeUint16(view, 28, 0) // 拡張フィールド長
    header.set(file.nameBytes, LOCAL_HEADER)

    parts.push(header, file.data)

    const entry = new Uint8Array(CENTRAL_HEADER + file.nameBytes.length)
    const entryView = new DataView(entry.buffer)
    writeUint32(entryView, 0, 0x02014b50) // 中央ディレクトリの署名
    writeUint16(entryView, 4, 20) // 作成バージョン
    writeUint16(entryView, 6, 20) // 展開に必要なバージョン
    writeUint16(entryView, 8, 0x0800)
    writeUint16(entryView, 10, 0)
    writeUint16(entryView, 12, 0)
    writeUint16(entryView, 14, 0x0021)
    writeUint32(entryView, 16, file.crc)
    writeUint32(entryView, 20, file.size)
    writeUint32(entryView, 24, file.size)
    writeUint16(entryView, 28, file.nameBytes.length)
    writeUint16(entryView, 30, 0) // 拡張フィールド長
    writeUint16(entryView, 32, 0) // コメント長
    writeUint16(entryView, 34, 0) // ディスク番号
    writeUint16(entryView, 36, 0) // 内部属性
    writeUint32(entryView, 38, 0) // 外部属性
    writeUint32(entryView, 42, offset) // ローカルヘッダの位置
    entry.set(file.nameBytes, CENTRAL_HEADER)
    central.push(entry)

    offset += header.length + file.size
  }

  const centralSize = central.reduce((sum, entry) => sum + entry.length, 0)
  const end = new Uint8Array(EOCD)
  const endView = new DataView(end.buffer)
  writeUint32(endView, 0, 0x06054b50) // EOCD の署名
  writeUint16(endView, 4, 0) // ディスク番号
  writeUint16(endView, 6, 0) // 中央ディレクトリの開始ディスク
  writeUint16(endView, 8, files.length)
  writeUint16(endView, 10, files.length)
  writeUint32(endView, 12, centralSize)
  writeUint32(endView, 16, offset)
  writeUint16(endView, 20, 0) // コメント長

  return new Blob([...parts, ...central, end], { type: 'application/zip' })
}
