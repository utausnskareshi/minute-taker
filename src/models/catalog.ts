/**
 * 文字起こしモデルのカタログ。
 *
 * ここに書かれた URL は **transformers.js が実際に要求する URL と 1 文字も違ってはいけない**。
 * モデルの取得はアプリ側が受け持ち（models/download.ts）、推論時は
 * models/store.ts が Cache Storage から供給する（models/session.ts が
 * env.customCache に差し込む）。キーが食い違うと「ダウンロード済みなのに
 * 見つからない」という分かりにくい失敗になる。
 *
 * transformers.js 側の組み立ては次のとおり（dist を読んで確認済み）。
 *   pathJoin(env.remoteHost, env.remotePathTemplate, filename)
 *   = "https://huggingface.co/" + "{model}/resolve/{revision}/" + filename
 *
 * bytes は実測値（HuggingFace の API から取得）。進捗表示と
 * 「空き容量が足りるか」の判定に使うので、概算では用が足りない。
 */

/** モデルの識別子。設定に保存するので気軽に変えられない。 */
export type ModelId = 'whisper-tiny' | 'whisper-base' | 'whisper-small'

/**
 * 重みの精度。
 *
 * WebGPU では fp16、WASM では q8（int8 量子化）を使う。
 * WASM で fp16 を使っても速くならず、WebGPU で q8 を使うと
 * 逆に遅くなることがあるため、バックエンドと 1 対 1 で対応させる。
 */
export type Precision = 'q8' | 'fp16'

export interface ModelFile {
  /** リポジトリ内のパス。 */
  path: string
  bytes: number
  /**
   * 無くても読み込める補助ファイル。
   * 取得に失敗しても「準備完了」を妨げない。
   */
  optional?: boolean
}

export interface ModelSpec {
  id: ModelId
  /** HuggingFace のリポジトリ ID。 */
  repo: string
  /** 画面に出す名前。 */
  label: string
  /** パラメータ数の目安。 */
  params: string
  /** 日本語での実用度。ユーザーが選ぶ根拠になる。 */
  note: string
  /** 精度によらず必要なファイル（設定とトークナイザ）。 */
  shared: ModelFile[]
  /** 精度ごとの重み。 */
  weights: Record<Precision, ModelFile[]>
}

/** 既定のリビジョン。タグを固定するとモデル差し替え時に古いままになるため main を使う。 */
export const REVISION = 'main'

const HF_HOST = 'https://huggingface.co/'

/**
 * 精度によらず必要なファイル。
 *
 * vocab.json と merges.txt は入れていない。tokenizer.json が
 * 同じ情報を持っており、transformers.js は tokenizer.json を先に読むため、
 * 3.5MB を二重に落とすことになる。
 */
function sharedFiles(sizes: {
  config: number
  generation: number
  tokenizer: number
  tokenizerConfig: number
}): ModelFile[] {
  return [
    { path: 'config.json', bytes: sizes.config },
    { path: 'generation_config.json', bytes: sizes.generation },
    { path: 'preprocessor_config.json', bytes: 339 },
    { path: 'tokenizer.json', bytes: sizes.tokenizer },
    { path: 'tokenizer_config.json', bytes: sizes.tokenizerConfig },
    // 以下は無くても動くが、あると特殊トークンの扱いが正確になる
    { path: 'added_tokens.json', bytes: 34_604, optional: true },
    { path: 'special_tokens_map.json', bytes: 2_194, optional: true },
    { path: 'normalizer.json', bytes: 52_666, optional: true },
  ]
}

export const MODELS: readonly ModelSpec[] = [
  {
    id: 'whisper-tiny',
    repo: 'onnx-community/whisper-tiny',
    label: 'tiny（軽量）',
    params: '39M',
    note: '最も速いが日本語の精度は低い。固有名詞はほぼ拾えないため、短い打ち合わせや動作確認向け。',
    shared: sharedFiles({
      config: 2_243,
      generation: 3_772,
      tokenizer: 2_480_466,
      tokenizerConfig: 282_683,
    }),
    weights: {
      q8: [
        { path: 'onnx/encoder_model_quantized.onnx', bytes: 10_124_990 },
        { path: 'onnx/decoder_model_merged_quantized.onnx', bytes: 30_719_241 },
      ],
      fp16: [
        { path: 'onnx/encoder_model_fp16.onnx', bytes: 16_519_192 },
        { path: 'onnx/decoder_model_merged_fp16.onnx', bytes: 59_593_896 },
      ],
    },
  },
  {
    id: 'whisper-base',
    repo: 'onnx-community/whisper-base',
    label: 'base（標準）',
    params: '74M',
    note: '速さと精度の釣り合いが良い。日本語も実用になるが、固有名詞は用語集での補正が前提。',
    shared: sharedFiles({
      config: 2_243,
      generation: 3_832,
      tokenizer: 2_480_466,
      tokenizerConfig: 282_682,
    }),
    weights: {
      q8: [
        { path: 'onnx/encoder_model_quantized.onnx', bytes: 23_201_314 },
        { path: 'onnx/decoder_model_merged_quantized.onnx', bytes: 53_693_315 },
      ],
      fp16: [
        { path: 'onnx/encoder_model_fp16.onnx', bytes: 41_332_612 },
        { path: 'onnx/decoder_model_merged_fp16.onnx', bytes: 104_727_818 },
      ],
    },
  },
  {
    id: 'whisper-small',
    repo: 'onnx-community/whisper-small',
    label: 'small（精度重視）',
    params: '244M',
    note: '日本語がはっきり読める水準になる。そのぶん処理時間と発熱が増え、端末によっては待てない。',
    shared: sharedFiles({
      config: 2_227,
      generation: 3_893,
      tokenizer: 2_480_466,
      tokenizerConfig: 282_683,
    }),
    weights: {
      q8: [
        { path: 'onnx/encoder_model_quantized.onnx', bytes: 92_326_160 },
        { path: 'onnx/decoder_model_merged_quantized.onnx', bytes: 156_750_845 },
      ],
      fp16: [
        { path: 'onnx/encoder_model_fp16.onnx', bytes: 176_607_756 },
        { path: 'onnx/decoder_model_merged_fp16.onnx', bytes: 308_583_076 },
      ],
    },
  },
]

export function findModel(id: string): ModelSpec | undefined {
  return MODELS.find((m) => m.id === id)
}

/**
 * transformers.js が要求するのと同じ URL を作る。
 *
 * **URL を組み立てる場所はここだけにする。** 保管庫のキーはこの文字列そのもので、
 * 1 文字違うと「ダウンロード済みなのに見つからない」という分かりにくい失敗になる。
 * 話者モデル（diarize/catalog.ts）もこの関数を通す。
 *
 * encodeURIComponent はリビジョンにだけ掛ける（ライブラリ側もそうしている）。
 * パスに掛けると "onnx/..." のスラッシュが壊れる。
 */
export function repoFileUrl(repo: string, path: string): string {
  return `${HF_HOST}${repo}/resolve/${encodeURIComponent(REVISION)}/${path}`
}

export function fileUrl(spec: ModelSpec, path: string): string {
  return repoFileUrl(spec.repo, path)
}

/** ある精度で必要なファイルの一覧（共通ファイルを含む）。 */
export function filesFor(spec: ModelSpec, precision: Precision): ModelFile[] {
  return [...spec.shared, ...spec.weights[precision]]
}

/** ある精度で必要な総バイト数。任意ファイルも含めた最大値。 */
export function bytesFor(spec: ModelSpec, precision: Precision): number {
  return filesFor(spec, precision).reduce((sum, f) => sum + f.bytes, 0)
}

/** 必須ファイルだけのバイト数。「これだけあれば動く」という下限。 */
export function requiredBytesFor(spec: ModelSpec, precision: Precision): number {
  return filesFor(spec, precision)
    .filter((f) => !f.optional)
    .reduce((sum, f) => sum + f.bytes, 0)
}
