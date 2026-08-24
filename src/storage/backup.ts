/**
 * バックアップと復元。
 *
 * このアプリのデータは端末の中だけにある。同期もアカウントも持たない方針なので、
 * **端末が壊れたら会議が消える。** 書き出しはそこを埋めるための最後の砦で、
 * 「音声（そのまま）」や「議事録」の書き出しとは役割が違う
 * （あちらは人に渡すためのもので、戻せない）。
 *
 * ## 形式
 *
 * ZIP の中に次を並べる。圧縮はしない（格納のみ）。
 *
 *   manifest.json          … 版・作成時刻・件数
 *   README.txt             … 中身の説明（人が読む）
 *   meetings/<id>.json     … 会議レコード ＋ 音声の並び方
 *   audio/<id>/<n>.bin     … 音声の断片（録音時のまま）
 *   glossary.json          … 用語集
 *   settings.json          … 設定
 *
 * 会議ごとに 1 ファイルにするのは、1 件が壊れても他が読めるようにするため。
 * 巨大な 1 枚の JSON にすると、末尾が欠けただけで全部が失われる。
 *
 * ## 音声はそのまま入れる
 *
 * 変換しない。WAV へ直すと容量が数倍になり、元の音質も戻せない。
 * 断片（チャンク）の切れ目もそのまま保つ。**録音時の並びを崩すと
 * 音声として再生できなくなる**ため、順番と part を必ず一緒に記録する。
 *
 * ## モデルは入れない
 *
 * 数百MBあり、配布元から取り直せる。バックアップに含めると
 * 「会議 5 分ぶんのバックアップが 300MB」になる。
 */

import { createLogger } from '../core/logger'
import { fileStamp } from '../core/format'
import type { AudioChunk, Meeting, Settings } from '../core/types'
import { DEFAULT_SETTINGS } from '../core/types'
import { buildZipFromBlobs, MAX_ZIP_ENTRIES, type ZipBlobEntry } from '../export/zip'
import { openZip, type ZipArchive } from '../export/unzip'
import { decryptBlob, encryptBlob, looksEncrypted } from './crypto'
import { req, STORE, write } from './db'
import { chunkRange, getChunks, getMeeting, listMeetings } from './meetings'
import { loadGlossary, loadGlossaryOrThrow, saveGlossary } from './glossary'
import { loadSettings, saveSettings } from './settings'
import type { GlossaryEntry } from './glossary'

const log = createLogger('backup')

/** 読み書きできる形式の版。上げたら復元側で必ず分岐を書く。 */
const FORMAT_VERSION = 1

interface Manifest {
  app: 'minute-taker'
  formatVersion: number
  createdAt: number
  appVersion: string
  meetingCount: number
  audioBytes: number
}

/** 会議 1 件ぶんの保存内容。 */
interface MeetingFile {
  meeting: Meeting
  /** 音声の断片。file は zip 内のパス。 */
  chunks: { seq: number; part: number; atMs: number; bytes: number; file: string }[]
}

// ---------------------------------------------------------------------------
// 書き出し
// ---------------------------------------------------------------------------

export interface BackupResult {
  blob: Blob
  fileName: string
  meetingCount: number
  audioBytes: number
  /** パスコードで暗号化したか。 */
  encrypted: boolean
}

/**
 * ファイル名に使える形にする。
 *
 * 会議 ID は自前で作っているので通常は安全だが、取り込んだデータや
 * 手で直したものが混ざる余地はある。zip の中でパスとして解釈される文字
 * （/ と ..）を必ず落とす。
 */
function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'meeting'
}

const README = `Minute Taker のバックアップ

この ZIP には、この端末に保存されていた会議のデータが入っています。

  manifest.json        バックアップの版と作成時刻
  meetings/*.json      会議の記録（題名・打刻・文字起こし・話者・まとめ）
  audio/<会議 ID>/*.bin 録音した音声の断片
  glossary.json        用語集
  settings.json        設定

## 戻し方

Minute Taker を開いて、設定 →「バックアップから復元」でこの ZIP を選んでください。

## 音声について

audio の .bin は録音したときのままの断片です。1 つずつでは再生できません
（2 つめ以降にファイルの先頭情報が無いため）。同じ会議のものを番号の順に
つなげると 1 本の音声になります。アプリで復元すればその作業は不要です。

## 注意

この ZIP を展開して圧縮し直すと、復元できないことがあります。
そのまま保管してください。
`

/**
 * すべての会議・用語集・設定を 1 本の ZIP にまとめる。
 *
 * 音声は Blob のまま渡す（実体は JS ヒープに載らない）。
 * 進捗は会議単位で報告する。件数が多いと数十秒かかる。
 */
export async function createBackup(
  onProgress?: (done: number, total: number) => void,
  /**
   * 設定すると、書き出したファイルをこのパスコードで暗号化する。
   *
   * バックアップはクラウドや共有フォルダに置かれることが多い。端末の中は
   * OS が守るが、**外に出したファイルは誰も守らない**。会議には人事や取引の
   * 話が入るので、任意で塞げるようにしてある。
   */
  passcode?: string,
): Promise<BackupResult> {
  const list = await listMeetings()
  const entries: ZipBlobEntry[] = []
  let audioBytes = 0

  onProgress?.(0, list.length)

  for (const [index, item] of list.entries()) {
    const meeting = await getMeeting(item.id)
    if (!meeting) continue

    const dir = `audio/${safeId(meeting.id)}`
    const chunks: MeetingFile['chunks'] = []

    for (const chunk of await getChunks(meeting.id)) {
      const file = `${dir}/${chunk.seq}.bin`
      entries.push({ path: file, content: chunk.blob })
      chunks.push({
        seq: chunk.seq,
        part: chunk.part ?? 0,
        atMs: chunk.atMs,
        bytes: chunk.bytes,
        file,
      })
      audioBytes += chunk.bytes
    }

    const payload: MeetingFile = { meeting, chunks }
    entries.push({
      path: `meetings/${safeId(meeting.id)}.json`,
      content: JSON.stringify(payload),
    })

    onProgress?.(index + 1, list.length)
  }

  const glossary = await loadGlossary()
  const settings = await loadSettings()
  entries.push({ path: 'glossary.json', content: JSON.stringify(glossary) })
  entries.push({ path: 'settings.json', content: JSON.stringify(settings) })

  const manifest: Manifest = {
    app: 'minute-taker',
    formatVersion: FORMAT_VERSION,
    createdAt: Date.now(),
    appVersion: __APP_VERSION__,
    meetingCount: list.length,
    audioBytes,
  }
  // manifest は先頭に置く（読む側が最初に当たる）
  entries.unshift({ path: 'manifest.json', content: JSON.stringify(manifest, null, 2) })
  entries.push({ path: 'README.txt', content: README })

  /*
   * **CRC を回す前に件数を見る。**
   *
   * 上限を踏むのは 65,536 件目なので、buildZipFromBlobs の中の検査では
   * 約 2.6GB ぶんの CRC を計算し終えてから失敗する（数分）。
   * ここでは entries.length が既に分かっているので即座に断れる。
   */
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(
      `バックアップに入れるファイルが多すぎます（${entries.length} 件 / 上限 ${MAX_ZIP_ENTRIES} 件）。` +
        '古い会議を削除するか、音声の自動削除を有効にしてから、もう一度お試しください。',
    )
  }

  const zip = await buildZipFromBlobs(entries)

  /*
   * 暗号化するなら、ここで包む。
   *
   * ZIP を作り終えてから包むので、中の並びは暗号化してもしなくても同じ。
   * 拡張子を .mtbak に変えるのは、**ZIP として開けないファイルに .zip を
   * 付けない**ため（開けない理由が分からないと壊れたと思われる）。
   */
  const blob = passcode ? await encryptBlob(zip, passcode) : zip
  const stamp = fileStamp(Date.now())

  log.info('バックアップを作りました', {
    meetings: list.length,
    audioBytes,
    zipBytes: zip.size,
    encrypted: !!passcode,
  })

  return {
    blob,
    fileName: passcode
      ? `minute-taker-backup-${stamp}.mtbak`
      : `minute-taker-backup-${stamp}.zip`,
    meetingCount: list.length,
    audioBytes,
    encrypted: !!passcode,
  }
}

// ---------------------------------------------------------------------------
// 復元
// ---------------------------------------------------------------------------

export type RestoreMode = 'keep' | 'overwrite'

/** 暗号化されているのでパスコードが要る。 */
export class NeedsPasscodeError extends Error {
  override readonly name = 'NeedsPasscodeError'
}

/**
 * 選ばれたファイルを「中を読める ZIP」にする。
 *
 * 暗号化されていれば復号する。**復号は 1 回だけ行い、結果を呼び出し側が
 * 持ち回る。** 確認と復元で 2 回復号すると、鍵の引き伸ばし（1 秒前後）と
 * 復号を二重に払うことになる。
 */
export async function openBackupFile(
  file: Blob,
  passcode?: string,
  onProgress?: (done: number, total: number) => void,
): Promise<{ zip: Blob; encrypted: boolean }> {
  if (!(await looksEncrypted(file))) return { zip: file, encrypted: false }
  if (!passcode) {
    throw new NeedsPasscodeError('このバックアップはパスコードで保護されています。')
  }
  return { zip: await decryptBlob(file, passcode, onProgress), encrypted: true }
}

export interface RestorePreview {
  createdAt: number
  appVersion: string
  meetingCount: number
  audioBytes: number
  /** すでに端末にある会議の数。 */
  existing: number
  hasGlossary: boolean
  hasSettings: boolean
}

async function readManifest(archive: ZipArchive): Promise<Manifest> {
  const entry = archive.find('manifest.json')
  if (!entry) {
    throw new Error(
      'Minute Taker のバックアップではないようです（manifest.json がありません）。',
    )
  }
  let manifest: Manifest
  try {
    manifest = JSON.parse(await entry.text()) as Manifest
  } catch {
    throw new Error('バックアップの情報を読めませんでした（manifest.json が壊れています）。')
  }
  if (manifest.app !== 'minute-taker') {
    throw new Error('Minute Taker のバックアップではないようです。')
  }
  /*
   * 新しい版で作られたものは読まない。
   *
   * 読める範囲だけ読み込むと、知らない項目を落としたまま**上書き保存**して
   * しまい、元のバックアップにしか無いデータが消える。
   */
  if (manifest.formatVersion > FORMAT_VERSION) {
    throw new Error(
      `このバックアップは新しい版（${manifest.formatVersion}）で作られています。` +
        'アプリを更新してからお試しください。',
    )
  }
  return manifest
}

/** 中身を確かめる。復元はしない。 */
export async function inspectBackup(file: Blob): Promise<RestorePreview> {
  const archive = await openZip(file)
  const manifest = await readManifest(archive)

  const meetingFiles = archive.entries.filter(
    (entry) => entry.path.startsWith('meetings/') && entry.path.endsWith('.json'),
  )
  const known = new Set((await listMeetings()).map((m) => m.id))

  /*
   * 既存と重なる件数を数えるために会議 ID を読む。
   *
   * ファイル名から推測しない。安全な名前へ置き換えている（safeId）ので、
   * ファイル名と実際の ID は一致しないことがある。
   */
  let existing = 0
  for (const entry of meetingFiles) {
    try {
      const payload = JSON.parse(await entry.text()) as MeetingFile
      if (payload.meeting?.id && known.has(payload.meeting.id)) existing += 1
    } catch {
      // 壊れた 1 件で確認全体を止めない。復元時に改めて報告する
    }
  }

  return {
    createdAt: manifest.createdAt,
    appVersion: manifest.appVersion,
    meetingCount: meetingFiles.length,
    audioBytes: manifest.audioBytes ?? 0,
    existing,
    hasGlossary: !!archive.find('glossary.json'),
    hasSettings: !!archive.find('settings.json'),
  }
}

export interface RestoreResult {
  restored: number
  skipped: number
  failed: { file: string; message: string }[]
  glossaryRestored: boolean
  settingsRestored: boolean
}

/**
 * 会議 1 件を書き込む。
 *
 * レコードと音声の断片を **1 つのトランザクション**で書く。分けると、
 * 途中で失敗したときに「レコードはあるが音声が無い」会議が残る。
 */
async function writeMeeting(payload: MeetingFile, blobs: Map<number, Blob>): Promise<void> {
  const meeting = payload.meeting

  const chunks: AudioChunk[] = []
  for (const info of payload.chunks ?? []) {
    const blob = blobs.get(info.seq)
    if (!blob) continue
    chunks.push({
      meetingId: meeting.id,
      seq: info.seq,
      part: info.part,
      blob,
      bytes: info.bytes || blob.size,
      atMs: info.atMs,
      createdAt: meeting.createdAt,
    })
  }

  /*
   * 音声を先に書き、同じトランザクションで会議レコードを書く。
   *
   * 分けて書くと、途中で失敗したときに「レコードはあるが音声が無い」会議が
   * 残る（再生も文字起こしもできないのに、一覧には出る）。
   * 順番も意味を持つ。仮にこの先で分ける必要が出ても、**音声を先**にすれば
   * 失敗の跡は「持ち主のいないチャンク」で済み、利用者には見えない。
   *
   * ## 先に消す理由
   *
   * put は鍵（[会議 ID, seq]）が同じものしか置き換えない。「上書き」で
   * 復元したとき、復元先にあってバックアップに無い断片（より多くの断片を
   * 持つ別のバックアップを先に戻していた場合など）はそのまま残る。
   * 会議レコードは chunkCount ごと置き換わるので、**記録と実体が食い違う**。
   * 余った断片は一覧にも容量表示にも現れないまま連結だけされ、
   * 記録より長い音声になる。
   *
   * ここは「バックアップの内容で置き換える」処理なので、先に消してから書く。
   * 残す設定（keep）では既存の会議を飛ばすため、この削除は空振りになる。
   */
  await write([STORE.meetings, STORE.chunks], async (tx) => {
    const store = tx.objectStore(STORE.chunks)
    store.delete(chunkRange(meeting.id))
    for (const chunk of chunks) store.put(chunk)
    await req(tx.objectStore(STORE.meetings).put(meeting))
  })
}

/**
 * バックアップから復元する。
 *
 * 既にある会議をどう扱うかは呼び出し側が決める。既定は 'keep'
 * （残す）。**取り違えると上書きで消えるので、既定は安全側に置く。**
 *
 * 1 件が壊れていても全体を止めない。読めたものは入れて、
 * 読めなかったものを報告する（全部か無しかにすると、1 件の破損で
 * 残り全部を失う）。
 */
export async function restoreBackup(
  file: Blob,
  mode: RestoreMode = 'keep',
  onProgress?: (done: number, total: number) => void,
): Promise<RestoreResult> {
  const archive = await openZip(file)
  await readManifest(archive)

  const meetingFiles = archive.entries.filter(
    (entry) => entry.path.startsWith('meetings/') && entry.path.endsWith('.json'),
  )
  const byPath = new Map(archive.entries.map((entry) => [entry.path, entry]))
  const known = new Set((await listMeetings()).map((m) => m.id))

  const result: RestoreResult = {
    restored: 0,
    skipped: 0,
    failed: [],
    glossaryRestored: false,
    settingsRestored: false,
  }

  onProgress?.(0, meetingFiles.length)

  for (const [index, entry] of meetingFiles.entries()) {
    try {
      const payload = JSON.parse(await entry.text()) as MeetingFile
      const meeting = payload.meeting
      if (!meeting?.id || typeof meeting.title !== 'string') {
        throw new Error('会議の記録として読めません')
      }
      /*
       * **形が足りないものは入れない。**
       *
       * 検査が id と title の 2 つだけだったので、ZIP を開いて JSON のキーを
       * 1 つ消しただけのファイルがそのまま IndexedDB へ入った。
       * listMeetings は audio / markers / transcript を無条件に読むので
       * （`m.audio.totalBytes` / `m.markers.length` / `m.transcript.status`）、
       * **1 件でも欠けると会議一覧が全件出なくなる**。一覧が死ぬと
       * バックアップの作成も自動削除も道連れになり、画面から消す導線も無い。
       * このファイルの冒頭が宣言している「1 件が壊れていても全体を止めない」を
       * 保つには、入れる前に止めるしかない。
       *
       * 既定値で補う案は採らない。audio.chunkCount を 0 と捏造すると
       * assembleAudio の欠番検出が黙り、mimeType を推測すると再生できない
       * Blob ができ、totalBytes を 0 にすると容量表示と自動削除の判定が狂う。
       * **補えないものは拒否し、空で意味が通るものだけ補う。**
       */
      if (
        typeof meeting.audio !== 'object' ||
        meeting.audio === null ||
        typeof meeting.audio.container !== 'string' ||
        typeof meeting.transcript !== 'object' ||
        meeting.transcript === null
      ) {
        throw new Error('会議の記録として読めません（音声または文字起こしの情報が欠けています）')
      }
      if (!Array.isArray(meeting.markers)) meeting.markers = []
      if (!Array.isArray(meeting.participants)) meeting.participants = []
      if (!Array.isArray(meeting.tags)) meeting.tags = []

      if (known.has(meeting.id) && mode === 'keep') {
        result.skipped += 1
        onProgress?.(index + 1, meetingFiles.length)
        continue
      }

      /*
       * 音声は 1 件ずつ Blob として取り出す。
       * まとめて読むと、1 時間の会議 1 本で数百MBがヒープに載る。
       */
      const blobs = new Map<number, Blob>()
      for (const info of payload.chunks ?? []) {
        const found = byPath.get(info.file)
        if (!found) continue
        blobs.set(info.seq, await found.blob())
      }

      await writeMeeting(payload, blobs)
      known.add(meeting.id)
      result.restored += 1
    } catch (err) {
      result.failed.push({
        file: entry.path,
        message: err instanceof Error ? err.message : String(err),
      })
    }
    onProgress?.(index + 1, meetingFiles.length)
  }

  /*
   * 用語集は足す（消さない）。復元で今の登録が消えるのは想定外の被害になる。
   * 同じ「誤り」の登録が既にあれば、そちらを残す。
   */
  const glossaryEntry = archive.find('glossary.json')
  if (glossaryEntry) {
    try {
      const incoming = JSON.parse(await glossaryEntry.text()) as GlossaryEntry[]
      if (Array.isArray(incoming)) {
        // 読めなかったら投げる版を使う。[] を土台にすると、
      // 復元のたびに保存済みの用語集が丸ごと入れ替わる
      const current = await loadGlossaryOrThrow()
        const seen = new Set(current.map((e) => e.wrong))
        const merged = [...current]
        for (const item of incoming) {
          if (!item?.wrong || !item?.correct || seen.has(item.wrong)) continue
          seen.add(item.wrong)
          merged.push(item)
        }
        if (merged.length !== current.length) {
          await saveGlossary(merged)
          result.glossaryRestored = true
        }
      }
    } catch (err) {
      result.failed.push({ file: 'glossary.json', message: String(err) })
    }
  }

  /*
   * 設定は既知の項目だけを取り込む。
   *
   * 丸ごと書くと、知らない項目や壊れた値が入り込む。
   * 既定値に無いキーは無視する。
   */
  const settingsEntry = archive.find('settings.json')
  if (settingsEntry) {
    try {
      const incoming = JSON.parse(await settingsEntry.text()) as Partial<Settings>
      const patch: Partial<Settings> = {}
      for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
        const value = incoming[key]
        if (value === undefined) continue
        if (typeof value !== typeof DEFAULT_SETTINGS[key]) continue
        Object.assign(patch, { [key]: value })
      }
      if (Object.keys(patch).length > 0) {
        await saveSettings(patch)
        result.settingsRestored = true
      }
    } catch (err) {
      result.failed.push({ file: 'settings.json', message: String(err) })
    }
  }

  log.info('バックアップから復元しました', {
    restored: result.restored,
    skipped: result.skipped,
    failed: result.failed.length,
    mode,
  })
  return result
}
