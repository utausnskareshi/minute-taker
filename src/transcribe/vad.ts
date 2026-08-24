/**
 * 発話区間の検出（VAD）。
 *
 * 会議の録音は、実際に誰かが話している時間の方が短い。資料を見ている間、
 * 考えている間、機材を触っている間はほとんど無音で、そこに推論を掛けても
 * 得るものは無い。むしろ次の 2 つの害がある。
 *
 *   1. 時間と発熱が丸ごと無駄になる（1 時間の会議で数十分かかる処理なので、
 *      無音を外せるだけで体感が大きく変わる）
 *   2. Whisper は無音や無音に近い区間に対して、実在しない語を返す
 *      （合成音での確認でも起きた。「ご視聴ありがとうございました」など、
 *      学習データに多い定型句が出る）
 *
 * ## なぜモデルを使わないのか
 *
 * ロードマップでは Silero VAD 相当を挙げているが、これは 1〜2MB の
 * 追加モデルと、その配布・保管・削除の面倒をすべて増やす。
 * 会議録音（据え置きのマイク、話者は近い、暗騒音は定常）という条件では、
 * **暗騒音を実測して基準を決める**方式で実用になる。まずこちらを入れて、
 * 実機で足りないと分かってからモデルを足す方が総量が小さい。
 *
 * ## 取りこぼしを絶対に避ける
 *
 * 発話を無音と誤って捨てると、その部分は二度と出てこない。逆に無音を
 * 発話と誤っても「少し遅くなる」だけで済む。よって全ての判断は
 * 「疑わしければ発話とみなす」側へ倒している。具体的には
 *
 *   - 基準は暗騒音からの相対値と絶対値の**大きい方**（静かな部屋で
 *     基準が下がりすぎないように）
 *   - 入りと抜けで別の基準を使う（一度始まったら切れにくくする）
 *   - 息継ぎで切らない猶予を持つ
 *   - 前後に余白を残す（ぴったり切ると語頭の子音が欠ける）
 *   - 音量の幅が小さい録音（全体が騒がしい／全体が静か）では**判定を諦め、
 *     全体を処理する**
 */

/** 判定に使う窓の長さ。20ms は音声処理で一般的な単位。 */
const FRAME_MS = 20

/**
 * 暗騒音の推定に使う分位点。
 *
 * 下から 20% の枠を「誰も話していない時間」とみなす。会議の 8 割が
 * 発話で埋まることは実際にはほぼ無く、外した場合も基準が上がるだけで
 * 取りこぼしには繋がらない（上がった基準は下の絶対値と比べて採用される）。
 */
const NOISE_PERCENTILE = 0.2

/** 発話が始まったとみなす、暗騒音に対する倍率。 */
const ENTER_RATIO = 3
/** 発話が続いているとみなす倍率。入りより低くして切れにくくする。 */
const EXIT_RATIO = 1.8

/**
 * 基準の絶対的な下限（実効値）。
 *
 * 静かな部屋では暗騒音がほぼ 0 になり、相対値だけだとエアコンの音でも
 * 発話と判定してしまう。0.006 は約 -44dBFS で、人の声なら
 * マイクが多少遠くても超える。
 */
const ENTER_FLOOR = 0.006
const EXIT_FLOOR = 0.003

/** 発話が途切れたと見なすまでの猶予。文中の息継ぎで切らないため。 */
const HANG_MS = 300
/**
 * この間隔しか空いていない区間はつなげる。細切れにすると文脈が失われる。
 *
 * **実効の閾値はこの値ではない。** 併合の判定は前後に PAD_MS の余白を
 * 付けたあとの端どうしで行うので、実際につながるのは
 * `MERGE_GAP_MS + 2 * PAD_MS = 1100ms` まで（実測: 1100ms は 1 区間、
 * 1200ms で 2 区間に分かれる）。ここを触るときは 2×PAD_MS を足した値で
 * 考えること。繋がりすぎる側なので害は「区間が少し長くなる」だけだが、
 * 定数どおりの意味だと思って調整すると狙った値にならない。
 */
const MERGE_GAP_MS = 600
/** これより短い区間は物音とみなして捨てる。 */
const MIN_SPEECH_MS = 250
/** 区間の前後に残す余白。ぴったり切ると語頭の子音が欠ける。 */
const PAD_MS = 250

/**
 * 音量の幅（上位 5% ÷ 暗騒音）の下限。
 *
 * これを下回る録音は「全体が騒がしい」または「全体が一様」で、
 * 静かな部分と発話を区別できていない。判定を諦める境目。
 */
const MIN_DYNAMIC_RANGE = 2

/**
 * 推論 1 回が消費する単位。
 *
 * **Whisper は入力を必ず 30 秒に伸ばして処理する。** 5 秒の音声を渡しても
 * 30 秒ぶんの計算が走る。つまり費用は「音声の長さ」ではなく
 * 「30 秒枠をいくつ使ったか」で決まる。
 *
 * この性質を踏かないと、発話区間だけを短く切り出したせいで
 * かえって遅くなる（10 秒の発話が 24 個なら、60 秒ずつ通した方が速い）。
 * そのため下の planWindows は、窓の長さを 30 秒の倍数へ**切り上げる**。
 * 同じ費用で前後の音声を余分に見られるので、VAD が取りこぼした声を
 * 拾い直す機会にもなる。
 */
const UNIT_S = 30

/**
 * 1 つの窓に許す単位の数。
 *
 * 60 秒までにするのは、進捗表示と中断がその粒度でしか効かないため。
 * 1 時間ぶんを一度に渡すと、終わるまで何も分からず止められない。
 */
const MAX_UNITS = 2

/**
 * 窓を分けるときの重なり。
 *
 * 切れ目にかかった発話を落とさないために持たせる。重なった部分は
 * 同じ発話が 2 回返るので、呼び出し側が時刻で捨てる。
 */
const OVERLAP_S = 2

/**
 * これだけしか間隔が空いていない発話区間は 1 回の推論にまとめる。
 *
 * 細切れに渡すと区間ごとに文脈が切れて認識が落ちる（Whisper は直前の語から
 * 次を推測する）。30 秒枠の中に収まる限り、間の無音を含めても費用は変わらない。
 */
const JOIN_GAP_S = 5

/** サンプル番号で表した区間。end は含まない。 */
export interface SpeechRegion {
  start: number
  end: number
}

export interface VadResult {
  /**
   * 発話区間。**この値をそのまま処理対象にしてよい。**
   *
   * 判定を諦めた場合は全体を 1 区間として返す（fallback が true）。
   * 空配列は「全体が無音」を意味する（fallback は false）。
   */
  regions: SpeechRegion[]
  /** 判定を諦めて全体を返したか。 */
  fallback: boolean
  /** 推定した暗騒音（実効値）。閾値の妥当性を後から検証するために返す。 */
  noiseFloor: number
  /** 発話と判定した割合（0〜1）。 */
  speechRatio: number
  /** 実際に使った「入り」の基準。 */
  enterThreshold: number
  /**
   * 実際に使った「抜け」の基準。
   *
   * 入りより必ず低い（そうしないと一度始まった発話が切れやすくなる）。
   * 入りと合わせて返すことで、閾値の組み合わせが妥当だったかを
   * 後から確かめられるようにする。
   */
  exitThreshold: number
}

function wholeSpan(
  pcm: Float32Array,
  noiseFloor: number,
  enterThreshold: number,
  exitThreshold: number,
): VadResult {
  return {
    regions: pcm.length > 0 ? [{ start: 0, end: pcm.length }] : [],
    fallback: true,
    noiseFloor,
    speechRatio: 1,
    enterThreshold,
    exitThreshold,
  }
}

/**
 * 発話区間を検出する。
 *
 * 全サンプルを 1 回走査するだけなので、16kHz の 1 時間（5760 万点）でも
 * 数百ミリ秒で終わる。推論 1 区間ぶんにも及ばない。
 */
export function detectSpeech(pcm: Float32Array, sampleRate: number): VadResult {
  const frame = Math.max(1, Math.round((FRAME_MS / 1000) * sampleRate))
  const frameCount = Math.floor(pcm.length / frame)

  // 枠がいくつも取れない長さでは統計が意味を持たない。そのまま処理させる
  if (frameCount < 10) return wholeSpan(pcm, 0, ENTER_FLOOR, EXIT_FLOOR)

  // 枠ごとの実効値
  const level = new Float32Array(frameCount)
  for (let f = 0; f < frameCount; f++) {
    const base = f * frame
    let sum = 0
    for (let i = 0; i < frame; i++) {
      const v = pcm[base + i]!
      sum += v * v
    }
    level[f] = Math.sqrt(sum / frame)
  }

  /*
   * 暗騒音と最大音量を実測する。
   * Float32Array の sort は既定で数値の昇順（Array と違って辞書順にならない）。
   */
  const sorted = level.slice().sort()
  const noiseFloor =
    sorted[Math.min(frameCount - 1, Math.floor(frameCount * NOISE_PERCENTILE))] ?? 0
  /*
   * 最大値を使う（上位数%の値ではない）。
   *
   * 分位点で代表させると、**発話がまばらな録音で発話そのものが外れ値として
   * 切り捨てられる**。30 分の録音で 3 回しか話さなければ発話は全体の 5% で、
   * 上位 5% の値は暗騒音とほとんど同じになる。それを「音が無い」と読んで
   * 録音全体を無音と判定した（合成音での確認で実際に踏んだ）。
   */
  const maxLevel = sorted[frameCount - 1] ?? 0

  const enter = Math.max(ENTER_FLOOR, noiseFloor * ENTER_RATIO)
  // 抜けの基準は必ず入りより低くする（同じだと 1 枠ごとに切れる）
  const exit = Math.min(Math.max(EXIT_FLOOR, noiseFloor * EXIT_RATIO), enter * 0.8)

  /*
   * どこにも人の声の大きさに届く音が無いなら、本当に無音の区間。
   *
   * 判定に使うのは **絶対値の下限**（相対値の基準ではない）。相対値で見ると、
   * 騒がしい録音では基準が押し上げられて「無音」に見えてしまう。
   * そこで捨てると、暗騒音より少し大きいだけの声が全部失われる。
   */
  if (maxLevel < ENTER_FLOOR) {
    return {
      regions: [],
      fallback: false,
      noiseFloor,
      speechRatio: 0,
      enterThreshold: enter,
      exitThreshold: exit,
    }
  }

  /*
   * 音量の幅が無い録音では、静かな部分と発話を区別できていない
   * （全体が騒がしい、または全体が一様）。
   * ここで諦めないと、暗騒音が基準を押し上げて小さな声をまとめて捨てる。
   */
  if (noiseFloor > 0 && maxLevel / noiseFloor < MIN_DYNAMIC_RANGE) {
    return wholeSpan(pcm, noiseFloor, enter, exit)
  }

  // 履歴を持たせて走査する（一度始まったら猶予が尽きるまで切らない）
  const hangFrames = Math.max(1, Math.round(HANG_MS / FRAME_MS))
  const raw: SpeechRegion[] = []
  let inSpeech = false
  let startFrame = 0
  let quiet = 0

  for (let f = 0; f < frameCount; f++) {
    const value = level[f]!
    if (!inSpeech) {
      if (value >= enter) {
        inSpeech = true
        startFrame = f
        quiet = 0
      }
      continue
    }
    if (value >= exit) {
      quiet = 0
      continue
    }
    quiet += 1
    if (quiet >= hangFrames) {
      // 最後に基準を超えていた枠は f - quiet。end は含まないので +1
      raw.push({ start: startFrame, end: f - quiet + 1 })
      inSpeech = false
      quiet = 0
    }
  }
  if (inSpeech) raw.push({ start: startFrame, end: frameCount })

  /*
   * サンプル番号に直し、短すぎるものを捨て、余白を付けてつなげる。
   *
   * 短さの判定は**余白を付ける前**に行う。付けてから判定すると、
   * 余白の分だけ長くなって物音が残る。
   */
  const padSamples = Math.round((PAD_MS / 1000) * sampleRate)
  const minSamples = Math.round((MIN_SPEECH_MS / 1000) * sampleRate)
  const mergeSamples = Math.round((MERGE_GAP_MS / 1000) * sampleRate)

  const build = (minLength: number): SpeechRegion[] => {
    const out: SpeechRegion[] = []
    for (const r of raw) {
      const coreStart = r.start * frame
      const coreEnd = Math.min(pcm.length, r.end * frame)
      if (coreEnd - coreStart < minLength) continue

      const start = Math.max(0, coreStart - padSamples)
      const end = Math.min(pcm.length, coreEnd + padSamples)
      const last = out[out.length - 1]
      if (last && start - last.end <= mergeSamples) last.end = Math.max(last.end, end)
      else out.push({ start, end })
    }
    return out
  }

  /*
   * 短すぎる区間を落とした結果、何も残らなかった場合は落とさずに作り直す。
   *
   * 「基準を超える音はあったのに、どれも 250ms 未満だった」という状態で、
   * 物音だけの可能性が高い。それでも捨てない。短い返事（「はい」）を
   * 丸ごと失うのは取り返しがつかず、残しても費用は 30 秒枠 1 つで済む。
   */
  const regions = build(minSamples)
  const kept = regions.length > 0 ? regions : build(0)

  if (kept.length === 0) {
    /*
     * 基準を超える枠が 1 つも無い（上の maxLevel の判定で拾えなかった形）。
     * 判定できていないので全体を処理させる（遅くなるだけで、失うものは無い）。
     */
    return wholeSpan(pcm, noiseFloor, enter, exit)
  }

  const speechSamples = kept.reduce((sum, r) => sum + (r.end - r.start), 0)
  return {
    regions: kept,
    fallback: false,
    noiseFloor,
    speechRatio: pcm.length > 0 ? speechSamples / pcm.length : 0,
    enterThreshold: enter,
    exitThreshold: exit,
  }
}

/**
 * 認識に渡す窓を組み立てる。
 *
 * 発話区間をそのまま渡さないのは 3 つの理由から。
 *
 *   1. 近い区間はまとめた方が文脈が効き、呼び出し回数も減る
 *   2. 長すぎる区間は分けないと、その間ずっと進捗表示と中断が効かない
 *   3. **1 回の費用は入力の長さに依らない**。Whisper は入力を 30 秒に
 *      伸ばして処理するので、5 秒でも 30 秒でも同じ時間がかかる。
 *      だから「1 つの窓が受け持つ範囲」は 30 秒の枠で決める
 *
 * **受け持つ範囲と、実際に渡す音声の長さは別物**として扱う。範囲は枠で
 * 決めるが、渡すのは発話が終わるところまで。末尾に無音を足しても速くならず、
 * Whisper が無音から実在しない語を作る材料になるだけ。
 *
 * @param totalSamples 元の音声全体の長さ。窓がここを超えないようにする
 */
export function planWindows(
  regions: SpeechRegion[],
  sampleRate: number,
  totalSamples: number,
): SpeechRegion[] {
  const unit = UNIT_S * sampleRate
  const maxSamples = MAX_UNITS * unit
  const overlapSamples = OVERLAP_S * sampleRate
  const joinSamples = JOIN_GAP_S * sampleRate

  // 1. 近いものをつなげる
  const joined: SpeechRegion[] = []
  for (const region of regions) {
    if (region.end <= region.start) continue
    const last = joined[joined.length - 1]
    if (last && region.start - last.end <= joinSamples && region.end - last.start <= maxSamples) {
      last.end = region.end
      continue
    }
    joined.push({ start: region.start, end: region.end })
  }

  // 2. 長すぎるものを分ける（重なりを持たせて、切れ目の発話を落とさない）
  const split: SpeechRegion[] = []
  for (const region of joined) {
    if (region.end - region.start <= maxSamples) {
      split.push(region)
      continue
    }
    for (let start = region.start; start < region.end; start += maxSamples - overlapSamples) {
      const end = Math.min(region.end, start + maxSamples)
      split.push({ start, end })
      if (end >= region.end) break
    }
  }

  /*
   * 3. 30 秒の枠で「どこまで受け持つか」を決め、末尾は発話の終わりで切る。
   *
   * 30 秒枠 1 つの費用は入力の長さに依らないので、9 秒の発話を 1 枠で
   * 処理するのと、9 秒＋無音 16 秒＋次の 9 秒をまとめて 1 枠で処理するのは
   * **同じ費用**。だから受け持つ範囲は枠で決める。枠の数が減り、文脈も繋がる。
   *
   * ここを「発話区間ごとに 1 回」にすると、区間が多い録音では
   * 60 秒ずつ通す従来の方式より遅くなる（合成音での比較で実際にそうなった）。
   *
   * ただし **渡す音声は枠いっぱいまで伸ばさない**。末尾の無音は
   * 幻聴の材料にしかならず、削っても費用は変わらないため。
   */
  const windows: SpeechRegion[] = []
  let i = 0
  while (i < split.length) {
    const first = split[i]!
    const prev = windows[windows.length - 1]

    // 直前の窓が丸ごと見た区間は、もう一度認識しても結果が増えない
    if (prev && first.end <= prev.end) {
      i += 1
      continue
    }

    /*
     * 窓の開始位置。
     *
     * 直前の窓が見たところまでは飛ばす（重なりぶんだけ残して繋ぐ）。
     * ここを区間の先頭に固定すると、直前の窓と大きく重なった窓ができて
     * 同じ音声を二度認識することになる。30 秒枠の数がそのぶん増えるので、
     * 「無音を飛ばして速くする」という目的に反する。
     */
    const anchor = prev ? Math.max(first.start, prev.end - overlapSamples) : first.start
    let units = Math.min(MAX_UNITS, Math.max(1, Math.ceil((first.end - anchor) / unit)))
    let end = Math.min(totalSamples, anchor + units * unit)

    /*
     * この窓が実際に受け持った発話の終端。
     *
     * 枠（30 秒の倍数）ではなく **発話の終わり** を覚えておく。
     * 下で窓の末尾をここまで詰めるために使う。
     */
    let coverEnd = Math.min(end, first.end)

    let next = i + 1
    while (next < split.length) {
      const candidate = split[next]!
      // すでに枠に収まっている区間は、この窓が受け持つ
      if (candidate.end <= end) {
        coverEnd = Math.max(coverEnd, candidate.end)
        next += 1
        continue
      }
      // 枠の外から始まる区間は次の窓に任せる
      if (candidate.start >= end) break
      // 枠の途中から始まって外へ出る区間。枠を増やせるなら増やして飲み込む
      if (units >= MAX_UNITS) break
      units += 1
      end = Math.min(totalSamples, anchor + units * unit)
    }

    /*
     * 窓の末尾を、受け持った発話の終わりまで詰める。
     *
     * **枠いっぱいまで無音を含めてはいけない。** このファイルの冒頭に
     * 書いたとおり、Whisper は無音に対して実在しない語を返す。にもかかわらず
     * 以前はここで枠（30 秒の倍数）まで伸ばし、さらに余った枠を埋めるために
     * 開始位置を前へ戻していた。VAD で無音を外した意味が消えるうえ、
     * 幻聴を自分から呼び込んでいた（実機で「ん」だけの行が並ぶ形で出た）。
     *
     * 詰めても **速さは変わらない**。Whisper は入力を必ず 30 秒へ
     * 引き伸ばしてから処理するので、7 秒の窓も 30 秒の窓も費用は同じ。
     * 窓の数も変わらない（受け持つ区間の決め方は枠のままにしてある）。
     * 変わるのは「モデルに無音を見せるかどうか」だけ。
     */
    /*
     * coverEnd は必ず anchor より後になる。units の決め方（first.end を
     * 覆うまで枠を取る）と、prev.end <= first.end の枠外し（上の continue）から
     * そうなる。それでも下限を置くのは、ここが 0 幅の窓を作ると
     * 空の音声を推論に渡すことになるため（呼び出し側で例外になる）。
     */
    /*
     * **音声の外に窓を作らない。**
     *
     * この関数の @param は「窓が totalSamples を超えないようにする」と
     * 約束しているのに、下限（anchor + 1）が上限を上書きしていた。
     * 音声の終わりより後ろから始まる窓ができ、呼び出し側がそれを食べると
     * 空の音声を無音として処理して、処理済みの位置がパート末を追い越す。
     * いまの呼び出し元は pcm.length を境に区間を作るので渡さないが、
     * 契約として守っていないものは、次の呼び出し元が付いたときに踏む。
     */
    if (anchor >= totalSamples) break
    windows.push({ start: anchor, end: Math.min(totalSamples, Math.max(coverEnd, anchor + 1)) })
    i = Math.max(next, i + 1)
  }
  return windows
}
