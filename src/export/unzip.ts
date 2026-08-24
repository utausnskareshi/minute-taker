/**
 * 最小限の ZIP 読み込み（バックアップの復元用）。
 *
 * 中央ディレクトリを読んで、各エントリを Blob として取り出す。
 * **全体をメモリに読まない。** バックアップは数百MBになりうるので、
 * Blob.slice で必要なところだけ切り出す（実体はヒープ外に残る）。
 *
 * 対応する圧縮方法は 2 つ。
 *   - 格納（0）… このアプリが作るバックアップ
 *   - deflate（8）… 利用者が解凍して再圧縮した場合。
 *     DecompressionStream に任せるので自前の実装は持たない
 *
 * それ以外（暗号化など）は、何が起きたか分かる文言で失敗させる。
 * 「壊れています」だけでは、利用者は打つ手が無い。
 */

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_HEADER_MIN = 30

/** EOCD を探す範囲。コメントは最大 64KB なので、末尾から少し余裕を見る。 */
const EOCD_SEARCH_BYTES = 66_000

export interface ZipFileEntry {
  path: string
  /** 展開後のサイズ。 */
  size: number
  /** 中身を取り出す。呼ぶまで読まない。 */
  blob: () => Promise<Blob>
  text: () => Promise<string>
}

export interface ZipArchive {
  entries: ZipFileEntry[]
  find: (path: string) => ZipFileEntry | undefined
}

const decoder = new TextDecoder()

async function view(blob: Blob, start: number, length: number): Promise<DataView> {
  const slice = blob.slice(start, start + length)
  return new DataView(await slice.arrayBuffer())
}

/**
 * 末尾から EOCD（中央ディレクトリの場所を書いた印）を探す。
 *
 * 署名の 4 バイトを後ろから走査する。zip のコメントに同じ 4 バイトが
 * 入りうるので、**最も後ろにあるもの**を採る。
 */
async function findEocd(blob: Blob): Promise<{ offset: number; count: number; start: number }> {
  const length = Math.min(EOCD_SEARCH_BYTES, blob.size)
  const tail = new DataView(await blob.slice(blob.size - length).arrayBuffer())

  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) !== EOCD_SIGNATURE) continue
    const count = tail.getUint16(i + 10, true)
    const start = tail.getUint32(i + 16, true)
    return { offset: blob.size - length + i, count, start }
  }
  throw new Error('ZIP ファイルとして読めませんでした（末尾の目録が見つかりません）')
}

/** 中身を展開する。格納ならそのまま、deflate なら DecompressionStream に任せる。 */
async function inflate(slice: Blob, method: number, path: string): Promise<Blob> {
  if (method === 0) return slice
  if (method === 8) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error(
        `${path} は圧縮されていますが、このブラウザでは展開できません。` +
          'アプリが作ったバックアップ（圧縮していないもの）をそのままお選びください。',
      )
    }
    const stream = slice.stream().pipeThrough(new DecompressionStream('deflate-raw'))
    return await new Response(stream).blob()
  }
  throw new Error(
    `${path} の圧縮方法（${method}）には対応していません。` +
      '暗号化された ZIP や、対応していない形式で圧縮されたものは読めません。',
  )
}

/**
 * zip を開く。中身はまだ読まない。
 *
 * 目録（中央ディレクトリ）だけを読むので、数百MBのファイルでも即座に開く。
 */
export async function openZip(blob: Blob): Promise<ZipArchive> {
  const eocd = await findEocd(blob)
  const entries: ZipFileEntry[] = []

  let cursor = eocd.start
  for (let i = 0; i < eocd.count; i++) {
    const head = await view(blob, cursor, 46)
    if (head.byteLength < 46 || head.getUint32(0, true) !== CENTRAL_SIGNATURE) {
      throw new Error('ZIP の目録が壊れています')
    }
    const method = head.getUint16(10, true)
    const compressedSize = head.getUint32(20, true)
    const size = head.getUint32(24, true)
    const nameLength = head.getUint16(28, true)
    const extraLength = head.getUint16(30, true)
    const commentLength = head.getUint16(32, true)
    const localOffset = head.getUint32(42, true)

    const nameBytes = await blob.slice(cursor + 46, cursor + 46 + nameLength).arrayBuffer()
    const path = decoder.decode(nameBytes)
    cursor += 46 + nameLength + extraLength + commentLength

    // ディレクトリの項目は取り出す中身が無い
    if (path.endsWith('/')) continue

    const read = async (): Promise<Blob> => {
      /*
       * ローカルヘッダのファイル名長と拡張フィールド長は、目録の値と
       * 一致しないことがある（作った道具によって拡張フィールドが違う）。
       * データの開始位置はローカルヘッダから読み直す。
       */
      const local = await view(blob, localOffset, LOCAL_HEADER_MIN)
      const localNameLength = local.getUint16(26, true)
      const localExtraLength = local.getUint16(28, true)
      const dataStart = localOffset + LOCAL_HEADER_MIN + localNameLength + localExtraLength
      const slice = blob.slice(dataStart, dataStart + compressedSize)
      return inflate(slice, method, path)
    }

    entries.push({
      path,
      size,
      blob: read,
      text: async () => await (await read()).text(),
    })
  }

  return {
    entries,
    find: (path: string) => entries.find((entry) => entry.path === path),
  }
}
