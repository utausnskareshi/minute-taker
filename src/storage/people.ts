/**
 * メンバー名簿と声紋の保存。
 *
 * 会議をまたいで同じ人を指せるようにする。声紋を登録すると、話者分離が
 * 「分離」（この声とこの声は別人）から「識別」（この声は田中さん）に変わる。
 *
 * ## 声紋は端末から出さない
 *
 * 声の特徴ベクトルは生体情報にあたる。**外部へ送る経路は作らない。**
 * バックアップにも含めない（storage/backup.ts は meetings / chunks /
 * 用語集 / 設定だけを入れる）。端末を換えるときは登録し直してもらう。
 * 5 秒の録音なので、それが最も安全で、手間も小さい。
 */

import { createLogger } from '../core/logger'
import { shortId } from '../core/ids'
import type { Participant } from '../core/types'
import { read, req, STORE, write } from './db'

const log = createLogger('people')

/** 1 人につき覚えておく声の数。 */
const MAX_SAMPLES = 5

/** 名前の長さの上限。 */
const MAX_NAME = 40

export interface Voiceprint {
  /** Participant.id と同じ値にする（1 人 1 件）。 */
  id: string
  /**
   * 登録した声の平均（L2 正規化済み）。照合はこれとの余弦で行う。
   */
  vector: Float32Array
  /** 何回ぶんの登録を平均したか。 */
  sampleCount: number
  /**
   * 個々の登録ベクトル。**平均だけでなく元も残す。**
   * 残しておかないと、1 件だけ取り消したいときに全部を録り直すことになる。
   */
  samples: Float32Array[]
  createdAt: number
  updatedAt: number
}

// ---------------------------------------------------------------------------
// 名簿
// ---------------------------------------------------------------------------

export function sanitizePersonName(name: string): string {
  return name.replace(/\s+/g, ' ').trim().slice(0, MAX_NAME)
}

export async function listPeople(): Promise<Participant[]> {
  const people = await read(STORE.participants, async (tx) =>
    req<Participant[]>(tx.objectStore(STORE.participants).getAll()),
  )
  return people.sort((a, b) => a.createdAt - b.createdAt)
}

export async function addPerson(name: string, role?: string): Promise<Participant> {
  const clean = sanitizePersonName(name)
  if (!clean) throw new Error('名前を入力してください')

  const existing = await listPeople()
  if (existing.some((p) => p.name === clean)) {
    throw new Error(`「${clean}」はすでに登録されています`)
  }

  const now = Date.now()
  const person: Participant = {
    id: shortId('pp'),
    name: clean,
    ...(role?.trim() ? { role: role.trim().slice(0, MAX_NAME) } : {}),
    // 色は登録順に配る。話者の色分け（speaker-dot）と同じ 6 色
    colorIndex: existing.length % 6,
    createdAt: now,
    updatedAt: now,
  }
  await write(STORE.participants, async (tx) => {
    tx.objectStore(STORE.participants).put(person)
  })
  log.info('メンバーを追加しました', { id: person.id, name: clean })
  return person
}

export async function renamePerson(id: string, name: string): Promise<void> {
  const clean = sanitizePersonName(name)
  if (!clean) return
  await write(STORE.participants, async (tx) => {
    const store = tx.objectStore(STORE.participants)
    const current = await req<Participant | undefined>(store.get(id))
    if (!current) return
    store.put({ ...current, name: clean, updatedAt: Date.now() })
  })
}

/**
 * メンバーを削除する。声紋も一緒に消す。
 *
 * 声紋だけが残ると、名前の無い声の特徴が端末に残り続ける。
 * 生体情報にあたるものを、消したつもりで残してはいけない。
 */
export async function removePerson(id: string): Promise<void> {
  await write([STORE.participants, STORE.voiceprints], async (tx) => {
    tx.objectStore(STORE.participants).delete(id)
    tx.objectStore(STORE.voiceprints).delete(id)
  })
  log.info('メンバーを削除しました', { id })
}

// ---------------------------------------------------------------------------
// 声紋
// ---------------------------------------------------------------------------

export async function listVoiceprints(): Promise<Voiceprint[]> {
  return read(STORE.voiceprints, async (tx) =>
    req<Voiceprint[]>(tx.objectStore(STORE.voiceprints).getAll()),
  )
}

export async function getVoiceprint(participantId: string): Promise<Voiceprint | undefined> {
  return read(STORE.voiceprints, async (tx) =>
    req<Voiceprint | undefined>(tx.objectStore(STORE.voiceprints).get(participantId)),
  )
}

/** 平均を取り直す。呼び出し側で正規化した結果を渡してもらう。 */
function averageOf(samples: Float32Array[], normalize: (v: Float32Array) => Float32Array): Float32Array {
  const dim = samples[0]?.length ?? 0
  const sum = new Float32Array(dim)
  for (const sample of samples) {
    for (let i = 0; i < dim; i++) sum[i]! += sample[i]!
  }
  return normalize(sum)
}

/**
 * 声を 1 つ登録する（追加。上書きではない）。
 *
 * 同じ人の声でも、話し方や距離で特徴は動く。何回か登録して平均した方が
 * 照合が安定する。古いものから捨てて上限を保つ。
 */
export async function addVoiceSample(
  participantId: string,
  vector: Float32Array,
  normalize: (v: Float32Array) => Float32Array,
): Promise<Voiceprint> {
  const now = Date.now()
  const current = await getVoiceprint(participantId)
  const samples = [...(current?.samples ?? []), vector].slice(-MAX_SAMPLES)

  const print: Voiceprint = {
    id: participantId,
    vector: averageOf(samples, normalize),
    sampleCount: samples.length,
    samples,
    createdAt: current?.createdAt ?? now,
    updatedAt: now,
  }

  await write([STORE.voiceprints, STORE.participants], async (tx) => {
    tx.objectStore(STORE.voiceprints).put(print)
    // 名簿側にも「声紋あり」を残す（一覧で登録済みが分かるように）
    const store = tx.objectStore(STORE.participants)
    const person = await req<Participant | undefined>(store.get(participantId))
    if (person) store.put({ ...person, voiceprintId: participantId, updatedAt: now })
  })

  log.info('声を登録しました', { participantId, samples: samples.length })
  return print
}

/** 声紋だけを消す（メンバーは残す）。 */
export async function removeVoiceprint(participantId: string): Promise<void> {
  await write([STORE.voiceprints, STORE.participants], async (tx) => {
    tx.objectStore(STORE.voiceprints).delete(participantId)
    const store = tx.objectStore(STORE.participants)
    const person = await req<Participant | undefined>(store.get(participantId))
    if (person) {
      const next = { ...person, updatedAt: Date.now() }
      delete next.voiceprintId
      store.put(next)
    }
  })
  log.info('声紋を削除しました', { participantId })
}
