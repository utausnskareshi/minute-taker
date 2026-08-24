/**
 * 会議レコードと音声チャンクの永続化。
 *
 * 設計の要点:
 *  - 音声チャンクの追加と会議メタ情報（チャンク数・バイト数・長さ・ハートビート）の
 *    更新を **同一トランザクション** で行う。こうしないと異常終了時に
 *    「メタ上は 100 チャンクあるのに実際は 98 個」という不整合が起きる。
 *  - 会議レコードに Blob を持たせない。一覧表示のたびに数百MBを読むのを避ける。
 */

import { sanitizeTitle } from '../core/format'
import { createLogger } from '../core/logger'
import { meetingId as newMeetingId, shortId } from '../core/ids'
import {
  SCHEMA_VERSION,
  type AudioChunk,
  type AudioContainer,
  type AudioPart,
  type Marker,
  type MarkerKind,
  type Meeting,
  type MeetingListItem,
  type MeetingStatus,
  type SpeakerHint,
} from '../core/types'
import { read, req, STORE, write } from './db'

const log = createLogger('meetings')

/** ハートビートがこの時間より古ければ異常終了とみなす。 */
export const HEARTBEAT_STALE_MS = 30_000

export function chunkRange(id: string): IDBKeyRange {
  // キーは [meetingId, seq]。seq は 0 以上の整数。
  return IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER])
}

// ---------------------------------------------------------------------------
// 生成・取得・更新
// ---------------------------------------------------------------------------

export interface CreateMeetingInit {
  title: string
  mimeType: string
  container: AudioContainer
  sampleRate: number | null
  channels: number | null
  chunkMs: number
  lang: 'ja' | 'en'
  status?: MeetingStatus
  deviceLabel?: string
  sourceFileName?: string
}

export function buildMeeting(init: CreateMeetingInit, now = Date.now()): Meeting {
  return {
    id: newMeetingId(now),
    schemaVersion: SCHEMA_VERSION,
    // 改行や制御文字が混じると議事録の見出し構造や一覧表示が壊れるため、
    // 保存する時点で正規化する（共有ターゲット経由は他サイト由来の値になりうる）
    title: sanitizeTitle(init.title),
    createdAt: now,
    startedAt: now,
    durationMs: 0,
    status: init.status ?? 'recording',
    heartbeatAt: now,
    audio: {
      mimeType: init.mimeType,
      container: init.container,
      sampleRate: init.sampleRate,
      channels: init.channels,
      chunkCount: 0,
      totalBytes: 0,
      chunkMs: init.chunkMs,
      partCount: 1,
      parts: [
        {
          index: 0,
          mimeType: init.mimeType,
          firstSeq: 0,
          lastSeq: -1, // まだチャンクが無い
          startMs: 0,
          endMs: 0,
          bytes: 0,
          reason: 'initial',
        },
      ],
      ...(init.sourceFileName ? { sourceFileName: init.sourceFileName } : {}),
    },
    markers: [],
    participants: [],
    transcript: { status: 'none' },
    tags: [],
    lang: init.lang,
    ...(init.deviceLabel ? { deviceLabel: init.deviceLabel } : {}),
  }
}

export async function createMeeting(init: CreateMeetingInit): Promise<Meeting> {
  const meeting = buildMeeting(init)
  await write(STORE.meetings, async (tx) => {
    await req(tx.objectStore(STORE.meetings).put(meeting))
  })
  log.info('会議レコードを作成しました', { id: meeting.id, mimeType: init.mimeType })
  return meeting
}

export async function getMeeting(id: string): Promise<Meeting | undefined> {
  return read(STORE.meetings, async (tx) =>
    req<Meeting | undefined>(tx.objectStore(STORE.meetings).get(id)),
  )
}

/*
 * ここに putMeeting（レコード全体を書き戻す）があった。**消した。**
 *
 * 呼び出し元は 1 つも無かったのに export だけ残っており、
 * retention.ts が「以前は getMeeting で読む → putMeeting で書き戻す の
 * 3 トランザクションだった。読んでから書くまでの間に入った他の書き込みが
 * 丸ごと消える」と記録している、その事故の道具がそのまま置いてあった。
 *
 * レコードの更新は patchMeeting（読み・更新・書きを 1 トランザクション）で
 * 行うこと。全体を差し替えたくなったら、それは patchMeeting のコールバックの
 * 中でやれば済む。
 */

/**
 * 会議レコードを部分更新する。
 * 読み取り→更新→書き込みを 1 トランザクションで行うので、
 * 並行する更新で片方の変更が消えることがない。
 */
export async function patchMeeting(
  id: string,
  patch: (m: Meeting) => Meeting | void,
): Promise<Meeting | undefined> {
  return write(STORE.meetings, async (tx) => {
    const store = tx.objectStore(STORE.meetings)
    const current = await req<Meeting | undefined>(store.get(id))
    if (!current) return undefined
    const next = patch(current) ?? current
    await req(store.put(next))
    return next
  })
}

export async function listMeetings(): Promise<MeetingListItem[]> {
  const all = await read(STORE.meetings, async (tx) =>
    req<Meeting[]>(tx.objectStore(STORE.meetings).getAll()),
  )
  return all
    .map(
      (m): MeetingListItem => ({
        id: m.id,
        title: m.title,
        startedAt: m.startedAt,
        durationMs: m.durationMs,
        status: m.status,
        totalBytes: m.audio.totalBytes,
        markerCount: m.markers.length,
        transcriptStatus: m.transcript.status,
        tags: m.tags,
      }),
    )
    .sort((a, b) => b.startedAt - a.startedAt)
}

export async function deleteMeeting(id: string): Promise<void> {
  await write([STORE.meetings, STORE.chunks], async (tx) => {
    await req(tx.objectStore(STORE.chunks).delete(chunkRange(id)))
    await req(tx.objectStore(STORE.meetings).delete(id))
  })
  log.info('会議を削除しました', { id })
}

/*
 * 会議名の変更用の関数はここに置かない。
 *
 * 以前 renameMeeting(id, title) があったが、buildMeeting と違って
 * sanitizeTitle を通しておらず、改行や制御文字がそのまま保存できてしまった。
 * 実際には誰も呼んでおらず（画面側は sanitizeTitle してから patchMeeting する）、
 * 「使うと壊れる関数」が残っているだけだったので削除した。
 * 必要になったら sanitizeTitle を内側に入れて復活させること。
 */

// ---------------------------------------------------------------------------
// 音声チャンク
// ---------------------------------------------------------------------------

export interface AppendChunkResult {
  seq: number
  totalBytes: number
  chunkCount: number
}

/*
 * ---------------------------------------------------------------------------
 * パート台帳の操作（純粋関数）
 *
 * 録音側（audio/recorder.ts）とここでパート番号を別々に決めていたため、
 * 中断を挟むと番号がずれて音声が失われる不具合があった。番号の扱いは
 * この 2 つの関数に閉じ込め、IndexedDB を介さずに検証できるようにする
 * （scripts/test_parts.mjs）。
 * ---------------------------------------------------------------------------
 */

/** チャンクを 1 つも持たないパートか。 */
function isEmptyPart(part: AudioPart): boolean {
  return part.lastSeq < part.firstSeq
}

/**
 * パート台帳に 1 件登録する。同じ番号が既にあれば更新する。
 *
 * @param wantIndex 録音側が決めた番号。省略時のみ partCount から採番する
 * @returns 実際に使った番号
 */
export function registerPart(
  audio: Meeting['audio'],
  mimeType: string,
  startMs: number,
  reason: AudioPart['reason'],
  wantIndex?: number,
): number {
  const index = wantIndex ?? audio.partCount
  const existing = audio.parts.find((p) => p.index === index)

  if (existing) {
    /*
     * 同じ番号で二度目の登録。中断で諦めた登録をやり直している。
     * まだチャンクが無いなら新しい開始位置で置き換える。
     * 既にチャンクがある場合は触らない（実データの方が正しい）。
     */
    if (isEmptyPart(existing)) {
      existing.mimeType = mimeType
      existing.startMs = startMs
      existing.endMs = startMs
      existing.firstSeq = audio.chunkCount
      existing.lastSeq = audio.chunkCount - 1
      existing.reason = reason
    }
  } else {
    audio.parts.push({
      index,
      mimeType,
      firstSeq: audio.chunkCount,
      lastSeq: audio.chunkCount - 1,
      startMs,
      endMs: startMs,
      bytes: 0,
      reason,
    })
    audio.parts.sort((a, b) => a.index - b.index)
  }

  audio.partCount = Math.max(audio.partCount, index + 1)
  return index
}

/**
 * 保存したチャンクをパート台帳へ反映する。
 *
 * 登録されていない番号が来たらエントリを補う。黙って捨てると、そのパートの
 * 再生位置と書き出しが永久に狂う。
 *
 * @returns 台帳を補ったなら true（呼び出し元が警告を出す）
 */
export function attachChunkToPart(
  audio: Meeting['audio'],
  part: number,
  seq: number,
  atMs: number,
  bytes: number,
): boolean {
  const meta = audio.parts.find((p) => p.index === part)
  if (meta) {
    if (isEmptyPart(meta)) meta.firstSeq = seq
    meta.lastSeq = seq
    meta.endMs = Math.max(meta.endMs, atMs)
    meta.bytes += bytes
    return false
  }

  audio.parts.push({
    index: part,
    mimeType: audio.mimeType,
    firstSeq: seq,
    lastSeq: seq,
    // 記録が無いので、このチャンク 1 個ぶん手前を開始位置とみなす
    startMs: Math.max(0, atMs - audio.chunkMs),
    endMs: atMs,
    bytes,
    reason: 'restart-after-interruption',
  })
  audio.parts.sort((a, b) => a.index - b.index)
  audio.partCount = Math.max(audio.partCount, part + 1)
  return true
}

/**
 * 音声チャンクを 1 個追加し、同じトランザクションで会議メタを更新する。
 *
 * atMs は「このチャンクの終わり時点での録音経過時間」。
 * durationMs をこれで更新することで、異常終了しても
 * 「保存できている音声の長さ」が正しく残る。
 */
export async function appendChunk(
  id: string,
  blob: Blob,
  atMs: number,
  part = 0,
): Promise<AppendChunkResult | undefined> {
  return write([STORE.meetings, STORE.chunks], async (tx) => {
    const meetings = tx.objectStore(STORE.meetings)
    const meeting = await req<Meeting | undefined>(meetings.get(id))
    if (!meeting) {
      log.warn('存在しない会議へのチャンク追加を無視しました', { id })
      return undefined
    }

    const seq = meeting.audio.chunkCount
    const chunk: AudioChunk = {
      meetingId: id,
      seq,
      part,
      blob,
      bytes: blob.size,
      atMs,
      createdAt: Date.now(),
    }
    await req(tx.objectStore(STORE.chunks).put(chunk))

    meeting.audio.chunkCount = seq + 1
    meeting.audio.totalBytes += blob.size
    meeting.durationMs = Math.max(meeting.durationMs, atMs)
    meeting.heartbeatAt = Date.now()

    // 登録されていないパートが来たら台帳を補って自己修復する
    if (attachChunkToPart(meeting.audio, part, seq, atMs, blob.size)) {
      log.warn('未登録パートのチャンクを受け取ったためパート情報を補いました', { id, part, seq })
    }

    await req(meetings.put(meeting))

    return { seq, totalBytes: meeting.audio.totalBytes, chunkCount: meeting.audio.chunkCount }
  })
}

/**
 * 保存できなかったチャンクを 1 件記録する。
 *
 * チャンクの書き込み自体が失敗している状況なので、この書き込みも失敗しうる。
 * 失敗しても録音は続けたいので、呼び出し元は結果を待たなくてよい。
 */
export async function recordLostChunk(id: string): Promise<void> {
  await patchMeeting(id, (m) => {
    m.audio.lostChunks = (m.audio.lostChunks ?? 0) + 1
  })
}

/**
 * 新しいパートを開始する（マイクを奪われた後の録音再開時、および長さでの区切り）。
 * 返り値は新しいパートの index。
 *
 * ## index を呼び出し側から受け取る理由
 *
 * 以前はここで `m.audio.partCount` から採番していたが、録音側
 * （audio/recorder.ts）も `this.part + 1` で独立に採番しており、
 * **同じ番号を 2 か所で決めていた**。通常は一致するが、この書き込みを
 * 待っている間に中断が入ると録音側は番号を進めずに諦めるため、
 * 次の登録でこちらだけが 1 つ先へ進み、以降ずれたままになる。
 *
 * ずれると、チャンクは録音側の番号（例: 1）で保存される一方、その番号の
 * パートは**諦めた時点の古い startMs** を持っている。中断していた時間だけ
 * 音声が前にずれ、書き出し（audio/wav.ts）がそのずれを「パートの重なり」と
 * 誤認して冒頭を切り落とす。実際に音声が失われる。
 *
 * 採番はチャンクを書く側（＝録音側）に持たせ、ここは指示された番号を
 * そのまま使う。既にある番号なら**上書きではなく更新**する
 * （諦めた登録をやり直す経路があるため）。
 */
export async function beginPart(
  id: string,
  mimeType: string,
  startMs: number,
  reason: AudioPart['reason'] = 'restart-after-interruption',
  /** 録音側が決めたパート番号。省略時は従来どおり partCount から採る。 */
  wantIndex?: number,
): Promise<number> {
  let index = wantIndex ?? 0
  /*
   * **書き込めたかを見る。** patchMeeting はレコードが無ければコールバックを
   * 呼ばずに undefined を返す。それを捨てていたので、録音中に会議レコードが
   * 消えていても「新しい録音パートを開始しました」と記録して正常に返り、
   * 録音側は登録できたと信じて録り続けていた。
   * 実害は次のチャンクで appendChunk が中止するまでの最大 5 秒だが、
   * ログだけを見ると「パートは登録できたのにチャンクが保存できない」という
   * 誤った像になり、原因を追えなくなる。
   * 呼び出し元（rotatePart / restart）はどちらも例外を扱える。
   */
  const updated = await patchMeeting(id, (m) => {
    index = registerPart(m.audio, mimeType, startMs, reason, wantIndex)
  })
  if (!updated) throw new Error('会議レコードが見つからないためパートを登録できません')
  /*
   * 長さで区切ったものは異常ではないので警告にしない。
   * 警告にすると、正常な 1 時間の録音でログが警告だらけになり、
   * 本当の中断が埋もれる。
   */
  if (reason === 'rotate') {
    log.info('長さの上限で録音パートを切り替えました', { id, part: index, startMs })
  } else {
    log.warn('新しい録音パートを開始しました', { id, part: index, startMs, reason })
  }
  return index
}

/**
 * 「いま話しているのはこの人」を記録する。
 *
 * 打刻と同じく、録音中に押した時刻をそのまま残す。押すのは発話の途中なので、
 * 後で発言（segment）と突き合わせるときに前後の幅を見る。
 */
export async function addSpeakerHint(
  id: string,
  participantId: string,
  atMs: number,
): Promise<SpeakerHint | undefined> {
  const hint: SpeakerHint = { id: shortId('sh'), atMs, participantId, createdAt: Date.now() }
  const updated = await patchMeeting(id, (m) => {
    m.speakerHints = [...(m.speakerHints ?? []), hint]
  })
  return updated ? hint : undefined
}

/** seq 昇順でチャンクをすべて取得する。 */
export async function getChunks(id: string): Promise<AudioChunk[]> {
  const chunks = await read(STORE.chunks, async (tx) =>
    req<AudioChunk[]>(tx.objectStore(STORE.chunks).getAll(chunkRange(id))),
  )
  // キー順で取れるはずだが、念のため明示的に並べ替える
  return chunks.sort((a, b) => a.seq - b.seq)
}

/** 組み立て済みのパート 1 つ。 */
export interface AssembledPart {
  /**
   * AudioPart.index に対応する実際のパート番号。
   *
   * 配列の添字ではなくこの値で参照すること。チャンクを 1 つも持たないパート
   * （登録直後に中断した場合に生じる）があると、配列の添字と index はずれる。
   */
  index: number
  /** 単独で再生・デコードできる完全な音声ファイル。 */
  blob: Blob
  /**
   * 録音開始からの壁時計経過 (ms)。
   * パートをまたぐ再生位置の計算と、WAV へまとめる際の無音挿入に使う。
   */
  startMs: number
  /**
   * 録音開始からの壁時計経過 (ms) の終端。
   *
   * WAV へまとめるとき、**このパートが期待より短く復号されたか**を
   * 判定するのに使う。無いと「壊れて短くなった」と「本当に中断していた」を
   * 区別できず、次のパートの無音埋めが不足を打ち消して警告が出なくなる。
   */
  endMs?: number
}

export interface AssembledAudio {
  /** パートごとの音声。通常は 1 要素。index の昇順。 */
  parts: AssembledPart[]
  mimeType: string
  /** 欠番のチャンク seq（異常終了時に途中が抜けた場合）。 */
  missing: number[]
  /**
   * 登録されているがチャンクを 1 つも持たないパートの index。
   * 再開直後に再び中断すると発生する。音声としては存在しない。
   */
  emptyParts: number[]
  totalBytes: number
}

/**
 * 保存済みチャンクをパートごとに連結する。
 *
 * MediaRecorder の timeslice 出力は 2 個目以降が単独では再生できないため、
 * 同一パート内の全チャンクを seq 順につなげて初めて有効なファイルになる。
 * 逆に、別パートのチャンクを混ぜてはいけない（コンテナヘッダが二重になる）。
 */
export async function assembleAudio(id: string): Promise<AssembledAudio> {
  const meeting = await getMeeting(id)
  const chunks = await getChunks(id)

  // 欠番の検出（異常終了時に途中が抜けていないかの確認）
  const missing: number[] = []
  const expected = meeting?.audio.chunkCount ?? chunks.length
  const present = new Set(chunks.map((c) => c.seq))
  for (let i = 0; i < expected; i++) if (!present.has(i)) missing.push(i)
  if (missing.length > 0) {
    log.warn('音声チャンクに欠番があります', { id, missing: missing.slice(0, 20) })
  }

  const mimeType = meeting?.audio.mimeType ?? chunks[0]?.blob.type ?? 'application/octet-stream'

  // part ごとにまとめる（part を持たない古いレコードは 0 扱い）
  const byPart = new Map<number, Blob[]>()
  for (const c of chunks) {
    const key = c.part ?? 0
    const list = byPart.get(key)
    if (list) list.push(c.blob)
    else byPart.set(key, [c.blob])
  }

  const parts: AssembledPart[] = [...byPart.keys()]
    .sort((a, b) => a - b)
    .map((index) => {
      // 再開したパートは別の MediaRecorder が作ったものなので、
      // 会議全体の MIME ではなくそのパート自身の MIME を使う
      const meta = meeting?.audio.parts.find((p) => p.index === index)
      return {
        index,
        blob: new Blob(byPart.get(index)!, { type: meta?.mimeType ?? mimeType }),
        startMs: meta?.startMs ?? 0,
        ...(meta ? { endMs: meta.endMs } : {}),
      }
    })

  // 登録済みだがチャンクが無いパートを洗い出す。
  // これがあると「パート数」と実際に再生できる本数が食い違うので呼び出し側に伝える。
  const emptyParts = (meeting?.audio.parts ?? [])
    .map((p) => p.index)
    .filter((index) => !byPart.has(index))
  if (emptyParts.length > 0) {
    log.warn('チャンクを持たないパートがあります', { id, emptyParts })
  }

  return {
    parts,
    mimeType,
    missing,
    emptyParts,
    totalBytes: chunks.reduce((sum, c) => sum + c.bytes, 0),
  }
}

export async function countChunks(id: string): Promise<number> {
  return read(STORE.chunks, async (tx) =>
    req<number>(tx.objectStore(STORE.chunks).count(chunkRange(id))),
  )
}

// ---------------------------------------------------------------------------
// マーカー
// ---------------------------------------------------------------------------

export async function addMarker(
  id: string,
  kind: MarkerKind,
  atMs: number,
  note?: string,
): Promise<Marker | undefined> {
  const marker: Marker = {
    id: shortId('mk'),
    atMs,
    kind,
    createdAt: Date.now(),
    ...(note ? { note } : {}),
  }
  const updated = await patchMeeting(id, (m) => {
    m.markers.push(marker)
    m.markers.sort((a, b) => a.atMs - b.atMs)
  })
  return updated ? marker : undefined
}

export async function removeMarker(id: string, markerId: string): Promise<void> {
  await patchMeeting(id, (m) => {
    m.markers = m.markers.filter((x) => x.id !== markerId)
  })
}

export async function updateMarkerNote(
  id: string,
  markerId: string,
  note: string,
): Promise<void> {
  await patchMeeting(id, (m) => {
    const marker = m.markers.find((x) => x.id === markerId)
    if (marker) marker.note = note
  })
}

// ---------------------------------------------------------------------------
// 文字起こしの手直し
// ---------------------------------------------------------------------------

/**
 * 発言の本文を手で直す。
 *
 * edited を立てるのは、あとから「人が直した箇所」を機械の結果で
 * 上書きしないための目印。中断からの再開では既存の結果を土台に使うため、
 * ここで直した内容がそのまま残る。
 */
export async function updateSegmentText(
  id: string,
  segmentId: string,
  text: string,
): Promise<boolean> {
  let applied = false
  await patchMeeting(id, (m) => {
    const segment = m.segments?.find((s) => s.id === segmentId)
    if (!segment) return
    segment.text = text
    segment.edited = true
    /*
     * **話者は直していない**ことを明示する。
     *
     * 印が edited しか無かった頃は、本文を直しただけの発言も
     * 「手で直したもの」として話者の割り当て直しから外れ、
     * その発言だけ別人の名前で残った。
     *
     * 古い記録は 2 つの編集を区別できないので、本文を直した時点で
     * 「話者は機械に任せてよい」側に倒す。話者も手で直していたなら、
     * その操作をもう一度すれば印が付く。
     */
    if (segment.speakerEdited === undefined) segment.speakerEdited = false
    applied = true
    m.transcript = { ...m.transcript, updatedAt: Date.now() }
  })
  /*
   * 見つからなかったことを呼び出し側へ返す。
   *
   * 黙って何もしないと、文字起こしをやり直した直後（発言が総入れ替えされ、
   * 元の ID が消えている）に「保存しました」と表示して実際には何も
   * 変わらない、という最も気づきにくい失敗になる。
   */
  if (!applied) log.warn('対象の発言が見つからないため手直しを保存できませんでした', { id, segmentId })
  return applied
}

/**
 * 既存の文字起こしに用語集を当て直す。
 *
 * 手で直した発言（edited）には当てない。人が決めた表記を機械の規則で
 * 上書きしてはいけない。
 *
 * @returns 実際に本文が変わった発言の数。
 */
export async function reapplyGlossary(
  id: string,
  apply: (text: string) => string,
): Promise<number> {
  let changed = 0
  await patchMeeting(id, (m) => {
    if (!m.segments) return
    for (const segment of m.segments) {
      if (segment.edited) continue
      const next = apply(segment.text)
      if (next === segment.text) continue
      segment.text = next
      changed += 1
    }
    if (changed > 0) m.transcript = { ...m.transcript, updatedAt: Date.now() }
  })
  log.info('用語集を当て直しました', { id, changed })
  return changed
}

// ---------------------------------------------------------------------------
// 録音の生存管理と復旧
// ---------------------------------------------------------------------------

/** 録音中のハートビートを更新する。チャンク保存の合間に呼ぶ。 */
export async function touchHeartbeat(id: string, durationMs: number): Promise<void> {
  await patchMeeting(id, (m) => {
    m.heartbeatAt = Date.now()
    m.durationMs = Math.max(m.durationMs, durationMs)
  })
}

export interface ReconcileResult {
  /** 中断と判定して復旧候補にしたもの。 */
  interrupted: Meeting[]
  /**
   * ハートビートが新しいため判定を保留したレコードの、再確認までの待ち時間 (ms)。
   * 保留が無ければ null。
   *
   * 保留する理由は「別タブで録音中かもしれない」ため。ただし本当にアプリが
   * 落ちた直後（ユーザーがすぐ再起動した場合）も同じ見た目になるので、
   * この時間だけ待って再確認しないと中断に気付けないまま残ってしまう。
   */
  recheckAfterMs: number | null
}

/**
 * status='recording' のまま残っている会議を探す。
 *
 * アプリ起動直後に呼ぶ。ハートビートが古いものは
 * 「録音中にアプリが落ちた」ので interrupted に落として復旧候補にする。
 */
export async function reconcileInterrupted(): Promise<ReconcileResult> {
  const now = Date.now()
  const result = await write(STORE.meetings, async (tx) => {
    const store = tx.objectStore(STORE.meetings)
    const all = await req<Meeting[]>(store.getAll())
    const found: Meeting[] = []
    let youngestAge: number | null = null

    for (const m of all) {
      if (m.status !== 'recording') continue
      const age = now - (m.heartbeatAt ?? m.startedAt)
      if (age < HEARTBEAT_STALE_MS) {
        // 別タブで録音中の可能性があるので今は触らない。
        // 一番新しいものに合わせて再確認の時刻を決める。
        youngestAge = youngestAge === null ? age : Math.min(youngestAge, age)
        continue
      }
      m.status = 'interrupted'
      m.endedAt = m.heartbeatAt ?? m.startedAt
      await req(store.put(m))
      found.push(m)
    }
    return { found, youngestAge }
  })

  if (result.found.length > 0) {
    log.warn('中断された録音を検出しました', {
      count: result.found.length,
      ids: result.found.map((m) => m.id),
    })
  }

  const recheckAfterMs =
    result.youngestAge === null ? null : Math.max(0, HEARTBEAT_STALE_MS - result.youngestAge)
  if (recheckAfterMs !== null) {
    log.info('録音中のレコードがあるため後で再確認します', { recheckAfterMs })
  }

  return { interrupted: result.found, recheckAfterMs }
}

/** 復旧対象（中断された録音で、音声が 1 チャンク以上残っているもの）を返す。 */
export async function listInterrupted(): Promise<Meeting[]> {
  const all = await read(STORE.meetings, async (tx) =>
    req<Meeting[]>(tx.objectStore(STORE.meetings).getAll()),
  )
  return all
    .filter((m) => m.status === 'interrupted' && m.audio.chunkCount > 0)
    .sort((a, b) => b.startedAt - a.startedAt)
}

/** 中断された録音を「完了」として確定させる（復旧の確定操作）。 */
export async function finalizeMeeting(id: string, endedAt = Date.now()): Promise<void> {
  await patchMeeting(id, (m) => {
    m.status = 'completed'
    m.endedAt = m.endedAt ?? endedAt
  })
}
