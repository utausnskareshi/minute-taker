/**
 * 話者モデル（声の特徴を数値にするモデル）のカタログ。
 *
 * 文字起こしモデル（models/catalog.ts）とは別に持つ。役割も大きさも
 * まったく違い、片方だけ入れて使う場面があるため（文字起こしだけ使う人に
 * 26MB を強要しない）。
 *
 * URL の組み立ては models/catalog.ts の repoFileUrl に通す。**保管庫のキーは
 * その文字列そのもの**で、1 文字違うと「ダウンロード済みなのに見つからない」
 * という分かりにくい失敗になる。組み立てる場所を増やしてはいけない。
 *
 * ## 何のモデルか
 *
 * WeSpeaker（VoxCeleb で学習した ResNet34）。4 秒程度の音声から 256 次元の
 * ベクトルを出し、同じ人の声どうしは近く、別の人の声は遠くなる。
 * 「誰が話したか」はこのベクトルを寄せ集めて決める。
 *
 * ## 精度を落とさない
 *
 * int8 版（6.7MB）もあるが使わない。話者の判別は**ベクトルの距離**で決めるので、
 * 量子化でベクトルが少しずれると別人と同一人物の境目が崩れる。文字起こしは
 * 多少崩れても文字として読めるが、話者は取り違えると議事録の意味が変わる。
 * 26MB は文字起こしモデル（40〜250MB）に比べれば小さい。
 *
 * ライセンスは CC-BY-4.0（配布元の表示）。表示義務があるため
 * third-party-notices.txt に記載する。モデル自体はリポジトリに含めず、
 * 利用者の端末が配布元から取得する。
 */

import { repoFileUrl } from '../models/catalog'
import type { DownloadTarget } from '../models/download'
import { clearSegments, deleteFile, statFile } from '../models/store'

export const SPEAKER_REPO = 'onnx-community/wespeaker-voxceleb-resnet34-LM'

/** 画面に出す名前。 */
export const SPEAKER_LABEL = '話者モデル（声の聞き分け）'

/**
 * 埋め込みベクトルの次元。
 *
 * この値は「モデルがそう出す」ものであって、こちらで決められない。
 * 実際の出力と食い違ったら、寄せ集めの計算が黙って間違った距離を出す。
 * そのため受け取り側で必ず突き合わせる（diarize/embed.worker.ts）。
 */
export const EMBEDDING_DIM = 256

interface SpeakerFile {
  path: string
  bytes: number
  label: string
}

/**
 * 必要なファイル。
 *
 * bytes は実測値（HuggingFace の API から取得）。進捗表示と
 * 「空き容量が足りるか」の判定に使うので、概算では用が足りない。
 *
 * dtype に fp32 を指定すると transformers.js は onnx/model.onnx を要求する
 * （量子化版は model_quantized.onnx など別名になる）。
 */
const FILES: readonly SpeakerFile[] = [
  { path: 'config.json', bytes: 38, label: '設定ファイル' },
  { path: 'preprocessor_config.json', bytes: 371, label: '設定ファイル' },
  { path: 'onnx/model.onnx', bytes: 26_535_549, label: '声を聞き分ける部分' },
]

export function speakerFileUrl(path: string): string {
  return repoFileUrl(SPEAKER_REPO, path)
}

/** ダウンロードの対象一覧。 */
export function speakerTargets(): DownloadTarget[] {
  return FILES.map((file) => ({
    url: speakerFileUrl(file.path),
    bytes: file.bytes,
    label: file.label,
  }))
}

/** 必要な容量。 */
export function speakerBytes(): number {
  return FILES.reduce((sum, f) => sum + f.bytes, 0)
}

export interface SpeakerReadiness {
  ready: boolean
  presentBytes: number
  totalBytes: number
  missing: string[]
}

/**
 * 揃っているかを調べる。
 *
 * ファイルの本体は読まない（ヘッダのサイズだけ見る）。
 * 26MB を読み出すと、画面を開くたびに固まる。
 */
export async function checkSpeakerModel(): Promise<SpeakerReadiness> {
  let presentBytes = 0
  const missing: string[] = []
  for (const file of FILES) {
    const stored = await statFile(speakerFileUrl(file.path))
    if (stored) presentBytes += stored.bytes
    else missing.push(file.label)
  }
  return { ready: missing.length === 0, presentBytes, totalBytes: speakerBytes(), missing }
}

/** 話者モデルを削除する。推論エンジンは文字起こしと共用なので残す。 */
export async function removeSpeakerModel(): Promise<void> {
  for (const file of FILES) {
    const url = speakerFileUrl(file.path)
    await deleteFile(url)
    await clearSegments(url)
  }
}
