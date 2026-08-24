/**
 * 声のベクトルを話者ごとにまとめる。
 *
 * 入力は発言ごとの埋め込みベクトル（L2 正規化済み）。出力は「どの発言が
 * 同じ人か」を表す番号。**話者の人数は与えられない前提**で組む必要がある。
 *
 * ## 方式
 *
 * 階層的クラスタリング（凝集型・平均連結）。近いものから順に束ね、
 * これ以上近いものが無くなったら止める。
 *
 * k-means を使わないのは、人数を先に決めないといけないため。会議の参加者は
 * 分かっていることも多いが、「全員が話すとは限らない」「予定外の人が発言する」
 * ので、人数を必須にすると外したときに黙って壊れる。
 *
 * 平均連結（クラスタ間の全組み合わせの平均）を使うのは、単連結（最短距離）だと
 * 声の似た 2 人が 1 か所の偶然で繋がってしまい（鎖状に伸びる）、
 * 完全連結（最長距離）だと同じ人の声が語調の違いで分かれるため。
 *
 * ## 人数を指定できるようにしてある
 *
 * 閾値だけに頼ると、マイクの位置や部屋の響きで結果が変わる。会議の参加者数は
 * 利用者が知っているので、指定できれば最も強い手がかりになる。
 * 指定があれば閾値を無視してその数まで束ねる。
 */

/** 同一話者と見なすコサイン類似度の下限。 */
export const DEFAULT_THRESHOLD = 0.55

/**
 * 人数の指定が無い場合の上限。
 *
 * 閾値だけで判断すると、雑音や声の揺れで話者が際限なく増えることがある。
 * 「20 人が別々に話した議事録」は読めないので歯止めを置く。
 */
export const MAX_SPEAKERS = 10

export interface ClusterOptions {
  /** 同一話者と見なす類似度の下限。 */
  threshold?: number
  /** 話者の人数。分かっている場合に指定すると、閾値より優先する。 */
  expected?: number
  /** 人数の指定が無い場合の上限。 */
  maxSpeakers?: number
}

export interface ClusterResult {
  /** vectors と同じ順で、0 から始まる話者番号。 */
  labels: number[]
  /** 話者の数。 */
  count: number
  /**
   * 最後に束ねたときの類似度。
   *
   * 閾値の妥当性を後から検証するために返す。指定人数まで束ねた場合、
   * この値が閾値を大きく下回っていれば「人数の指定が実際と合っていない」
   * 疑いがある（別人を無理に同じ人にした）。
   */
  lastMergedSimilarity: number
}

/** L2 正規化。ベクトルの長さを 1 に揃えると、内積がそのまま余弦になる。 */
export function normalize(vector: Float32Array): Float32Array {
  let sum = 0
  for (let i = 0; i < vector.length; i++) sum += vector[i]! * vector[i]!
  const length = Math.sqrt(sum)
  /*
   * 長さ 0 のベクトルはそのまま返す。
   * 割ると NaN で埋まり、以降の距離計算がすべて無意味になる
   * （NaN は比較が常に false なので、束ねられずに全部が別人になる）。
   */
  if (!Number.isFinite(length) || length === 0) return vector
  const out = new Float32Array(vector.length)
  for (let i = 0; i < vector.length; i++) out[i] = vector[i]! / length
  return out
}

/** 正規化済みベクトルどうしの余弦類似度（＝内積）。 */
export function similarity(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < n; i++) sum += a[i]! * b[i]!
  return sum
}

/**
 * 話者ごとにまとめる。
 *
 * @param vectors L2 正規化済みの埋め込み。呼び出し側で normalize を通しておく
 */
export function clusterSpeakers(
  vectors: readonly Float32Array[],
  opts: ClusterOptions = {},
): ClusterResult {
  const n = vectors.length
  if (n === 0) return { labels: [], count: 0, lastMergedSimilarity: 1 }
  if (n === 1) return { labels: [0], count: 1, lastMergedSimilarity: 1 }

  const threshold = opts.threshold ?? DEFAULT_THRESHOLD
  const maxSpeakers = Math.max(1, opts.maxSpeakers ?? MAX_SPEAKERS)
  const expected = opts.expected && opts.expected > 0 ? Math.min(opts.expected, n) : undefined

  /** 各クラスタに属する要素の番号。空になったクラスタは null にする。 */
  const members: (number[] | null)[] = vectors.map((_, i) => [i])
  /** クラスタ間の類似度（平均連結）。sim[i][j] は i < j のときだけ使う。 */
  const sim: number[][] = []
  for (let i = 0; i < n; i++) {
    sim.push(new Array<number>(n).fill(0))
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const value = similarity(vectors[i]!, vectors[j]!)
      sim[i]![j] = value
      sim[j]![i] = value
    }
  }

  let count = n
  let lastMergedSimilarity = 1

  for (;;) {
    if (count <= 1) break

    // 最も近い組を探す
    let bestI = -1
    let bestJ = -1
    let best = -Infinity
    for (let i = 0; i < n; i++) {
      if (!members[i]) continue
      for (let j = i + 1; j < n; j++) {
        if (!members[j]) continue
        const value = sim[i]![j]!
        if (value > best) {
          best = value
          bestI = i
          bestJ = j
        }
      }
    }
    if (bestI < 0 || bestJ < 0) break

    /*
     * 束ねるかどうかの判断。
     *
     *   - 人数の指定があれば、その数になるまで束ねる（閾値より優先）
     *   - 指定が無ければ、閾値を上回る間だけ束ねる
     *   - ただし上限を超えている間は、閾値を下回っても束ねる
     */
    const mustMerge = expected !== undefined ? count > expected : count > maxSpeakers
    if (!mustMerge) {
      if (expected !== undefined) break
      if (best < threshold) break
    }

    const a = members[bestI]!
    const b = members[bestJ]!
    const sizeA = a.length
    const sizeB = b.length

    // 平均連結の更新: 束ねた後の類似度は、要素数で重み付けした平均になる
    for (let k = 0; k < n; k++) {
      if (k === bestI || k === bestJ || !members[k]) continue
      const merged = (sizeA * sim[bestI]![k]! + sizeB * sim[bestJ]![k]!) / (sizeA + sizeB)
      sim[bestI]![k] = merged
      sim[k]![bestI] = merged
    }

    members[bestI] = [...a, ...b]
    members[bestJ] = null
    count -= 1
    lastMergedSimilarity = best
  }

  /*
   * 番号を振る。**最初に現れた順**にする。
   *
   * クラスタの内部順ではなく発言の時刻順に「話者 1、話者 2」と並ぶので、
   * 画面と書き出しで番号が読み手の直感と合う。
   */
  const labels = new Array<number>(n).fill(-1)
  let next = 0
  for (let i = 0; i < n; i++) {
    if (labels[i] !== -1) continue
    const group = members.find((m) => m?.includes(i))
    const label = next++
    for (const index of group ?? [i]) labels[index] = label
  }

  return { labels, count: next, lastMergedSimilarity }
}

/** carryOverKeys に渡す、前回の発言 1 件ぶん。 */
export interface PrevSegment {
  id: string
  /** 前回付いていた話者のキー。 */
  speakerKey?: string
  /** 話者を人が直したか。直したものはキーを動かさない。 */
  fixed: boolean
}

/**
 * 今回のラベルに、前回の話者キーを引き継がせる。
 *
 * **なぜ要るか。** clusterSpeakers のラベルは「標本の中で最初に現れた順」なので、
 * 人数の指定を変えたり発言が増えたりすると、**同じ S1 が別人を指す**。
 * ラベル番号をそのままキーにしていると、次のことが起きる。
 *
 *   1. 自動で実行 → S1 に「鈴木」と名前を付け、数件を手で S1 に直す
 *   2. 「4 人」と指定してやり直す
 *   3. 手で直した発言（旧 S1 ＝ 真2・真3）と、新しいクラスタ 1（真1）が
 *      **同じ S1 にまとまり**、前回の名前「鈴木」が両方に付く
 *
 * 参加者は speakerKey だけで引くので、意味が変わったことを検知できない。
 *
 * ここでは「今回のクラスタが、前回のどのキーと最も重なるか」を数える。
 * 過半を占めるならそのキーを引き継ぐ（＝同じ人なので名前もそのまま残る）。
 * 過半に届かない、あるいは既に取られているなら、**誰も使っていない新しいキー**を
 * 与える。手で直した発言が握っているキーは避ける。
 *
 * 純粋な計算にしてあるのは Node から確かめられるようにするため。
 *
 * @param labelOf 発言 ID → 今回のラベル。標本外の発言も含む（重心で寄せた結果）
 */
export function carryOverKeys(
  before: readonly PrevSegment[],
  labelOf: ReadonlyMap<string, number>,
): { keyOfLabel: Map<number, string>; labelOfKey: Map<string, number> } {
  /** 手で直した発言が握っているキー。新しいキーとして再利用してはいけない。 */
  const heldByHand = new Set<string>()
  for (const seg of before) {
    if (seg.fixed && seg.speakerKey) heldByHand.add(seg.speakerKey)
  }

  /** ラベル → （前回のキー → 件数）。手で直した発言は投票に入れない。 */
  const votes = new Map<number, Map<string, number>>()
  /** ラベル → 今回そのラベルが付いた件数（手直しを除く）。 */
  const sizeOf = new Map<number, number>()
  for (const seg of before) {
    if (seg.fixed && seg.speakerKey) continue
    const label = labelOf.get(seg.id)
    if (label === undefined) continue
    sizeOf.set(label, (sizeOf.get(label) ?? 0) + 1)
    if (!seg.speakerKey) continue
    const perLabel = votes.get(label) ?? new Map<string, number>()
    perLabel.set(seg.speakerKey, (perLabel.get(seg.speakerKey) ?? 0) + 1)
    votes.set(label, perLabel)
  }

  const keyOfLabel = new Map<number, string>()
  const labelOfKey = new Map<string, number>()
  const taken = new Set<string>()
  let free = 0
  for (const label of [...sizeOf.keys()].sort((a, b) => a - b)) {
    let top: string | undefined
    let topCount = 0
    for (const [key, count] of votes.get(label) ?? []) {
      if (count > topCount) {
        top = key
        topCount = count
      }
    }
    let key: string
    /*
     * 手直しが握っているキーへ引き継ぐのは**正しい**。過半がそのキーだった
     * ということは同じ人を指しているので、合流させないと 1 人が 2 つに割れる。
     * heldByHand を避けるのは「新しいキーを配るとき」だけ。
     */
    if (top && topCount * 2 > (sizeOf.get(label) ?? 0) && !taken.has(top)) {
      key = top
    } else {
      while (taken.has(`S${free}`) || heldByHand.has(`S${free}`)) free += 1
      key = `S${free}`
    }
    taken.add(key)
    keyOfLabel.set(label, key)
    labelOfKey.set(key, label)
  }
  return { keyOfLabel, labelOfKey }
}

/** 話者の割り当て（間引き → 寄せ集め → 拾い直し → 残りを重心へ）の設定。 */
export interface AssignOptions extends ClusterOptions {
  /** 寄せ集めに使う要素数の上限。3 乗で効くので必ず要る。 */
  limit: number
  /** 拾い直しで標本へ足す上限。 */
  missedLimit: number
}

export interface AssignResult {
  /** 入力の索引 → 話者ラベル。 */
  labels: Map<number, number>
  count: number
  points: Float32Array[]
  /** 寄せ集めに実際に使った索引。 */
  sampled: number[]
  /** 拾い直しで標本へ足した数。0 なら 2 巡目は走っていない。 */
  addedByMissedPass: number
  lastMergedSimilarity: number
}

/**
 * すべての発言に話者を割り当てる。
 *
 * DiarizeController から切り出してある。**中に判断が 4 つあり、
 * どれも壊れ方が「気付けない」形**なので、Node から実行して確かめられる
 * ところに置いておきたい（scripts/test_cluster.mjs）。
 *
 * 手順:
 *
 *   1. 寄せ集めに使う標本を選ぶ（thinOut。3 乗で効くので上限が要る）
 *   2. 標本を寄せ集めて重心を出す
 *   3. **どの重心にも似ていない発言があれば、標本へ足して 1 度だけやり直す**
 *   4. 標本外の残りを、いちばん近い重心へ寄せる
 *
 * 3 が無かったとき何が起きたかは thinOut のコメントに書いた。
 */
export function assignSpeakers(
  vectors: ReadonlyMap<number, Float32Array>,
  strong: readonly number[],
  opts: AssignOptions,
): AssignResult {
  const all = [...vectors.keys()].sort((a, b) => a - b)
  const candidates = strong.length > 0 ? [...strong].sort((a, b) => a - b) : all
  const clusterOptions: ClusterOptions = opts.expected ? { expected: opts.expected } : {}
  const vec = (i: number) => vectors.get(i)!

  let sampled = thinOut(candidates, opts.limit)
  let result = clusterSpeakers(sampled.map(vec), clusterOptions)
  let points = centroids(sampled.map(vec), result.labels, result.count)

  /*
   * 拾い直し。
   *
   * 標本に入らなかった発言のうち、**どの重心にも DEFAULT_THRESHOLD まで
   * 届かない**ものを集める。これは「標本に現れなかった話者」の候補で、
   * そのまま近いだけの他人へ寄せると議事録からその人が消える。
   *
   * 短い発言（strong に含まれないもの）は足さない。短い区間の埋め込みは
   * 当てにならず、判断に使わないという前提を崩すため。
   */
  const inSample = new Set(sampled)
  const missed = candidates.filter(
    (i) => !inSample.has(i) && nearest(vec(i), points).similarity < DEFAULT_THRESHOLD,
  )
  let addedByMissedPass = 0
  if (missed.length > 0) {
    const extra = thinOut(missed, opts.missedLimit)
    addedByMissedPass = extra.length
    sampled = [...sampled, ...extra].sort((a, b) => a - b)
    result = clusterSpeakers(sampled.map(vec), clusterOptions)
    points = centroids(sampled.map(vec), result.labels, result.count)
  }

  const labels = new Map<number, number>()
  sampled.forEach((index, position) => labels.set(index, result.labels[position]!))
  for (const index of all) {
    if (labels.has(index)) continue
    const hit = nearest(vec(index), points)
    if (hit.index >= 0) labels.set(index, hit.index)
  }

  return {
    labels,
    count: result.count,
    points,
    sampled,
    addedByMissedPass,
    lastMergedSimilarity: result.lastMergedSimilarity,
  }
}

/**
 * 多すぎる要素を等間隔で間引く。
 *
 * clusterSpeakers は「最も近い組を探して束ねる」を繰り返すので、
 * 計算量が要素数の 3 乗で効いてくる。実測（PC）では
 * 200 件 34ms / 800 件 765ms / 1200 件 3.0 秒 / 2000 件 14 秒。
 * これはメインスレッドを止める時間で、iPhone はさらに 3〜5 倍かかる。
 * 2 時間の会議で画面が 1 分近く固まり、iOS にページごと落とされる。
 *
 * 間引いても結果はほとんど変わらない。求めているのは話者ごとの重心で、
 * 数百件も見れば十分に定まるため。
 *
 * ## 採り方（等間隔にしてはいけない）
 *
 * 全体を limit 個の区画に分け、**各区画から 1 件ずつ選ぶ**。
 * 選ぶ位置は区画の中で擬似乱数で決める。
 *
 * 単純に等間隔（k 番目ごと）で採ると、会議の話し方と歩幅が噛み合ったときに
 * **特定の話者だけが標本から消える**。2 人が交互に発言する会議で歩幅が 2 に
 * なると、片方の発言しか採れない。その人は寄せ集めに現れず、発言はすべて
 * もう一方の重心へ寄せられ、**議事録が 1 人の独り言になる**。
 * 実際、6 人の合成データで標本に現れた話者が 3 人まで落ちた。
 *
 * 区画に分けることで時刻の偏りを防ぎ（終盤にしか話さない人も残る）、
 * 区画内で位置をずらすことで周期との噛み合いを断つ。
 * 乱数は要素数から作る決まった系列なので、同じ入力なら同じ結果になる。
 *
 * 間引かれた発言は捨てない。呼び出し側が重心への近さで割り当てる。
 */
export function thinOut<T>(items: readonly T[], limit: number): T[] {
  if (limit <= 0) return []
  if (items.length <= limit) return [...items]

  const out: T[] = []
  /*
   * 乱数は 32 ビットで回し、**上位側から取り出す**。
   *
   * `seed * 1103515245` を素直に書くと積が倍精度の上限（2^53）を超えて
   * 桁落ちし、下位ビットが規則的になる。そこから `% 区画の幅` で位置を
   * 決めると、幅が 4 のときに毎回同じ位置が選ばれた（区画に分けた意味が
   * 消え、等間隔で採るのと変わらなくなる）。Math.imul なら 32 ビットの積が
   * 正確に出る。取り出しも剰余ではなく上位ビットの比で行う。
   */
  let seed = (items.length * 2654435761) >>> 0
  for (let k = 0; k < limit; k++) {
    const from = Math.floor((k * items.length) / limit)
    const to = Math.max(from + 1, Math.floor(((k + 1) * items.length) / limit))
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    const offset = Math.floor((seed / 0x100000000) * (to - from))
    out.push(items[Math.min(from + offset, items.length - 1)]!)
  }
  return out
}

/** クラスタごとの重心（正規化済み）。似た声を後から探すのに使う。 */
export function centroids(
  vectors: readonly Float32Array[],
  labels: readonly number[],
  count: number,
): Float32Array[] {
  const dim = vectors[0]?.length ?? 0
  const sums: Float32Array[] = Array.from({ length: count }, () => new Float32Array(dim))
  const counts = new Array<number>(count).fill(0)

  for (let i = 0; i < vectors.length; i++) {
    const label = labels[i]
    if (label === undefined || label < 0 || label >= count) continue
    const target = sums[label]!
    const vector = vectors[i]!
    for (let d = 0; d < dim; d++) target[d]! += vector[d]!
    counts[label]! += 1
  }

  return sums.map((sum) => normalize(sum))
}

/** 最も近いクラスタ。短すぎて判断に使えなかった発言を後から割り当てるのに使う。 */
export function nearest(
  vector: Float32Array,
  points: readonly Float32Array[],
): { index: number; similarity: number } {
  let index = -1
  let best = -Infinity
  for (let i = 0; i < points.length; i++) {
    const value = similarity(vector, points[i]!)
    if (value > best) {
      best = value
      index = i
    }
  }
  return { index, similarity: best }
}
