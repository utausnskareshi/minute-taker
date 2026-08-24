/**
 * Minute Taker のデータモデル。
 *
 * segments（発言記録）/ summary（まとめ）/ participants（話者）は、
 * 録音しか無かった頃から場所だけ確保してあった枠。文字起こし・話者の識別・
 * まとめを足したときに、そこへ埋めるだけで済んだので
 * **SCHEMA_VERSION は 1 のまま**（マイグレーションを 1 度も書いていない）。
 * 枠を増やすときは同じやり方を続けること。
 */

/**
 * レコードの形の版。
 *
 * **IndexedDB の版（db.ts の DB_VERSION）とは別物。** ここを上げても
 * onupgradeneeded は発火しないので、db.ts の upgrade は一度も走らない
 * （以前このコメントは「db.ts の migrate を更新する」と書いていたが、
 * migrate という関数は存在せず、指示どおりに書いても実行されない）。
 *
 * 上げたときに変換するのは**読み出し側**。storage/meetings.ts の
 * getMeeting / listMeetings と storage/backup.ts の復元で schemaVersion を
 * 見て直すことになる。**いまその 3 か所は schemaVersion を読んでいない**
 * （書いているのは meetings.ts の buildMeeting だけ）。
 */
export const SCHEMA_VERSION = 1

// ---------------------------------------------------------------------------
// 会議
// ---------------------------------------------------------------------------

export type MeetingStatus =
  /** 録音中。ハートビートが更新されている。 */
  | 'recording'
  /** 録音中にアプリが終了した。復旧の対象。 */
  | 'interrupted'
  /** 録音が正常に終了した。 */
  | 'completed'
  /** 外部の音声ファイルを取り込んだ。 */
  | 'imported'

export type TranscriptStatus =
  | 'none'
  | 'queued'
  | 'running'
  /** 途中まで完了して中断された（再開可能）。 */
  | 'partial'
  | 'done'
  | 'failed'

export type AudioContainer = 'webm' | 'mp4' | 'ogg' | 'wav' | 'mp3' | 'other'

export interface AudioMeta {
  /** MediaRecorder に渡した（または取り込んだファイルの）MIME タイプ。 */
  mimeType: string
  container: AudioContainer
  /** 記録時の AudioContext.sampleRate。不明なら null。 */
  sampleRate: number | null
  channels: number | null
  /** 保存済みチャンク数（全パート合計）。 */
  chunkCount: number
  totalBytes: number
  /** 1 チャンクの目標長 (ms)。復旧時の欠損量の見積りに使う。 */
  chunkMs: number
  /**
   * パート数。
   *
   * 着信や他アプリによるマイク奪取で MediaRecorder が停止した場合、
   * 新しい MediaRecorder で録音を再開する。各 MediaRecorder の出力は
   * それぞれ独立したコンテナ（ヘッダ付き）なので、単純に連結しても
   * 1 本の音声ファイルにはならない。そのため「パート」として分けて保持し、
   * 書き出し時にデコードして PCM レベルで連結する。
   *
   * 通常は 1。
   */
  partCount: number
  /** 各パートの区切り情報。パートをまたぐ再生・書き出しに使う。 */
  parts: AudioPart[]
  /**
   * 保存に失敗して失われたチャンクの数。
   *
   * 再試行しても書き込めなかった場合に増える。記録しておかないと
   * 「音声が飛んでいる」ことに後から誰も気付けない。
   */
  lostChunks?: number
  /** 取り込み元のファイル名（imported のとき）。 */
  sourceFileName?: string
  /**
   * 音声を自動削除した時刻。
   *
   * 削除したことを記録に残さないと、再生画面に「音声がありません」と出るだけで、
   * 利用者からは**壊れたのか消したのか区別できない**。
   * 文字起こしは残るので、レコード自体は消さない。
   */
  audioDeletedAt?: number
}

/** 1 つの MediaRecorder セッションに対応する音声のかたまり。 */
export interface AudioPart {
  /** 0 から始まる連番。 */
  index: number
  mimeType: string
  /** このパートに属するチャンクの seq 範囲（両端を含む）。 */
  firstSeq: number
  lastSeq: number
  /** 録音開始からの経過時間 (ms)。 */
  startMs: number
  endMs: number
  bytes: number
  /**
   * このパートが始まった理由。
   *
   * 'rotate' は長さの上限で区切ったもの（中断ではない）。区別しないと、
   * 1 時間の正常な録音が「中断あり」と表示されて壊れたように見える。
   */
  reason: 'initial' | 'restart-after-interruption' | 'rotate'
}

export type MarkerKind =
  /** 決定事項 */
  | 'decision'
  /** ToDo・宿題 */
  | 'todo'
  /** 重要 */
  | 'important'
  /** 保留・持ち帰り */
  | 'pending'
  /** 議題の切り替わり */
  | 'topic'

export interface Marker {
  id: string
  /** 録音開始からの経過時間 (ms)。 */
  atMs: number
  kind: MarkerKind
  /** 任意のメモ。議題マーカーでは議題名として使う。 */
  note?: string
  createdAt: number
}

/**
 * 話者。Phase 3 の声紋登録で使う。
 * 端末内のメンバー名簿として会議をまたいで再利用する。
 */
export interface Participant {
  id: string
  name: string
  /** 役職・所属など任意の補足。 */
  role?: string
  /** UI 上の色（話者ごとの色分け）。 */
  colorIndex: number
  /** 声紋（話者埋め込み）の ID。未登録なら undefined。 */
  voiceprintId?: string
  createdAt: number
  updatedAt: number
}

/** ある会議に紐づく話者の参照。 */
export interface MeetingParticipant {
  /** 名簿の Participant.id。その場限りの話者なら undefined。 */
  participantId?: string
  /** この会議での表示名。 */
  displayName: string
  colorIndex: number
  /**
   * 話者分離が割り当てた内部キー（"S0" / "S1" ...）。
   * 分離結果と表示名を結び付ける。
   */
  speakerKey?: string
  /**
   * 表示名を人が手で直したか。
   *
   * 声紋で当たった名前は、割り当て直しのたびに書き戻される。その条件が
   * 「participantId が付いているなら機械由来」だったが、renameSpeaker は
   * participantId を残したまま名前だけ変えるので、**手で直した名前が
   * 毎回もとに戻っていた**。印を分けて、直したものは書き戻さない。
   */
  nameEdited?: boolean
}

/**
 * 録音中に「いま話しているのはこの人」と指した記録。
 *
 * 会議中にタップするだけで、後の話者識別に**正解**を与えられる。
 * 声紋の登録が無くても実名が出せるようになり、登録があっても
 * こちらが優先される（その場の人の判断より確かなものは無い）。
 */
export interface SpeakerHint {
  id: string
  /** 録音開始からの経過時間 (ms)。 */
  atMs: number
  /** 名簿の Participant.id。 */
  participantId: string
  createdAt: number
}

/** 文字起こしの 1 発言。 */
export interface Segment {
  id: string
  startMs: number
  endMs: number
  /** 話者分離の内部キー。未判定なら undefined。 */
  speakerKey?: string
  text: string
  /**
   * モデルの平均対数確率など。
   *
   * **まだ誰も入れていないし、誰も読んでいない。** 低信頼の発言に印を付ける
   * ための余地として置いてある。入れるなら transformers.js の出力から拾い、
   * 画面側で「聞き取りが怪しい」と示すことになる。
   * 「使っている」と読める書き方にしないこと（実装済みと誤解される）。
   */
  confidence?: number
  /**
   * **本文**を人が手で直したか。文字起こしをやり直すときに上書きしない判断に使う。
   *
   * 話者を直したかは speakerEdited が持つ。**この 2 つを 1 つの印で
   * 兼ねてはいけない。** 兼ねていたとき、誤変換を 1 文字直しただけの発言が
   * 「話者も手で直したもの」と見なされ、以後どれだけ割り当て直しても
   * その発言だけ古い話者のまま残った。
   */
  edited?: boolean
  /**
   * **話者**を人が手で付け替えたか。話者の割り当て直しで上書きしない判断に使う。
   *
   * undefined は「この印が無かった頃の記録」。そのときは edited を見て
   * 従来どおり守る（機械が人の修正を戻すより、余分に守る方が害が小さい）。
   */
  speakerEdited?: boolean
}

export interface SummaryTodo {
  id: string
  text: string
  /** 担当者（推定）。 */
  assignee?: string
  /** 期限（推定、原文の表記をそのまま保持）。 */
  due?: string
  /** 根拠となった発言の Segment.id。 */
  sourceSegmentIds: string[]
}

export interface Summary {
  /** 議題の一覧。 */
  topics: string[]
  /** 決定事項。 */
  decisions: string[]
  todos: SummaryTodo[]
  /** 保留・次回への持ち越し。 */
  pending: string[]
  generatedAt: number
  /**
   * 生成方法。
   *
   * いま作られるのは 'extractive'（抽出型）だけ。'manual' は
   * 「人が手で組み立てたまとめ」を将来入れるための余地で、
   * **まだ誰も書き込まない**。読む側は 'extractive' 前提で書いてよい。
   */
  method: 'extractive' | 'manual'
}

export interface TranscriptState {
  status: TranscriptStatus
  /** 使用したモデル ID。 */
  model?: string
  language?: string
  /** 0..1。処理済みの音声長 / 全体。 */
  progress?: number
  /** 再開位置 (ms)。partial のとき有効。 */
  processedUntilMs?: number
  updatedAt?: number
  error?: string
  /**
   * 無音として推論を省いた長さ (ms)。
   *
   * **結果が 0 件だったときの説明に使う。** 「完了」とだけ出して中身が空だと、
   * 成功したのか失敗したのか利用者には区別がつかない。ここに実測を残しておけば、
   * 「29 秒のうち 29 秒を無音と判定した」と画面で伝えられる。
   */
  silentMs?: number
  /** そのとき「無音を飛ばす」が有効だったか。上の値の読み方が変わる。 */
  skipSilence?: boolean
}

export interface Meeting {
  id: string
  schemaVersion: number
  title: string
  /** レコード作成時刻。 */
  createdAt: number
  /** 録音開始時刻（epoch ms）。 */
  startedAt: number
  /** 録音終了時刻。録音中は undefined。 */
  endedAt?: number
  /** 音声の長さ (ms)。録音中は「現時点までの長さ」。 */
  durationMs: number
  status: MeetingStatus
  /**
   * 録音中に定期更新する生存時刻。
   * 起動時にこれが古いまま status='recording' のレコードは
   * 異常終了とみなし 'interrupted' に落として復旧を促す。
   */
  heartbeatAt?: number
  audio: AudioMeta
  markers: Marker[]
  participants: MeetingParticipant[]
  segments?: Segment[]
  transcript: TranscriptState
  summary?: Summary
  /** 録音中にタップで与えた「いま話している人」の記録。 */
  speakerHints?: SpeakerHint[]
  tags: string[]
  /** 想定される主要言語。文字起こしのヒントに使う。 */
  lang: 'ja' | 'en'
  /** 自由記述メモ。 */
  notes?: string
  /** 録音に使ったマイクのラベル（あれば）。 */
  deviceLabel?: string
}

// ---------------------------------------------------------------------------
// 音声チャンク
// ---------------------------------------------------------------------------

/**
 * 録音中に一定間隔で保存する音声の断片。
 *
 * 重要: MediaRecorder の timeslice 出力は 2 個目以降は単独で再生できない。
 * seq 順にすべて連結して初めて 1 本の音声ファイルになる。
 */
export interface AudioChunk {
  meetingId: string
  /** 0 から始まる連番（パートをまたいで通し番号）。 */
  seq: number
  /** 属するパートの index。 */
  part: number
  blob: Blob
  bytes: number
  /** 録音開始からの経過時間 (ms)。おおよその値。 */
  atMs: number
  createdAt: number
}

// ---------------------------------------------------------------------------
// 設定
// ---------------------------------------------------------------------------

export interface Settings {
  /** チャンク保存間隔 (ms)。短いほど異常終了時の損失が減るが書き込みが増える。 */
  chunkMs: number
  /** 録音時のビットレート (bps)。 */
  audioBitsPerSecond: number
  /** 録音中に画面ロックを抑止する。 */
  keepScreenAwake: boolean
  /**
   * エコーキャンセル。スピーカーを鳴らさない対面会議では不要で、
   * 有効にすると遠くの声を消してしまうことがあるため既定は無効。
   */
  echoCancellation: boolean
  /**
   * ノイズ抑制。定常ノイズは減るが、小さな声も削られて
   * 文字起こしの精度が落ちることがあるため既定は無効。
   */
  noiseSuppression: boolean
  /**
   * 自動ゲイン調整。テーブル上の端末から離れた話者の声を持ち上げるため
   * 既定で有効。複数話者の録音では効果が大きい。
   */
  autoGainControl: boolean
  /** マイクが奪われたときに自動で録音を再開する。 */
  autoRestartOnInterruption: boolean
  /** 既定の言語。 */
  defaultLang: 'ja' | 'en'
  /**
   * 録音終了後に自動で文字起こしを始める。
   *
   * **まだ配線していない。** 画面にも出していないので実害は無いが、
   * 実装するなら「会議直後の端末は熱く、電池も減っている」ことを踏まえて
   * 判断すること（勝手に数十分の推論を始めてよい場面ばかりではない）。
   */
  autoTranscribe: boolean
  /**
   * 文字起こしに使うモデルの ID（src/models/catalog.ts の ModelId）。
   *
   * 空文字なら「端末に応じた推奨」に従う。型を ModelId にしないのは 2 つの理由から。
   *  - core は models に依存しない層にしておきたい
   *  - カタログから消えた ID が保存されていても壊れないようにしたい
   *    （使う側で findModel() を通し、見つからなければ推奨へ落とす）
   */
  transcribeModelId: string
  /**
   * 文字起こしで無音を飛ばす。
   *
   * 有効にすると発話している区間だけを認識に掛ける。会議の録音は
   * 話していない時間の方が長いので処理が大きく速くなり、無音に対して
   * Whisper が実在しない語を返すことも防げる。
   *
   * 既定で有効。切る場面は「小さな声が拾えていない」と疑うときで、
   * 切れば必ず全区間を認識する（遅くなるが取りこぼしは起きない）。
   */
  skipSilence: boolean
  /**
   * 文字起こしの精度と速さの釣り合い。
   *
  /**
   * 文字起こしが終わった会議の音声を、何日後に自動削除するか。
   *
   * 0 なら削除しない（既定）。**利用者のデータを消す設定なので既定は無効**にする。
   * 録音は 1 時間で数十MBあり、溜まると端末の容量を圧迫する。文字起こしと
   * 打刻を残せば議事録としての役目は果たせるので、音声だけを落とす選択肢を置く。
   *
   * 削除するのは「文字起こしが完了している」会議に限る。未完了の音声を消すと
   * 二度と文字にできない（音声はどこからも復元できない）。
   */
  deleteAudioAfterDays: number
  /*
   * クロスオリジン分離（COOP/COEP）の状態はここに持たない。
   * Service Worker 側の Cache Storage が唯一の持ち主である。
   * 二重に持つと、片方だけ書き込まれたときに UI と実態がずれて
   * 元に戻せなくなる。UI は swStore.coiEnabled を見ること。
   */
  /** 詳細ログを残す。 */
  verboseLogging: boolean
  /** テーマ。 */
  theme: 'dark' | 'light' | 'system'
}

export const DEFAULT_SETTINGS: Settings = {
  chunkMs: 5000,
  audioBitsPerSecond: 64000,
  keepScreenAwake: true,
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: true,
  autoRestartOnInterruption: true,
  defaultLang: 'ja',
  autoTranscribe: false,
  transcribeModelId: '',
  skipSilence: true,
  deleteAudioAfterDays: 0,
  verboseLogging: false,
  theme: 'dark',
}

// ---------------------------------------------------------------------------
// 表示用の派生型
// ---------------------------------------------------------------------------

/** 会議一覧で使う軽量サマリー（音声 Blob を読み込まない）。 */
export interface MeetingListItem {
  id: string
  title: string
  startedAt: number
  durationMs: number
  status: MeetingStatus
  totalBytes: number
  markerCount: number
  transcriptStatus: TranscriptStatus
  tags: string[]
}

export const MARKER_LABELS: Record<MarkerKind, string> = {
  decision: '決定事項',
  todo: 'ToDo',
  important: '重要',
  pending: '保留',
  topic: '議題',
}

export const MARKER_ICONS: Record<MarkerKind, string> = {
  decision: '✓',
  todo: '☐',
  important: '★',
  pending: '⏸',
  topic: '▸',
}
