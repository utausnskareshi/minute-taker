/**
 * 議事録の骨組みを発言から抜き出す（抽出型サマリー）。
 *
 * ## なぜ「抽出型」なのか
 *
 * 完全オフライン方針なので、文章を作る（生成する）モデルは持たない。
 * 持てたとしても、議事録で最も困るのは**言っていないことが書かれること**で、
 * 生成型はそれを避けられない。
 *
 * ここでは日本語の手がかり表現（「〜しましょう」「〜お願いします」「保留」など）で
 * 発言を仕分け、**原文をそのまま**項目にする。書き換えないので、
 * おかしな項目が出ても「そう言った発言がそこにある」ことは保証される。
 * 読み手は時刻から音声に飛んで確かめられる。
 *
 * ## 打刻が最優先
 *
 * 会議中に利用者が押した打刻（決定事項・ToDo など）は、**人が「ここが大事だ」と
 * 判断した事実**そのもの。手がかり表現の推測より確実なので、打刻から作った項目を
 * 先に置き、規則で拾ったものを後に並べる。打刻由来の項目は上限で切り落とさない。
 *
 * ## 取りこぼしと入れ過ぎ
 *
 * 文字起こしの精度は完璧ではないので、規則は**拾い過ぎる**方に寄せてある。
 * 足りなければ利用者は気付けないが、多すぎる項目は消せばよい
 * （画面から 1 件ずつ消せるようにしてある）。ただし際限なく増えると読めないので、
 * 種別ごとに上限を置く。
 */

import { truncateByCodePoint } from '../core/format'
import { shortId } from '../core/ids'
import type { Marker, MarkerKind, Meeting, Segment, Summary, SummaryTodo } from '../core/types'
import { orderSegments } from '../core/segments'

/** 種別ごとの上限（打刻から作ったものは含めない）。 */
const MAX_PER_KIND = 12

/** 打刻の時刻から発言を探す許容範囲。押すのは発言の少し後になる。 */
const MARKER_WINDOW_MS = 12_000

/**
 * 打刻を押すまでの遅れ。
 *
 * 打刻にメモが書かれていると、同じ場面から
 *   「リリースは10月8日」（メモ）
 *   「わかりました。リリースは10月8日ということにしましょう」（発言）
 * の 2 件が並ぶ。文字列は違うので単純な重複除去では消えない。
 * 利用者が自分の言葉で書いたものがあるなら、そちらだけで足りる。
 *
 * ただし判定は**発言の終わりから後ろ側だけ**に広げる。打刻は発言を聞いてから
 * 押すものなので、押した時刻より後の発言が押さえられているはずがない。
 * 前後に広げると、直後に話された**別の**決定事項まで消える
 * （前後 6 秒で試したら、実際に次の決定が消えた）。
 */
const MARKER_PRESS_LAG_MS = 4_000

/** 項目 1 件の長さの上限。長い発言は読めないので切る。 */
const MAX_ITEM_CHARS = 140

// ---------------------------------------------------------------------------
// 手がかり表現
// ---------------------------------------------------------------------------

/**
 * 保留・持ち帰り。
 *
 * **決定より先に判定する。** 「それは次回検討しましょう」は「〜しましょう」を
 * 含むので、決定を先に見ると決定事項に入ってしまう。実際には何も決まっていない。
 */
const PENDING_CUES = [
  /保留/,
  /持ち帰/,
  /次回(に|へ|で)?(回|送|相談|検討|議論)/,
  /次回(に|へ)?(しま|しょう|回しま)/,
  /検討(しま|させて|し直|中|事項)/,
  /考えて(おき|みま)/,
  /別途/,
  /追って/,
  /未定/,
  /いったん(置|保留|止)/,
  /一旦(置|保留|止)/,
  /確認してから/,
  /様子を見/,
]

/**
 * ToDo。
 *
 * 依頼（他人にやってもらう）と宣言（自分がやる）を分ける。
 * 担当者の推定が変わるため。
 */
const TODO_REQUEST_CUES = [
  /お願い(しま|いた|できま)/,
  /(して|やって|見て|進めて|確認して|作って|送って|共有して)(ください|もらえ|いただけ)/,
  /(依頼|手配)しま/,
  /やってもらえ/,
]

const TODO_COMMIT_CUES = [
  /(やって|進めて|作って|送って|直して|見て)おき(ます|ましょう)/,
  /(対応|確認|準備|作成|共有|連絡|修正|調整|手配|集計|反映)(しま|してお)/,
  /(私|自分|こちら)が(やり|対応|確認|進め)/,
  /(やり|進め|送り|作り|直し|出し)ます/,
  /引き取/,
]

/** 期限を示す言い方。 */
const DEADLINE_CUES = [/までに/, /期限/, /締め切/, /締切/]

/**
 * 「まで」に見えて期限ではないもの。
 *
 * 「今日はここまでにします」は締めの挨拶で、宿題ではない。
 * これを除かないと、会議の終わりの一言が毎回 ToDo に入る（実際に入った）。
 */
const NOT_DEADLINE = /(ここ|そこ|あそこ|これ|それ|どこ|今|いま|あと|先|前)まで/

/** その他の ToDo の手がかり。 */
const TODO_OTHER_CUES = [/宿題/, /タスク/, /アクションアイテム/, /ToDo/i]

/** 決定事項。 */
const DECISION_CUES = [
  /(という|の)ことに(しま|なりま)/,
  /(に|で)決(め|まり|定)/,
  /決定(しま|です|とし)/,
  /(承認|了承|合意|確定)(しま|です|され)/,
  /(で|に)(行き|いき|進め)ま(しょう|す)/,
  /(こう|そう|これで)(しま|いき|行き)ま(しょう|す)/,
  /(と|に)しましょう/,
  /(と|に)します(ね|か)?[。！]?$/,
  /方針(は|として|に)/,
  /採用しま/,
]

/**
 * 議題（はっきり議題だと分かるもの）。
 *
 * **これは決定より先に判定する。** 「それでは今日の議題はリリース日の確定です」は
 * 「確定です」を含むので、決定を先に見ると決定事項に入る。実際にはまだ何も
 * 決まっておらず、これから話すことの宣言にすぎない。
 *
 * 「〜について」は会議中に何度も出るので、**発言の先頭に近い場合だけ**採る。
 * 文中の「その件については」まで拾うと議題が数十件になる。
 */
const TOPIC_STRONG_CUES = [
  /(議題|アジェンダ)(は|として|の)/,
  /^[^。]{2,30}について(です|お話|確認|相談|報告|説明)/,
  /(の件|の話)(です|に(つ|入)|から)/,
]

/**
 * 議題（話の切り替わりを示すだけのもの）。
 *
 * **これは決定より後に判定する。** 「では B 案で行きましょう」は「では」で
 * 始まるが決定事項であり、話の切り替えではない。
 */
const TOPIC_WEAK_CUES = [/^(それでは|では|まず|次に|続いて|最後に)/]

/**
 * 話の切り替わりとして採る長さの上限。
 *
 * 議題の宣言は短い（「次に、価格です」）。長い文は説明や意見であって議題では
 * ない（「まず日程ですが、テストが押していて10月1日は厳しいかもしれません」を
 * 議題として拾ってしまい、読み手には何の議題か分からなかった）。
 */
const TOPIC_WEAK_MAX_CHARS = 25

/** 締めの挨拶。議事録に載せる中身は無い。 */
const CLOSING_CUES = [
  /ありがとうございま/,
  /お疲れ(様|さま)/,
  /以上(です|になり)/,
  /解散/,
  /(ここ|これ)で(終わり|閉じ)/,
]

/** 期限の表記。原文のまま保持するので、見つけた部分をそのまま返す。 */
const DUE_PATTERNS = [
  /\d{1,2}\s*月\s*\d{1,2}\s*日(まで)?/,
  /\d{1,2}\s*日(まで)?/,
  /(今日|本日|明日|明後日|翌日)(まで|中)?/,
  /(今週|来週|再来週|今月|来月|月末|年内|週明け|月曜|火曜|水曜|木曜|金曜|土曜|日曜)[^。、]{0,3}(まで|中)?/,
  /\d{1,2}\s*時(まで)?/,
]

/**
 * 発言の頭に付く言い淀み。項目として読むときに邪魔になる。
 *
 * 2 種類に分けているのは、**語の一部を食わないため**。
 * 「ま」を句読点なしで落とすと「まず日程は…」が「ず日程は…」になる。
 * 語として紛れの無いものだけ、句読点なしでも落とす。
 */
const FILLER_STANDALONE = /^(えー+|えーと|えっと|あのー|うーん|んー|そのー)[、。，,\s]*/
const FILLER_WITH_PUNCT = /^(あの|まあ|ま|はい|ええ|うん|なるほど|そうですね)[、。，,]\s*/

// ---------------------------------------------------------------------------
// 補助
// ---------------------------------------------------------------------------

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text))
}

/**
 * 項目として読める形に整える。
 *
 * **語を置き換えたり要約したりはしない。** 前後の空白と言い淀みを落とし、
 * 長すぎるものを切るだけ。書き換えると「言っていないことが書かれている」に
 * 近づき、抽出型にした意味が無くなる。
 */
export function tidy(text: string): string {
  let out = text.replace(/\s+/g, ' ').trim()

  /*
   * 言い淀みは重なる（「えー、あの、」）。取り残した句読点も落とす。
   * 落とし残すと項目が「、見積もりは…」のように読点で始まる。
   */
  for (;;) {
    const next = out
      .replace(FILLER_STANDALONE, '')
      .replace(FILLER_WITH_PUNCT, '')
      .replace(/^[、。，,・\s]+/, '')
    if (next === out) break
    out = next
  }

  if (out.length > MAX_ITEM_CHARS) {
    /*
     * 句点で切れるならそこで切る。語の途中で切ると意味が変わって読める
     * （「〜しない」が「〜し」で終わる、など）。
     *
     * 切るのは**文字（コードポイント）単位**にする。UTF-16 の単位で切ると
     * 絵文字の途中で割れて片割れが残り、それが Word の XML に入ると
     * ファイルが開けなくなる。
     */
    const head = truncateByCodePoint(out, MAX_ITEM_CHARS)
    const lastStop = Math.max(head.lastIndexOf('。'), head.lastIndexOf('、'))
    out = lastStop >= MAX_ITEM_CHARS / 2 ? head.slice(0, lastStop + 1) : `${head}…`
  }
  return out
}

/** 期限の表記を抜き出す。原文の表記をそのまま返す。 */
export function findDue(text: string): string | undefined {
  for (const pattern of DUE_PATTERNS) {
    const hit = pattern.exec(text)
    if (hit?.[0]) return hit[0].replace(/\s+/g, '')
  }
  return undefined
}

/** 呼びかけの語。この直前を名前として読む。 */
const HONORIFICS = ['さん', 'くん', 'ちゃん', '部長', '課長', '社長', '先輩', '氏']

/** 名前として使わない語。「皆さん」を担当者にすると宿題の持ち主が消える。 */
const NOT_NAMES = new Set(['皆', 'みな', '皆様', 'お客', '客', '全員', '各', '先方', '業者', '誰', '何'])

/**
 * 本文から呼びかけられている人を探す。
 *
 * 助詞をまたいで拾わないよう、**呼びかけの語から前へ 1 文字ずつ遡る**。
 * 正規表現で前方を一括して取ると、「テスト計画は山田さん」から
 * 「テスト計画は山田」を名前として掴む（実際にそうなった）。
 *
 * 遡るのは漢字・カタカナ・英字だけにする。助詞はひらがななので、
 * ひらがなで止めれば助詞を巻き込まない。ひらがなの名前（「さくらさん」）は
 * 拾えなくなるが、**取り違えるより拾えない方がよい**。
 */
function findNamedPerson(text: string): string | undefined {
  const nameChar = /[一-龥ァ-ヶー々A-Za-z0-9]/

  for (let i = 0; i < text.length; i++) {
    const honorific = HONORIFICS.find((h) => text.startsWith(h, i))
    if (!honorific) continue

    let start = i
    while (start > 0 && i - start < 6 && nameChar.test(text[start - 1]!)) start -= 1
    const name = text.slice(start, i)
    if (name.length === 0 || NOT_NAMES.has(name)) continue
    return `${name}${honorific}`
  }
  return undefined
}

/**
 * 担当者を推定する。
 *
 * 依頼なら本文中の「〜さん」、宣言なら話した人。
 * 分からなければ undefined を返す（**推測で埋めない**。議事録で担当者を
 * 取り違えるのは、書かないより害が大きい）。
 */
export function findAssignee(
  text: string,
  speakerName: string | undefined,
  kind: 'request' | 'commit',
): string | undefined {
  const named = findNamedPerson(text)
  if (kind === 'request') return named
  // 宣言でも、本文に名前があればそちらを優先する（「田中さんと私で」など）
  return named ?? speakerName
}

type Bucket = 'topics' | 'decisions' | 'todos' | 'pending'

/** 打刻の種別を項目の種別に対応させる。 */
const MARKER_BUCKET: Record<MarkerKind, Bucket | null> = {
  topic: 'topics',
  decision: 'decisions',
  todo: 'todos',
  pending: 'pending',
  // 「重要」はどの区分にも入れない。決定でも宿題でもない印なので、
  // 決めつけて振り分けると読み手が誤解する
  important: null,
}

/** その時刻に最も近い発言。押すのは発言の少し後になるので、前方を広く見る。 */
function segmentAt(segments: Segment[], atMs: number): Segment | undefined {
  let best: Segment | undefined
  let bestDistance = Infinity
  for (const segment of segments) {
    if (atMs >= segment.startMs && atMs <= segment.endMs) return segment
    const distance = atMs < segment.startMs ? segment.startMs - atMs : atMs - segment.endMs
    if (distance < bestDistance) {
      bestDistance = distance
      best = segment
    }
  }
  return bestDistance <= MARKER_WINDOW_MS ? best : undefined
}

/** 発言をどの区分に入れるか。当てはまらなければ null。 */
export function classify(text: string): { bucket: Bucket; todoKind?: 'request' | 'commit' } | null {
  /*
   * 順番が中身そのもの。前に置いたものが勝つ。
   *
   *   1. 保留       … 「次回検討しましょう」を決定にしないため
   *   2. 議題（強）  … 「議題は〜の確定です」を決定にしないため
   *   3. 依頼        … 誰かに頼んだものは明確に宿題
   *   4. 期限つき    … 日付があるものは宿題
   *   5. 決定        … 「〜で進めます」のような決まり文句を先に採る
   *   6. 宣言        … 「〜します」だけの広い形は決定を見た後に回す
   *   7. 議題（弱）  … 「では」で始まるだけのものは最後
   *
   * 5 と 6 の順が要点。「価格は据え置きで進めます」は決定だが、
   * 宣言の広い形（「進めます」）にも当たる。逆順にすると決定事項が
   * ToDo に流れ、議事録の「何が決まったか」が空になる。
   */
  if (matchesAny(text, PENDING_CUES)) return { bucket: 'pending' }
  if (matchesAny(text, TOPIC_STRONG_CUES)) return { bucket: 'topics' }

  if (matchesAny(text, TODO_REQUEST_CUES)) return { bucket: 'todos', todoKind: 'request' }

  /*
   * 期限があれば宿題。ただし「ここまでにします」のような
   * 期限でない「まで」を除き、実際に日付の表記があることも求める。
   */
  if (
    matchesAny(text, DEADLINE_CUES) &&
    !NOT_DEADLINE.test(text) &&
    findDue(text) !== undefined &&
    !matchesAny(text, DECISION_CUES)
  ) {
    return { bucket: 'todos', todoKind: 'commit' }
  }

  if (matchesAny(text, DECISION_CUES)) return { bucket: 'decisions' }

  if (matchesAny(text, TODO_COMMIT_CUES)) return { bucket: 'todos', todoKind: 'commit' }
  if (matchesAny(text, TODO_OTHER_CUES)) return { bucket: 'todos', todoKind: 'commit' }

  // 話の切り替わりは、短くて締めの挨拶でないものだけ議題として採る
  if (
    matchesAny(text, TOPIC_WEAK_CUES) &&
    text.length <= TOPIC_WEAK_MAX_CHARS &&
    !matchesAny(text, CLOSING_CUES)
  ) {
    return { bucket: 'topics' }
  }
  return null
}

// ---------------------------------------------------------------------------
// 本体
// ---------------------------------------------------------------------------

/**
 * 会議から議事録の骨組みを作る。
 *
 * 打刻だけでも（文字起こしが無くても）成り立つようにしてある。
 * 会議直後に打刻だけで議事録を出す使い方があるため。
 */
export function buildSummary(meeting: Meeting): Summary {
  const segments = orderSegments(meeting.segments)
  const speakerName = new Map(
    meeting.participants.filter((p) => p.speakerKey).map((p) => [p.speakerKey!, p.displayName]),
  )

  const topics: string[] = []
  const decisions: string[] = []
  const pending: string[] = []
  const todos: SummaryTodo[] = []

  /** 同じ文を二度入れない。打刻と規則の両方が拾うことがある。 */
  const seen = new Set<string>()
  /** 打刻から作った項目の数（上限の対象外にする）。 */
  const fromMarkers = { topics: 0, decisions: 0, pending: 0, todos: 0 }

  const push = (bucket: Bucket, text: string, segment?: Segment, todoKind?: 'request' | 'commit') => {
    const item = tidy(text)
    if (item.length < 2) return false
    const key = `${bucket}:${item}`
    if (seen.has(key)) return false
    seen.add(key)

    if (bucket === 'todos') {
      const name = segment?.speakerKey ? speakerName.get(segment.speakerKey) : undefined
      const assignee = findAssignee(item, name, todoKind ?? 'commit')
      const due = findDue(item)
      todos.push({
        id: shortId('td'),
        text: item,
        ...(assignee ? { assignee } : {}),
        ...(due ? { due } : {}),
        sourceSegmentIds: segment ? [segment.id] : [],
      })
      return true
    }

    const target = bucket === 'topics' ? topics : bucket === 'decisions' ? decisions : pending
    target.push(item)
    return true
  }

  /*
   * 1) 打刻から。人が押したものなので最優先で、上限でも切らない。
   *
   * メモが書かれていればそれを使う（利用者自身の言葉）。
   * 無ければその時刻の発言を使う。どちらも無ければ何も作らない
   * （「（メモなし）」だけの項目は議事録の役に立たない）。
   */
  /** メモ付きの打刻が「もう言い表している」時刻。区分ごとに持つ。 */
  const covered = new Map<Bucket, number[]>()

  const markers: Marker[] = [...meeting.markers].sort((a, b) => a.atMs - b.atMs)
  for (const marker of markers) {
    const bucket = MARKER_BUCKET[marker.kind]
    if (!bucket) continue
    const note = marker.note?.trim()
    const segment = segmentAt(segments, marker.atMs)
    const text = note || segment?.text
    if (!text) continue
    if (!push(bucket, text, segment, 'commit')) continue
    fromMarkers[bucket] += 1
    /*
     * メモがある場合だけ、その周辺を「済み」にする。
     * メモが無い打刻は発言そのものを項目にしているので、
     * 済みにすると同じ発言を二度弾くだけになる（既に重複除去が効く）。
     */
    if (note) {
      const list = covered.get(bucket) ?? []
      list.push(marker.atMs)
      covered.set(bucket, list)
    }
  }

  /*
   * 2) 発言から。手がかり表現で仕分ける。
   */
  for (const segment of segments) {
    const text = segment.text.trim()
    if (!text) continue
    const hit = classify(text)
    if (!hit) continue

    // メモ付きの打刻が同じ場面を押さえているなら、重ねて出さない
    const near = covered.get(hit.bucket)
    if (
      near?.some((atMs) => atMs >= segment.startMs && atMs <= segment.endMs + MARKER_PRESS_LAG_MS)
    ) {
      continue
    }

    const limit = MAX_PER_KIND + fromMarkers[hit.bucket]
    const current =
      hit.bucket === 'todos'
        ? todos.length
        : hit.bucket === 'topics'
          ? topics.length
          : hit.bucket === 'decisions'
            ? decisions.length
            : pending.length
    if (current >= limit) continue

    push(hit.bucket, text, segment, hit.todoKind)
  }

  return {
    topics,
    decisions,
    todos,
    pending,
    generatedAt: Date.now(),
    method: 'extractive',
  }
}

/** 何も抜き出せなかったか。画面の出し方を変えるのに使う。 */
export function isEmptySummary(summary: Summary): boolean {
  return (
    summary.topics.length === 0 &&
    summary.decisions.length === 0 &&
    summary.todos.length === 0 &&
    summary.pending.length === 0
  )
}
