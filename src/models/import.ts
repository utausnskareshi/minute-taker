/**
 * モデルをファイルから読み込む経路（完全エアギャップ運用）。
 *
 * PC でモデルをダウンロードして端末へ転送し、ここから取り込めば、
 * アプリは一度も外部へ通信しない。社内規定で端末の通信を制限している
 * 場合や、機内モードのまま用意したい場合のための経路。
 *
 * 取り込み先は通常のダウンロードと同じ保管庫・同じキーなので、
 * どちらの経路で用意しても推論側は違いを知らない。
 */

import { createLogger } from '../core/logger'
import { fileUrl, filesFor, type ModelFile, type ModelSpec } from './catalog'
import { ortAssets } from './runtime'
import { clearSegments, putFile } from './store'

const log = createLogger('models')

export interface ImportResult {
  /** 取り込めたファイル名。 */
  stored: string[]
  /** このモデルに関係がないため無視した名前。 */
  ignored: string[]
  failed: { name: string; message: string }[]
}

interface Candidate {
  url: string
  bytes?: number
}

/**
 * 受け入れるファイル名の一覧を作る。
 *
 * 精度は q8 / fp16 の両方を受け入れる。どちらで動かすかは端末で決まるが、
 * 「PC で両方落としてきた」場合に片方を弾く理由はない。
 */
async function acceptedFiles(
  spec: ModelSpec,
): Promise<{ map: Map<string, Candidate>; unverifiable: Set<string> }> {
  const map = new Map<string, Candidate>()
  /** サイズが分からないため受け入れられないファイル名（推論エンジンのみ）。 */
  const unverifiable = new Set<string>()

  const add = (file: ModelFile) => {
    const name = file.path.split('/').pop()
    if (name) map.set(name, { url: fileUrl(spec, file.path), bytes: file.bytes })
  }
  for (const file of filesFor(spec, 'q8')) add(file)
  for (const file of filesFor(spec, 'fp16')) add(file)

  /*
   * 推論エンジンは「この端末で使う組」だけを受け入れる。
   * 別の組（Safari 用と Chrome 用の入れ違い）を保管しても使われず、
   * 容量だけ食って「準備済みのはずなのに動かない」の原因になる。
   */
  for (const asset of await ortAssets()) {
    const name = asset.url.split('/').pop()
    if (!name) continue
    /*
     * **サイズが分からない推論エンジンは受け入れない。**
     *
     * asset.bytes は ort/manifest.json 由来で、読めなかったときだけ undefined に
     * なる（この表はアプリと同じ場所から配るのでプリキャッシュされており、
     * 通常は読める。落ちるのは表を持たない古い Service Worker が
     * 制御している端末で、かつオフラインのときだけ）。
     *
     * そのまま受け入れると、取り込みのシートが「サイズが一致しないものは
     * 受け付けません」と断言しているのに、推論エンジンだけ素通しになる。
     * checkEngine もサイズを見る作りにしたが、期待値が無ければ存在だけの
     * 判定に落ちるので、途中で切れた wasm が「準備済み」として残り、
     * 文字起こしを始めた時点で分かりにくい失敗になる。
     * モデル本体は catalog.ts が定数でサイズを持つので影響しない。
     */
    if (asset.bytes === undefined) {
      unverifiable.add(name)
      continue
    }
    map.set(name, { url: asset.url, bytes: asset.bytes })
  }

  return { map, unverifiable }
}

/**
 * 選ばれたファイルを保管庫へ入れる。
 *
 * サイズが期待と違うものは受け入れない。取り込みは通信より雑に
 * 間違いが起きる（別のモデルのファイル、途中で切れた転送）ので、
 * ここで弾かないと原因不明の推論失敗になる。
 */
export async function importModelFiles(files: File[], spec: ModelSpec): Promise<ImportResult> {
  const { map: accepted, unverifiable } = await acceptedFiles(spec)
  const result: ImportResult = { stored: [], ignored: [], failed: [] }

  for (const file of files) {
    const candidate = accepted.get(file.name)
    if (!candidate) {
      if (unverifiable.has(file.name)) {
        result.failed.push({
          name: file.name,
          message:
            '推論エンジンのサイズ表を読めないため、このファイルは検証できません。' +
            '一度オンラインでアプリを開き直してからお試しください。',
        })
      } else {
        result.ignored.push(file.name)
      }
      continue
    }

    if (candidate.bytes !== undefined && file.size !== candidate.bytes) {
      result.failed.push({
        name: file.name,
        message: `サイズが違います（期待 ${candidate.bytes} / 実際 ${file.size}）`,
      })
      continue
    }

    try {
      await putFile(candidate.url, file, {
        ...(candidate.bytes === undefined ? {} : { expectedBytes: candidate.bytes }),
        contentType: file.type || 'application/octet-stream',
      })
      /*
       * 同じファイルの途中データを捨てる。
       *
       * ダウンロードを途中で止めてから、その続きをファイルで取り込んだ場合に
       * 区分が残る。ダウンロード側は完成品があれば即座に戻るので（download.ts の
       * fetchOne の 1 段目）、以後この区分を掃除する経路が無い。
       * 容量表示に「取得途中」として残り続け、実際に容量も食う。
       */
      await clearSegments(candidate.url)
      result.stored.push(file.name)
    } catch (err) {
      result.failed.push({
        name: file.name,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  log.info('モデルをファイルから取り込みました', {
    id: spec.id,
    stored: result.stored.length,
    ignored: result.ignored.length,
    failed: result.failed.length,
  })
  return result
}

/** 取り込み手順の案内に使う、必要なファイル名の一覧。 */
export async function requiredFileNames(spec: ModelSpec, precision: 'q8' | 'fp16'): Promise<string[]> {
  const engine = await ortAssets()
  return [
    ...filesFor(spec, precision)
      .filter((f) => !f.optional)
      .map((f) => f.path.split('/').pop() ?? f.path),
    ...engine.map((a) => a.url.split('/').pop() ?? ''),
  ].filter(Boolean)
}
