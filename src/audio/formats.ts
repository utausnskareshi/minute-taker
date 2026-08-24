/**
 * 録音フォーマットの選定。
 *
 * ブラウザごとに対応コンテナが違うので実行時に判定する。
 *   Android Chrome : audio/webm;codecs=opus   ← 最良（低ビットレートで高音質）
 *   iOS Safari     : audio/mp4                 ← AAC。下記の理由でこちらを選ぶ
 *   Firefox        : audio/ogg;codecs=opus
 *
 * Opus を優先するのは、同じビットレートでの音質が AAC より良く、
 * 文字起こしにも有利なため。
 *
 * ただし **録音できることと再生できることは別**。iPhone の Safari は
 * webm/opus を録音できるようになったが、audio 要素での再生は安定しない。
 * 録音できる形式だけで選ぶと、自分で録った音声を自分の端末で聴けない
 * （実機で、再生欄に「エラー」と出たまま使う状態になった）。
 * そのため両方を満たすものを優先する。
 */

import { createLogger } from '../core/logger'
import type { AudioContainer } from '../core/types'

const log = createLogger('audio/formats')

/** 優先順に並べた候補。 */
const CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/ogg;codecs=opus',
  'audio/webm',
  'audio/mp4;codecs=mp4a.40.2', // AAC-LC
  'audio/mp4',
  'audio/aac',
  'audio/mpeg',
] as const

export interface RecordingFormat {
  /** MediaRecorder に渡す MIME タイプ。空文字はブラウザ既定に任せる。 */
  mimeType: string
  container: AudioContainer
  /** 書き出し時の拡張子（ドットなし）。 */
  extension: string
}

export function containerFromMime(mime: string): AudioContainer {
  const m = mime.toLowerCase()
  if (m.includes('webm')) return 'webm'
  if (m.includes('ogg')) return 'ogg'
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac') || m.includes('x-m4a')) {
    return 'mp4'
  }
  if (m.includes('wav')) return 'wav'
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3'
  return 'other'
}

export function extensionFromMime(mime: string): string {
  switch (containerFromMime(mime)) {
    case 'webm':
      return 'webm'
    case 'ogg':
      return 'ogg'
    // .m4a の方が iOS / Windows で「音声ファイル」として素直に開ける
    case 'mp4':
      return 'm4a'
    case 'wav':
      return 'wav'
    case 'mp3':
      return 'mp3'
    default:
      return 'bin'
  }
}

function isSupported(mime: string): boolean {
  if (typeof MediaRecorder === 'undefined') return false
  // 古い Safari には isTypeSupported が無い
  if (typeof MediaRecorder.isTypeSupported !== 'function') return false
  try {
    return MediaRecorder.isTypeSupported(mime)
  } catch {
    return false
  }
}

/**
 * その形式を **再生** できるか（'' 以外なら可）。
 *
 * 録音できることと再生できることは別に確かめる必要がある。
 * この判定は再生画面からも使う（再生できない形式なら、標準の音声要素に
 * 渡す前に「変換して再生する」経路へ回す）。
 */
export function canPlayMime(mime: string): boolean {
  if (!mime) return true
  if (typeof document === 'undefined') return true
  try {
    return document.createElement('audio').canPlayType(mime) !== ''
  } catch {
    return true
  }
}

/**
 * 再生の確かさ。小さいほど確実に再生できる。
 *
 * canPlayType は 'probably' / 'maybe' / '' を返す。
 * 'maybe' は「コンテナは知っているが中身のコーデックは分からない」の意で、
 * 実際に鳴るかは分からない。**録音した音声を自分の端末で聴けない**のは
 * 録音アプリとして成立しないので、確実な方を優先する。
 *
 * これを UA の判定に置き換えないこと。ブラウザの対応は版ごとに変わり、
 * 判定を書いた時点の思い込みが残り続ける（実機で「iOS は webm を録音
 * できない」という前提が外れていて踏んだ）。
 */
function playbackConfidence(mime: string): number {
  if (typeof document === 'undefined') return 1
  try {
    const answer = document.createElement('audio').canPlayType(mime)
    if (answer === 'probably') return 0
    if (answer === 'maybe') return 1
    return 2
  } catch {
    return 1
  }
}

/** 対応している候補をすべて返す（診断画面で表示する）。 */
export function listSupportedMimeTypes(): string[] {
  return CANDIDATES.filter(isSupported)
}

let cached: RecordingFormat | null | undefined

/**
 * この端末で使う録音フォーマットを決める。
 * MediaRecorder 自体が無い場合は null。
 */
export function pickRecordingFormat(): RecordingFormat | null {
  if (cached !== undefined) return cached

  if (typeof MediaRecorder === 'undefined') {
    log.error('MediaRecorder が使えません')
    cached = null
    return null
  }

  /*
   * 「録音できて、かつ確実に再生できる」ものを優先する。
   *
   * 録音できる形式だけで選ぶと、自分で録った音声を自分の端末で聴けない
   * ことがある。確からしさ（probably / maybe）が同じなら、上の
   * CANDIDATES の並び（音質の good 順）で決める。
   */
  const recordable = CANDIDATES.filter(isSupported)
  const ranked = recordable
    .map((mime, order) => ({ mime, order, confidence: playbackConfidence(mime) }))
    .sort((a, b) => a.confidence - b.confidence || a.order - b.order)
  const found = ranked[0]?.mime

  if (found && playbackConfidence(found) > 1) {
    log.warn('録音できる形式をこの端末で再生できません', { recordable })
  }

  if (found) {
    cached = {
      mimeType: found,
      container: containerFromMime(found),
      extension: extensionFromMime(found),
    }
  } else {
    // isTypeSupported が無い / どれも通らない場合はブラウザ既定に任せる。
    // 実際の MIME は MediaRecorder.mimeType から録音開始後に取得する。
    log.warn('対応フォーマットを判定できないため、ブラウザ既定に任せます')
    cached = { mimeType: '', container: 'other', extension: 'bin' }
  }

  log.info('録音フォーマットを決定しました', cached)
  return cached
}

/** テスト・診断用にキャッシュを捨てる。 */
export function resetFormatCache(): void {
  cached = undefined
}
