/**
 * 音声の自動削除。
 *
 * 録音は 1 時間で数十MBある。溜まると端末の容量を圧迫し、
 * 「容量が足りなくて録音できない」という最悪の形になる。文字起こしと打刻を
 * 残せば議事録としての役目は果たせるので、**音声だけ**を落とす選択肢を置く。
 *
 * ## この処理は取り返しがつかない
 *
 * 音声はどこからも復元できない（バックアップを取っていない限り）。
 * そのため判定は極端に慎重にしてある。少しでも当てはまらない要素があれば消さない。
 * 消し忘れても「容量が減らない」だけで済むが、逆は済まない。
 *
 * 判定そのものは純粋な関数（shouldDeleteAudio）に切り出してある。
 * 条件を目で追えるようにし、Node だけで試せるようにするため
 * （npm run test:retention）。
 */

import { createLogger } from '../core/logger'
import type { Meeting } from '../core/types'
import { chunkRange, getMeeting, listMeetings } from './meetings'
import { req, STORE, write } from './db'

const log = createLogger('retention')

const DAY_MS = 86_400_000

/** 判定に必要な情報だけを取り出した形。一覧の軽い項目からも作れるようにする。 */
export interface RetentionCandidate {
  id: string
  /** 会議の終了時刻（無ければ開始時刻）。 */
  endedAt: number
  /** 会議の状態。 */
  status: Meeting['status']
  /** 文字起こしの状態。 */
  transcriptStatus: Meeting['transcript']['status']
  /** 保存されている音声のバイト数。 */
  audioBytes: number
  /** すでに音声を削除済みか。 */
  audioDeleted: boolean
  /** 文字起こしの結果が 1 件でもあるか。 */
  hasSegments: boolean
}

/**
 * この会議の音声を消してよいか。
 *
 * すべての条件を満たしたときだけ true。1 つでも欠けたら消さない。
 *
 * @param days 何日後に消すか。0 以下なら常に false（機能が無効）
 */
export function shouldDeleteAudio(
  candidate: RetentionCandidate,
  days: number,
  now: number,
): boolean {
  // 機能が無効
  if (!Number.isFinite(days) || days <= 0) return false

  // すでに音声が無い
  if (candidate.audioDeleted) return false
  if (candidate.audioBytes <= 0) return false

  /*
   * 文字起こしが完了していないものは消さない。
   *
   * ここが最も大事な条件。未完了の音声を消すと**二度と文字にできない**。
   * 'partial'（途中まで）も消さない。続きから実行できる状態を壊すことになる。
   */
  if (candidate.transcriptStatus !== 'done') return false

  /*
   * 結果が空の「完了」は信用しない。
   *
   * 無音の録音でも completed になりうるが、認識に失敗して 0 件のまま
   * done になっている可能性も残る。その音声を消すと復旧の手段が無い。
   */
  if (!candidate.hasSegments) return false

  /*
   * 録音が終わっていない会議は触らない。
   * 'recording' は進行中、'interrupted' は復旧の対象。
   */
  if (candidate.status !== 'completed' && candidate.status !== 'imported') return false

  // 日数
  const age = now - candidate.endedAt
  if (!Number.isFinite(age)) return false
  return age >= days * DAY_MS
}

/** 会議レコードから判定用の形を作る。 */
export function toCandidate(meeting: Meeting): RetentionCandidate {
  return {
    id: meeting.id,
    endedAt: meeting.endedAt ?? meeting.startedAt,
    status: meeting.status,
    transcriptStatus: meeting.transcript.status,
    audioBytes: meeting.audio.totalBytes,
    audioDeleted: meeting.audio.audioDeletedAt !== undefined,
    hasSegments: (meeting.segments?.length ?? 0) > 0,
  }
}

// ---------------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------------

/**
 * 1 件の音声を削除する。文字起こし・打刻・まとめは残す。
 *
 * ## 断片の削除とレコードの更新を 1 トランザクションで行う
 *
 * かつては「getMeeting で読む → 断片を消す → putMeeting で書き戻す」の
 * 3 トランザクションだった。**読んでから書くまでの間に入った他の書き込みが
 * 丸ごと消える**（話者識別は文字起こしが完了した会議を対象にするので、
 * 自動削除の条件をそのまま満たし、書き戻した speakerKey が失われる）。
 * これを patchMeeting へ寄せて 2 トランザクションにした。
 *
 * さらにその 2 つも 1 つにまとめてある。分かれていると、**断片だけ消えて
 * レコードが「音声あり」を主張したまま残る窓**ができるため。
 * その状態では「音声は削除済み」のバッジが出ず、一覧のバイト数は過大なまま、
 * 使用容量の表示も減らない。db.ts の冒頭が書いているとおり Safari は稀に
 * 接続を落とすので、この窓は理屈上の話ではない。
 *
 * **getMeeting で読んで別トランザクションで書き戻す形へ戻さないこと。**
 * patchMeeting を経由しなくなったぶん、読み・更新・書きが 1 つの中に
 * 収まっていることをこの関数が自分で守る必要がある。
 * トランザクションの中で待ってよいのは IndexedDB の要求だけ（db.ts 参照）。
 */
export async function deleteAudioOf(meetingId: string): Promise<number> {
  return write([STORE.meetings, STORE.chunks], async (tx) => {
    const store = tx.objectStore(STORE.meetings)
    const m = await req<Meeting | undefined>(store.get(meetingId))
    if (!m) return 0

    const freed = m.audio.totalBytes
    // 範囲の作り方は 1 か所に寄せる（±Infinity を鍵に使うのは環境差が怖い）
    await req(tx.objectStore(STORE.chunks).delete(chunkRange(meetingId)))

    m.audio.audioDeletedAt = Date.now()
    /*
     * 実際に保存されているバイト数は 0 になる。使用容量の表示や
     * 「WAV に変換」の見積りがこの値を見ているため、残すと嘘になる。
     * 元の大きさは知る必要がないので持ち越さない。
     */
    m.audio.totalBytes = 0
    m.audio.chunkCount = 0
    await req(store.put(m))

    return freed
  })
}

export interface SweepResult {
  deleted: string[]
  freedBytes: number
}

/**
 * 期限を過ぎた音声をまとめて削除する。
 *
 * 起動時に 1 回呼ぶ。**録音中・文字起こし中には呼ばない**
 * （呼び出し側で確かめる。ここでは会議レコードの状態しか見ていないため、
 * 「いま処理している会議」を知らない）。
 */
export async function sweepExpiredAudio(days: number, now = Date.now()): Promise<SweepResult> {
  const result: SweepResult = { deleted: [], freedBytes: 0 }
  if (!Number.isFinite(days) || days <= 0) return result

  for (const item of await listMeetings()) {
    /*
     * 一覧の軽い項目では判定材料が足りない（文字起こしの件数など）。
     * 候補になりうるものだけレコードを読む。
     */
    const meeting = await getMeeting(item.id)
    if (!meeting) continue
    if (!shouldDeleteAudio(toCandidate(meeting), days, now)) continue

    try {
      const freed = await deleteAudioOf(meeting.id)
      result.deleted.push(meeting.id)
      result.freedBytes += freed
    } catch (err) {
      log.warn('音声を削除できませんでした', { id: meeting.id, err })
    }
  }

  if (result.deleted.length > 0) {
    log.info('期限を過ぎた音声を削除しました', {
      count: result.deleted.length,
      freedBytes: result.freedBytes,
      days,
    })
  }
  return result
}

/**
 * いま削除の対象になる会議を数える（削除はしない）。
 *
 * 設定を変えるときに「いま何件消えるか」を先に見せるために使う。
 * 数を見せずに有効化させると、押した瞬間に音声が消えて驚かせることになる。
 */
export async function countExpiredAudio(
  days: number,
  now = Date.now(),
): Promise<{ count: number; bytes: number }> {
  let count = 0
  let bytes = 0
  if (!Number.isFinite(days) || days <= 0) return { count, bytes }

  for (const item of await listMeetings()) {
    const meeting = await getMeeting(item.id)
    if (!meeting) continue
    if (!shouldDeleteAudio(toCandidate(meeting), days, now)) continue
    count += 1
    bytes += meeting.audio.totalBytes
  }
  return { count, bytes }
}
