/**
 * 音声の書き出し。
 *
 * 2 つの形式を用意する。
 *
 *   original … 録音したコンテナ（webm / m4a）そのまま。
 *              変換不要で速く、サイズも小さい。通常はこちら。
 *
 *   wav      … デコードして 16kHz モノラルの WAV に変換。
 *              ・中断でコンテナのメタ情報が壊れている音声を救う
 *              ・複数パートに分かれた録音を 1 本にまとめる
 *              ただし変換に時間がかかり、ファイルは大きくなる。
 */

import { fileStamp, formatDurationJa, sanitizeFileName } from '../core/format'
import { createLogger } from '../core/logger'
import type { Meeting } from '../core/types'
import { extensionFromMime } from '../audio/formats'
import { estimateWavBytes, partsToWav } from '../audio/wav'
import { assembleAudio } from '../storage/meetings'
import type { ShareableFile } from './share'

const log = createLogger('export/audio')

export type AudioExportFormat = 'original' | 'wav'

export interface AudioExportResult {
  files: ShareableFile[]
  /** ユーザーに伝えるべき注意（欠番、パート分割、変換失敗など）。 */
  warnings: string[]
  totalBytes: number
}

function baseName(meeting: Meeting): string {
  return `${sanitizeFileName(meeting.title, '議事録')}_${fileStamp(meeting.startedAt)}`
}

/**
 * WAV に変換した場合のファイルサイズの見積り（バイト）。
 *
 * 長さが分からない（取り込んだファイルで durationMs = 0）場合は
 * 見積れないので null を返す。0 を返すと UI が「約 44 B」と表示してしまう。
 */
export function estimateWavExportBytes(meeting: Meeting): number | null {
  if (meeting.durationMs <= 0) return null
  return estimateWavBytes(meeting.durationMs)
}

/**
 * WAV 変換を勧めるべきか。
 *
 * 「そのままでは 1 本のファイルにできない」場合を対象にする。
 * partCount ではなく **音声を持つパートの数** で判定する。
 * チャンクを 1 つも持たないパート（再開直後に再び中断した場合に生じる）は
 * 書き出し対象にならないため、数えると 1 本で済む録音にも WAV を勧めてしまう。
 *
 * 欠番の有無は実際にチャンクを読まないと分からないため、ここでは判定しない
 * （書き出しの準備時に assembleAudio が検出して警告する）。
 */
export function shouldPreferWav(meeting: Meeting): boolean {
  const withAudio = meeting.audio.parts.filter((p) => p.bytes > 0).length
  return withAudio > 1
}

/**
 * 音声を書き出せる形にする。
 *
 * 共有 API はユーザー操作直後にしか呼べないため、
 * この関数（時間がかかる）を先に実行して結果を保持し、
 * 別のタップで shareFiles() を呼ぶ構成にすること。
 */
export async function prepareAudioExport(
  meeting: Meeting,
  format: AudioExportFormat,
  onProgress?: (done: number, total: number) => void,
): Promise<AudioExportResult> {
  const assembled = await assembleAudio(meeting.id)
  const warnings: string[] = []

  if (assembled.parts.length === 0) {
    throw new Error('保存された音声がありません')
  }

  if (assembled.missing.length > 0) {
    // 「その部分だけ音が飛ぶ」とは限らない。webm / mp4 は前のデータに依存して
    // 復号するため、途中が抜けるとそこから先がまとめて再生できなくなることがある。
    warnings.push(
      `音声の一部（${assembled.missing.length} 個の断片）が保存されていません。` +
        '欠けた箇所から先が再生できない場合があります。',
    )
  }

  if ((meeting.audio.lostChunks ?? 0) > 0) {
    warnings.push(
      `録音中に ${meeting.audio.lostChunks} 個の音声断片を保存できませんでした。` +
        'その区間は音声に含まれていません。',
    )
  }

  if (assembled.emptyParts.length > 0) {
    warnings.push(
      /*
        原因を断定しない。「区切った直後に録音を終えた」場合にも空のパートは
        残るので、常に「記録できなかった」と言うと嘘になることがある。
      */
      `音声を持たないパートがあります（パート ${assembled.emptyParts.map((i) => i + 1).join(', ')}）。` +
        '中断が重なって記録できなかった場合のほか、区切った直後に録音を終えた場合にも生じます。' +
        '他のパートの音声はそのまま書き出されます。',
    )
  }

  if (format === 'wav') {
    log.info('WAV へ変換します', {
      id: meeting.id,
      parts: assembled.parts.length,
      durationMs: meeting.durationMs,
    })

    const result = await partsToWav(assembled.parts, meeting.durationMs, {
      ...(onProgress ? { onProgress } : {}),
    })

    if (result.failedParts.length > 0) {
      warnings.push(
        `${result.failedParts.length} 個のパートを変換できませんでした` +
          `（パート ${result.failedParts.map((i) => i + 1).join(', ')}）。` +
          'その区間は音声に含まれていません。',
      )
    }

    /*
     * 記録より短くなった場合は必ず伝える。
     *
     * 欠番でコンテナが壊れていると、デコードは例外を出さずに壊れた地点までを
     * 返す。つまり「失敗」としては現れないまま音声だけが失われる。
     * ここで黙っていると、1 時間の会議を書き出したつもりで数分のファイルを
     * 配ってしまう。
     */
    if (result.shortfallMs > 0) {
      /*
       * **「記録 N 分に対して変換できたのは M 分」という書き方はできない。**
       *
       * パートの途中が壊れて短くなった場合、その不足は次のパートの開始位置に
       * 合わせて挿入する無音で埋まる。つまり全体の長さは記録どおりのまま、
       * 中身だけが失われる。長さを引き算で見せると
       * 「記録は 60 分ですが、変換できたのは 60 分でした」になる。
       * 失われた量そのものを言う。
       */
      warnings.push(
        `録音のうち ${formatDurationJa(result.shortfallMs)} ぶんの音声が失われています` +
          '（その区間は無音になります）。' +
          '「音声（そのまま）」での書き出しも確認してください。',
      )
    }

    if (result.insertedSilenceMs > 0) {
      warnings.push(
        `中断していた ${formatDurationJa(result.insertedSilenceMs)} は無音として埋めています` +
          '（打刻の時刻と再生位置を一致させるため）。',
      )
    }

    return {
      files: [{ blob: result.blob, fileName: `${baseName(meeting)}.wav` }],
      warnings,
      totalBytes: result.blob.size,
    }
  }

  // original
  // container から直に拡張子を作ると 'other' がそのまま拡張子になってしまうため、
  // MIME タイプから引く（.m4a や未知形式の .bin もここで面倒を見る）
  const extension = extensionFromMime(meeting.audio.mimeType)
  const name = baseName(meeting)

  if (assembled.parts.length === 1) {
    const blob = assembled.parts[0]!.blob
    return {
      files: [{ blob, fileName: `${name}.${extension}` }],
      warnings,
      totalBytes: blob.size,
    }
  }

  // パートが複数ある場合、そのままでは 1 本にできない
  warnings.push(
    `録音が ${assembled.parts.length} 個に分かれています（録音中に中断があったため）。` +
      '1 本のファイルにまとめる場合は WAV 形式を選んでください。',
  )

  // ファイル名のパート番号は UI の「パート N」表示と揃えるため、
  // 配列の添字ではなく実際の index を使う
  const maxLabel = Math.max(...assembled.parts.map((p) => p.index + 1))
  const digits = String(maxLabel).length
  return {
    files: assembled.parts.map((p) => ({
      blob: p.blob,
      fileName: `${name}_part${String(p.index + 1).padStart(digits, '0')}.${extension}`,
    })),
    warnings,
    totalBytes: assembled.parts.reduce((sum, p) => sum + p.blob.size, 0),
  }
}
