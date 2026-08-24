/**
 * 話者識別の司令塔。
 *
 * 手順は 4 つ。
 *   1. 文字起こし済みの発言ごとに、その時刻の音声を切り出す
 *   2. Worker で声の特徴ベクトルにする
 *   3. 寄せ集めて「同じ人」をまとめる（cluster.ts）
 *   4. 会議レコードへ書き戻す（発言に speakerKey、参加者に表示名）
 *
 * **文字起こしの後に走らせる。** 発言の区切りは Whisper が出した時刻を使う。
 * 自前で話者の切り替わりを探すより確実で、画面に出ている 1 行と 1 対 1 で
 * 対応するため、後から手で直すのも素直になる。
 *
 * 手で直した割り当ては上書きしない（edited が立っている発言は触らない）。
 * 人が直したものを機械が戻すのは、最も信頼を損なう壊れ方。
 */

import { createLogger } from '../core/logger'
import type { MeetingParticipant, Segment } from '../core/types'
import { isActiveRecorderState, recordingStore } from '../session/RecordingController'
import { invalidateMeetings, settingsStore } from '../state/app'
import { createStore } from '../state/store'
import { assembleAudio, getMeeting, patchMeeting } from '../storage/meetings'
import { decodeToMono16k, releaseDecoder } from '../transcribe/decode'
import { isTranscribing, resolveSetup } from '../transcribe/TranscribeController'
import { checkSpeakerModel } from './catalog'
import { assignSpeakers, carryOverKeys, normalize, similarity } from './cluster'
import { EmbedCancelled, embedClip, releaseEmbedder } from './embed'
import { isEnrolling } from './enroll'
import { TARGET_SAMPLE_RATE } from './protocol'
import { listPeople, listVoiceprints } from '../storage/people'

const log = createLogger('diarize')

/**
 * 声の特徴を取るときの窓の長さ。
 *
 * 短すぎると声の特徴が出ない。長すぎても精度は上がらず時間だけ増える
 * （このモデルは数秒の音声で学習されている）。
 */
const MIN_CLIP_S = 1.0
const MAX_CLIP_S = 6.0

/**
 * これより短い発言は、寄せ集めの判断に**使わない**。
 *
 * 「はい」「そうですね」のような短い返事は声の特徴が安定せず、
 * これを混ぜると話者の境目が崩れる。捨てるのではなく、
 * まとまった後に一番近い話者へ寄せる。
 */
const WEAK_DURATION_S = 0.7

/**
 * 寄せ集めに渡す発言の上限。
 *
 * 寄せ集め（cluster.ts）は要素数の 3 乗で重くなり、メインスレッドで動く。
 * 実測（PC）で 600 件が約 0.3 秒。iPhone はその 3〜5 倍なので 1〜1.5 秒に収まる。
 * これを超えた分は間引いて、あとから重心への近さで割り当てる。
 *
 * 25 分程度の会議なら 300〜500 件で、間引きは働かない。
 */
const MAX_CLUSTER_INPUT = 600

/**
 * 拾い直しで標本へ足す上限。
 *
 * 寄せ集めは要素数の 3 乗で効くので、際限なく足すと 2 巡目で固まる。
 * 600 + 200 = 800 件は実測 0.8 秒（PC）／3〜4 秒（iPhone）で、
 * 元の 600 件 0.35 秒に対して許せる範囲。
 */
const MAX_MISSED_INPUT = 200

export type DiarizeStatus = 'idle' | 'preparing' | 'running' | 'done' | 'error' | 'cancelled'

export interface DiarizeSnapshot {
  status: DiarizeStatus
  meetingId?: string
  /** モデルの読み込み進捗。初回だけ時間がかかるので別に見せる。 */
  loading?: { file: string; ratio: number }
  /** 特徴を取り終えた発言の数。 */
  processed: number
  /** 対象の発言の数。 */
  total: number
  /** 見つかった話者の数。 */
  speakers?: number
  error?: string
  note?: string
  finishedAt?: number
}

const INITIAL: DiarizeSnapshot = { status: 'idle', processed: 0, total: 0 }

export const diarizeStore = createStore<DiarizeSnapshot>(INITIAL)

let cancelRequested = false
let cancelNote: string | undefined

export function isDiarizingStatus(status: DiarizeStatus): boolean {
  return status === 'preparing' || status === 'running'
}

export function isDiarizing(): boolean {
  return isDiarizingStatus(diarizeStore.get().status)
}

export function cancelDiarization(note?: string): void {
  if (!isDiarizing()) return
  cancelRequested = true
  cancelNote = note
  log.info('話者識別の中断を要求しました', note ? { note } : undefined)
}

export function dismissDiarizeResult(): void {
  if (isDiarizing()) return
  diarizeStore.set(INITIAL)
}

/**
 * 録音が始まったら降りる。
 *
 * 文字起こしと同じ理由。推論は CPU を張り付かせ、その裏で録音を続けると
 * チャンクの書き込みが遅れて、このアプリが最優先で守るもの（録音）が崩れる。
 */
function watchRecording(): () => void {
  let wasActive = isActiveRecorderState(recordingStore.get().state)
  return recordingStore.subscribe(() => {
    const active = isActiveRecorderState(recordingStore.get().state)
    if (active && !wasActive) {
      cancelDiarization('録音が始まったため中断しました。あとでやり直せます。')
    }
    wasActive = active
  })
}

// ---------------------------------------------------------------------------
// 音声の切り出し
// ---------------------------------------------------------------------------

/**
 * 発言の音声を切り出す範囲を決める。
 *
 * 短い発言は前後へ広げる。**足りない分を無音や繰り返しで埋めてはいけない**
 * （実際には無い音を作ることになり、その声の特徴として扱われる）。
 * 前後の音声は本物で、たいていは同じ人が話している。
 */
export function clipRange(
  startSample: number,
  endSample: number,
  totalSamples: number,
  sampleRate: number,
): { start: number; end: number } {
  const minSamples = Math.round(MIN_CLIP_S * sampleRate)
  const maxSamples = Math.round(MAX_CLIP_S * sampleRate)

  let start = Math.max(0, Math.min(startSample, totalSamples))
  let end = Math.max(start, Math.min(endSample, totalSamples))

  // 長すぎる発言は中央から取る（語頭と語尾より、中ほどの方が声が安定している）
  if (end - start > maxSamples) {
    const center = Math.round((start + end) / 2)
    start = Math.max(0, center - Math.round(maxSamples / 2))
    end = Math.min(totalSamples, start + maxSamples)
  }

  // 短すぎる発言は前後へ広げる
  if (end - start < minSamples) {
    const need = minSamples - (end - start)
    const before = Math.min(start, Math.ceil(need / 2))
    start -= before
    end = Math.min(totalSamples, end + (need - before))
    // 後ろが足りなければ前へ回す
    if (end - start < minSamples) start = Math.max(0, end - minSamples)
  }

  return { start, end }
}

// ---------------------------------------------------------------------------
// Worker とのやりとり
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 声紋との突き合わせ
// ---------------------------------------------------------------------------

/**
 * 登録済みの声紋と見なす類似度の下限。
 *
 * 寄せ集めの閾値（DEFAULT_THRESHOLD = 0.55）より高くしてある。
 * **人違いは「分けられない」より害が大きい。** 議事録に別人の名前が載ると、
 * 読み手はそれを事実として受け取る。分からなければ「話者 1」のままにする方がよい。
 */
const IDENTIFY_THRESHOLD = 0.62

export interface IdentifiedSpeaker {
  id: string
  name: string
  colorIndex: number
  similarity: number
}

/**
 * クラスタの重心を声紋と突き合わせて、誰なのかを決める。
 *
 * **1 人が 2 つの話者に割り当てられないようにする。** 似ている組から順に
 * 確定させ、使った人とクラスタは以降の候補から外す。そうしないと、
 * 声の似た 2 人が両方とも同じ名前になり、議事録が読めなくなる。
 */
export async function identifySpeakers(
  points: readonly Float32Array[],
): Promise<Map<string, IdentifiedSpeaker>> {
  const result = new Map<string, IdentifiedSpeaker>()
  const prints = await listVoiceprints()
  if (prints.length === 0 || points.length === 0) return result

  const people = new Map((await listPeople()).map((p) => [p.id, p]))

  /** すべての組み合わせの近さ。 */
  const pairs: { label: number; personId: string; score: number }[] = []
  for (let label = 0; label < points.length; label++) {
    for (const print of prints) {
      const person = people.get(print.id)
      if (!person) continue
      const score = similarity(points[label]!, print.vector)
      if (score >= IDENTIFY_THRESHOLD) pairs.push({ label, personId: print.id, score })
    }
  }
  pairs.sort((a, b) => b.score - a.score)

  const usedLabels = new Set<number>()
  const usedPeople = new Set<string>()
  for (const pair of pairs) {
    if (usedLabels.has(pair.label) || usedPeople.has(pair.personId)) continue
    const person = people.get(pair.personId)
    if (!person) continue
    usedLabels.add(pair.label)
    usedPeople.add(pair.personId)
    result.set(`S${pair.label}`, {
      id: person.id,
      name: person.name,
      colorIndex: person.colorIndex,
      similarity: pair.score,
    })
  }

  if (result.size > 0) {
    log.info('声紋から話者を特定しました', {
      matched: result.size,
      clusters: points.length,
      registered: prints.length,
    })
  }
  return result
}

/**
 * 録音中のタップ（目印）から、各クラスタが誰なのかを決める。
 *
 * **声紋より優先する。** 声紋は機械の推定だが、目印はその場にいた人が
 * 「いま話しているのはこの人」と指したもの。より確かな情報を後から
 * 上書きさせない。
 *
 * 押すのは発話の途中なので、目印の時刻を含む発言を探す。ぴったり含まれる
 * ものが無ければ、前後 NEAR の範囲で最も近い発言に寄せる（押すのが
 * 少し遅れるのはむしろ普通）。
 */
const HINT_NEAR_MS = 4000

export function assignHintsToClusters(
  hints: readonly { atMs: number; participantId: string }[],
  segments: readonly Segment[],
  labelOf: ReadonlyMap<number, number>,
): Map<number, string> {
  /** クラスタ番号 → 参加者 ID → 票数。 */
  const votes = new Map<number, Map<string, number>>()

  for (const hint of hints) {
    let best = -1
    let bestDistance = Infinity
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!
      if (hint.atMs >= segment.startMs && hint.atMs <= segment.endMs) {
        best = i
        bestDistance = 0
        break
      }
      /*
       * 前後で重みを変える。**押すのは声を聞いた後**なので、
       * 直前に終わった発言の方が、これから始まる発言より確からしい。
       * 対称に測ると、発言の切れ目で押したときに次の人へ付いてしまう。
       */
      const distance =
        hint.atMs < segment.startMs
          ? (segment.startMs - hint.atMs) * 1.5
          : (hint.atMs - segment.endMs) * 0.5
      if (distance < bestDistance) {
        bestDistance = distance
        best = i
      }
    }
    if (best < 0 || bestDistance > HINT_NEAR_MS) continue

    const label = labelOf.get(best)
    if (label === undefined) continue
    const perLabel = votes.get(label) ?? new Map<string, number>()
    perLabel.set(hint.participantId, (perLabel.get(hint.participantId) ?? 0) + 1)
    votes.set(label, perLabel)
  }

  /*
   * クラスタごとに最も票の多い人を採る。
   * 同数のときは決めない（取り違えるより「話者 1」のままの方がよい）。
   */
  const decided = new Map<number, string>()
  for (const [label, perLabel] of votes) {
    let top: string | undefined
    let topCount = 0
    let tied = false
    for (const [participantId, count] of perLabel) {
      if (count > topCount) {
        top = participantId
        topCount = count
        tied = false
      } else if (count === topCount) {
        tied = true
      }
    }
    if (top && !tied) decided.set(label, top)
  }
  return decided
}

// ---------------------------------------------------------------------------
// 本体
// ---------------------------------------------------------------------------

export interface DiarizeOptions {
  /** 話者の人数。分かっている場合に指定すると、声の似た人でも分けられる。 */
  expected?: number
}

/**
 * 話者識別を実行する。
 *
 * 既にある発言（segments）に speakerKey を付ける。文字起こしが無ければ何もしない。
 */
export async function startDiarization(
  meetingId: string,
  opts: DiarizeOptions = {},
): Promise<void> {
  if (isDiarizing()) {
    log.warn('すでに実行中のため要求を無視しました', { meetingId })
    return
  }

  if (isActiveRecorderState(recordingStore.get().state)) {
    diarizeStore.set({
      ...INITIAL,
      status: 'error',
      meetingId,
      error: '録音中は話者識別できません。録音を終えてから実行してください。',
      finishedAt: Date.now(),
    })
    return
  }

  /*
   * 文字起こしと同時に走らせない。
   *
   * 画面は「話者」の欄と「文字起こし」の欄が同じ会議詳細画面に並んでいて、
   * それぞれ自分の実行中しか見ていない。両方を走らせると次の 3 つが起きる。
   *
   *   1. 数百MBのモデルが 2 つ同時に載る（iPhone では他の操作ごと落ちる）
   *   2. 文字起こしの書き戻しは segments を丸ごと置き換えるため、
   *      **こちらが付けた話者がすべて消える**
   *   3. こちらの書き戻しは実行開始時の発言一覧を前提にしているので、
   *      その間に発言が入れ替わると別の発言に話者が付く
   *
   * 判定は各画面ではなくここに置く。画面ごとに書くと、片方だけ漏れる
   * （まさにそれで、この 2 つは互いを知らないまま並んでいた）。
   */
  if (isTranscribing()) {
    diarizeStore.set({
      ...INITIAL,
      status: 'error',
      meetingId,
      error: '文字起こしの実行中は話者識別できません。終わってから実行してください。',
      finishedAt: Date.now(),
    })
    return
  }

  /*
   * 声の登録の最中も始めない。enroll 側の isDiarizing() と対にする。
   *
   * 片側だけだと「登録を始める → 会議へ移動する（PeopleScreen は unmount する
   * が enrollVoice は走り続ける）→ 話者識別を開始」で、同じ Worker・同じ推論
   * セッションに 2 つのジョブが載る。さらに PeopleScreen の後片付けが立てた
   * 解放予約（releaseWanted）が、登録の完了で pending が 0 になった瞬間に
   * 発火して、**話者識別の途中で Worker を terminate する**。
   * 672bb12 で直した「26MB のモデルを読み直して固まる」が別経路で出る。
   */
  if (isEnrolling()) {
    diarizeStore.set({
      ...INITIAL,
      status: 'error',
      meetingId,
      error: '声の登録中は話者識別できません。登録が終わってから実行してください。',
      finishedAt: Date.now(),
    })
    return
  }

  cancelRequested = false
  cancelNote = undefined
  diarizeStore.set({ ...INITIAL, status: 'preparing', meetingId })
  const unwatchRecording = watchRecording()
  const startedAt = performance.now()

  try {
    const meeting = await getMeeting(meetingId)
    if (!meeting) throw new Error('会議が見つかりません')

    const segments = meeting.segments ?? []
    if (segments.length === 0) {
      throw new Error('先に文字起こしを実行してください（発言の区切りが必要です）')
    }

    const readiness = await checkSpeakerModel()
    if (!readiness.ready) {
      throw new Error(
        '話者モデルの準備が完了していません（設定 →「文字起こしモデル」から取得してください）',
      )
    }

    // 推論エンジンの在り処と使うバックエンドは文字起こしと同じ判定を使う
    const setup = await resolveSetup()
    const verbose = settingsStore.get().settings.verboseLogging

    const assembled = await assembleAudio(meetingId)
    if (assembled.parts.length === 0) throw new Error('音声がありません')

    diarizeStore.patch({ status: 'running', total: segments.length })

    /** 発言の番号 → ベクトル。 */
    const vectors = new Map<number, Float32Array>()
    /** 短くて寄せ集めに使えない発言の番号。 */
    const weak = new Set<number>()
    let processed = 0

    /*
     * パートごとにデコードして、そのパートに入る発言だけを処理する。
     *
     * 発言の順にパートを引き直すと、パートをまたぐたびに数十MBの
     * デコードをやり直すことになる。
     */
    for (const [order, part] of assembled.parts.entries()) {
      if (cancelRequested) break

      /*
       * 区切りは「次のパートの開始」にする。パート自身の終了時刻ではない。
       *
       * 長さで区切ったパートは次のパートと **0.3 秒ほど重なっている**
       * （録音側が、切り替えで音を落とさないよう重ねている）。
       * 終了時刻で区切ると、境目の発言が 2 つのパートの両方に当たり、
       * 同じ発言の特徴を 2 回取ることになる（26MB のモデルを通す処理を
       * 無駄に走らせる）。
       *
       * 次のパートを境にすれば重なりが無くなり、しかも境目の発言は
       * **後のパート側**に入る。そちらには発言の全体が入っているので、
       * 声の特徴もそちらの方が正確に取れる。
       */
      const nextStartMs = assembled.parts[order + 1]?.startMs ?? Infinity

      // このパートが受け持つ発言
      const targets = segments
        .map((segment, index) => ({ segment, index }))
        .filter(
          ({ segment }) => segment.startMs >= part.startMs && segment.startMs < nextStartMs,
        )
      if (targets.length === 0) continue

      const pcm = await decodeToMono16k(part.blob)

      for (const { segment, index } of targets) {
        if (cancelRequested) break

        const startSample = Math.round(((segment.startMs - part.startMs) / 1000) * TARGET_SAMPLE_RATE)
        const endSample = Math.round(((segment.endMs - part.startMs) / 1000) * TARGET_SAMPLE_RATE)
        const range = clipRange(startSample, endSample, pcm.length, TARGET_SAMPLE_RATE)
        if (range.end - range.start <= 0) continue

        if ((segment.endMs - segment.startMs) / 1000 < WEAK_DURATION_S) weak.add(index)

        let vector: Float32Array
        try {
          vector = await embedClip(
            // 転送するので独立した複写を渡す（元の PCM を切り離さない）
            pcm.slice(range.start, range.end),
            { ...setup, verbose },
            {
              isCancelled: () => cancelRequested,
              onLoading: (file, ratio) => diarizeStore.patch({ loading: { file, ratio } }),
            },
          )
        } catch (err) {
          // 中断は失敗ではない。ここまでの結果を使って先へ進む
          if (err instanceof EmbedCancelled) break
          throw err
        }

        vectors.set(index, normalize(vector))
        processed += 1
        diarizeStore.patch({ processed, loading: undefined })
      }
    }

    /** 中断で降りるときの後始末。2 か所から呼ぶので closure にしてある。 */
    const finishCancelled = () => {
      diarizeStore.set({
        status: 'cancelled',
        meetingId,
        ...(cancelNote ? { note: cancelNote } : {}),
        processed,
        total: segments.length,
        finishedAt: Date.now(),
      })
    }

    if (cancelRequested) {
      finishCancelled()
      return
    }

    if (vectors.size === 0) {
      throw new Error('声の特徴を取り出せませんでした')
    }

    /*
     * 寄せ集める。短い発言は判断に使わず、まとまった後に近い方へ寄せる。
     *
     * 多すぎる場合は間引く。寄せ集めは要素数の 3 乗で重くなり、しかも
     * メインスレッドで動く（実測: 1200 件で 3 秒、2000 件で 14 秒。
     * iPhone はさらに 3〜5 倍）。間引いた発言も捨てず、下で重心への
     * 近さから割り当てる。詳しくは cluster.ts の thinOut を参照。
     */
    const strongIndexes = [...vectors.keys()].filter((i) => !weak.has(i)).sort((a, b) => a - b)
    const candidates =
      strongIndexes.length > 0 ? strongIndexes : [...vectors.keys()].sort((a, b) => a - b)
    const assigned = assignSpeakers(vectors, strongIndexes, {
      limit: MAX_CLUSTER_INPUT,
      missedLimit: MAX_MISSED_INPUT,
      ...(opts.expected ? { expected: opts.expected } : {}),
    })
    if (assigned.sampled.length < candidates.length) {
      log.info('発言が多いため、寄せ集めに使う数を間引きました', {
        from: candidates.length,
        to: assigned.sampled.length,
      })
    }
    if (assigned.addedByMissedPass > 0) {
      log.info('どの声にも似ていない発言があったため、寄せ集めをやり直しました', {
        added: assigned.addedByMissedPass,
      })
    }
    const result = { count: assigned.count, lastMergedSimilarity: assigned.lastMergedSimilarity }
    const labelOf = assigned.labels
    const points = assigned.points

    // 登録済みの声紋と突き合わせて、分かるものには実名を付ける
    const identified = await identifySpeakers(points)

    /*
     * 録音中のタップ（目印）があれば、そちらで上書きする。
     * その場にいた人の判断は、声紋の推定より確かなもの。
     */
    const hints = meeting.speakerHints ?? []
    if (hints.length > 0) {
      const people = new Map((await listPeople()).map((p) => [p.id, p]))
      const decided = assignHintsToClusters(hints, segments, labelOf)
      for (const [label, participantId] of decided) {
        const person = people.get(participantId)
        if (!person) continue
        identified.set(`S${label}`, {
          id: person.id,
          name: person.name,
          colorIndex: person.colorIndex,
          similarity: 1,
        })
      }
      if (decided.size > 0) {
        log.info('録音中のタップから話者を決めました', {
          hints: hints.length,
          decided: decided.size,
        })
      }
    }

    /*
     * 書き戻す。
     *
     * 手で直した発言（edited）は触らない。人が直したものを機械が戻すのは
     * 最も信頼を損なう壊れ方で、しかも直したことに気付けない。
     */
    /*
     * 書き戻しは **発言 ID** で引く。配列の添字ではない。
     *
     * labelOf は実行を始めた時点の一覧に対する添字で作られている。
     * 書き戻しは patchMeeting が読み直した最新の一覧に対して行うので、
     * その間に発言の数や並びが変わっていると **別の発言に話者が付く**。
     * 実行には数分かかるため、途中で何かが起きる余地は十分にある。
     * ID で引けば、入れ替わっていた場合は「付かない」で済む。
     */
    const labelBySegmentId = new Map<string, number>()
    for (const [index, label] of labelOf) {
      const segmentId = segments[index]?.id
      if (segmentId) labelBySegmentId.set(segmentId, label)
    }

    /*
     * **書き戻しの直前でもう一度中断を見る。**
     *
     * 上のチェック（特徴取りの直後）から identifySpeakers と listPeople の
     * await をまたぐあいだに、録音の開始（watchRecording）や「中断する」の
     * 押下でフラグが立ちうる。ここで見ないと要求が捨てられ、そのまま 'done' に
     * なる。とくに録音が始まった場合は、**このアプリが最優先で守るものが
     * 立ち上がるまさにその瞬間に**、会議レコードへの書き込みを走らせることになる。
     *
     * 寄せ集めの前には置かない。そこまでは await が 1 つも無い同期区間なので、
     * 上で読んだ値と必ず同じになる（恒真の分岐にしかならない）。
     */
    if (cancelRequested) {
      finishCancelled()
      return
    }

    const used = new Set<string>()
    await patchMeeting(meetingId, (m) => {
      const before = m.segments ?? []

      /*
       * ラベル番号をそのままキーにしない。
       *
       * clusterSpeakers のラベルは「標本の中で最初に現れた順」なので、
       * 人数の指定を変えると **同じ S1 が別人を指す**。前回のキーをそのまま
       * 使い回すと、手で直した発言（前回の S1）と今回のクラスタ 1（別人）が
       * 同じキーに混ざり、前回付けた名前が両方に付く。
       * 参加者は speakerKey だけで引くので、意味が変わったことを検知できない。
       *
       * 前回との重なりでキーを決め直す（詳しくは cluster.ts の carryOverKeys）。
       */
      const { keyOfLabel, labelOfKey } = carryOverKeys(
        before.map((seg) => ({
          id: seg.id,
          ...(seg.speakerKey ? { speakerKey: seg.speakerKey } : {}),
          fixed: seg.speakerEdited ?? Boolean(seg.edited),
        })),
        labelBySegmentId,
      )

      const next: Segment[] = before.map((segment) => {
        /*
         * 人が話者を直した発言は動かさない。
         *
         * 見るのは speakerEdited であって edited ではない。edited は
         * **本文**を直した印で、以前ここが edited を見ていたために
         * 「誤変換を 1 文字直した発言だけ、割り当て直しても古い話者のまま」
         * という形で残っていた。
         *
         * speakerEdited が無い記録（この印より前のもの）は区別が付かないので、
         * 従来どおり edited で守る。機械が人の修正を戻すより、
         * 余分に守って手で直してもらう方が害が小さい。
         */
        const speakerFixedByHand = segment.speakerEdited ?? Boolean(segment.edited)
        if (speakerFixedByHand && segment.speakerKey) {
          used.add(segment.speakerKey)
          return segment
        }
        const label = labelBySegmentId.get(segment.id)
        if (label === undefined) return segment
        const speakerKey = keyOfLabel.get(label) ?? `S${label}`
        used.add(speakerKey)
        return { ...segment, speakerKey }
      })

      /*
       * 参加者の一覧を作る。既にある表示名は残す。
       * 名前を付けた後に再実行しても付け直さずに済むようにするため。
       */
      const existing = new Map(
        m.participants.filter((p) => p.speakerKey).map((p) => [p.speakerKey!, p]),
      )
      const participants: MeetingParticipant[] = [...used]
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
        .map((speakerKey, order) => {
          const prev = existing.get(speakerKey)
          /*
           * 声紋と目印の照合はラベル空間（`S${label}`）で作ってあるので、
           * キーを付け替えたぶんは引き直す。
           */
          const matchLabel = labelOfKey.get(speakerKey)
          const match = matchLabel === undefined ? undefined : identified.get(`S${matchLabel}`)

          /*
           * 声紋で分かった名前を優先する。ただし**人が付けた名前は上書きしない**。
           * 手で「田中」と直したものを、機械が「鈴木」に戻すのが最悪の形。
           *
           * 条件が「participantId が付いていれば機械由来」だけだった頃、
           * まさにその最悪の形が起きていた。renameSpeaker は participantId を
           * 残したまま名前だけ変えるので、声紋で誤って「鈴木」と付いたものを
           * 「田中」に直しても、割り当て直すたびに「鈴木」へ戻っていた。
           * nameEdited を見て、直したものは触らない。
           *
           * participantId は消さない。名前の直しは「別人だった」とは限らず、
           * 「田中」を「田中部長」にするような書き換えもある。名簿との
           * 結び付きまで切ると、次からその人だと分からなくなる。
           */
          if (match && (!prev || (prev.participantId && !prev.nameEdited))) {
            return {
              speakerKey,
              displayName: match.name,
              colorIndex: match.colorIndex,
              participantId: match.id,
            }
          }
          return (
            prev ?? {
              speakerKey,
              displayName: `話者 ${order + 1}`,
              colorIndex: order,
            }
          )
        })
      // 話者に紐づかない参加者（手で足したもの）は残す
      const unlinked = m.participants.filter((p) => !p.speakerKey)

      return { ...m, segments: next, participants: [...participants, ...unlinked] }
    })
    invalidateMeetings()

    diarizeStore.set({
      status: 'done',
      meetingId,
      processed,
      total: segments.length,
      speakers: result.count,
      finishedAt: Date.now(),
    })
    log.info('話者識別が完了しました', {
      meetingId,
      segments: segments.length,
      embedded: vectors.size,
      weak: weak.size,
      speakers: result.count,
      identified: identified.size,
      lastMergedSimilarity: Number(result.lastMergedSimilarity.toFixed(3)),
      elapsedMs: Math.round(performance.now() - startedAt),
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    log.error('話者識別に失敗しました', { meetingId, message })
    diarizeStore.set({
      status: 'error',
      meetingId,
      processed: diarizeStore.get().processed,
      total: diarizeStore.get().total,
      error: message,
      finishedAt: Date.now(),
    })
  } finally {
    unwatchRecording()
    cancelRequested = false
    cancelNote = undefined
    /*
     * Worker は毎回終了させる。モデル（26MB）とセッションを抱えたまま
     * 残すと、他の操作に使えるメモリが減る。
     */
    releaseEmbedder()
    await releaseDecoder()
  }
}

/**
 * 発言の話者を手で付け替える。
 *
 * speakerEdited を立てるのは、後で割り当て直したときに機械が戻さないため。
 * **edited（本文を直した印）は立てない。** 兼ねると、話者を直しただけの発言が
 * 文字起こしのやり直しでも上書きされなくなる。
 *
 * speakerKey に undefined を渡すと「話者を外す」。以前は
 * `...(speakerKey ? { speakerKey } : {})` と書いていたため、undefined を
 * 渡しても古い話者が残ったまま印だけ立ち、その発言が永久に更新されなくなる
 * 形だった（当時の呼び出し元は undefined を渡さなかったので実害は無い）。
 */
export async function assignSpeaker(
  meetingId: string,
  segmentId: string,
  speakerKey: string | undefined,
): Promise<void> {
  await patchMeeting(meetingId, (m) => ({
    ...m,
    segments: (m.segments ?? []).map((segment) =>
      segment.id === segmentId
        ? { ...segment, speakerKey, speakerEdited: true }
        : segment,
    ),
  }))
  invalidateMeetings()
}

/**
 * ある話者の発言を、まとめて別の話者へ移す。
 *
 * 声の聞き分けが 1 人ぶん丸ごと外れることがある（似た声の 2 人が
 * 入れ替わる、など）。1 件ずつ直すのは現実的ではないので、
 * 「この話者の発言をすべて〜に変更」を用意する。
 *
 * 移した発言には speakerEdited を立てる。次に割り当て直したときに
 * 機械が戻さないようにするため。**edited（本文を直した印）は立てない。**
 */
export async function mergeSpeakers(
  meetingId: string,
  fromKey: string,
  toKey: string,
): Promise<number> {
  if (fromKey === toKey) return 0
  let moved = 0

  await patchMeeting(meetingId, (m) => {
    const segments = (m.segments ?? []).map((segment) => {
      if (segment.speakerKey !== fromKey) return segment
      moved += 1
      // 話者だけを直した印。本文は触っていないので edited は立てない
      return { ...segment, speakerKey: toKey, speakerEdited: true }
    })

    /*
     * 空になった話者は一覧から外す。残すと「0 件の発言」の話者が並び、
     * 参加者として書き出しにも載ってしまう。
     */
    const stillUsed = new Set(segments.map((seg) => seg.speakerKey).filter(Boolean))
    const participants = m.participants.filter(
      (p) => !p.speakerKey || stillUsed.has(p.speakerKey),
    )
    return { ...m, segments, participants }
  })

  invalidateMeetings()
  log.info('話者をまとめました', { meetingId, fromKey, toKey, moved })
  return moved
}

/** 参加者の表示名を変える。 */
export async function renameSpeaker(
  meetingId: string,
  speakerKey: string,
  displayName: string,
): Promise<void> {
  const name = displayName.trim().slice(0, 40)
  if (!name) return
  await patchMeeting(meetingId, (m) => ({
    ...m,
    participants: m.participants.map((p) =>
      // nameEdited を立てないと、声紋で当たった名前が次の割り当て直しで戻る
      p.speakerKey === speakerKey ? { ...p, displayName: name, nameEdited: true } : p,
    ),
  }))
  invalidateMeetings()
}
