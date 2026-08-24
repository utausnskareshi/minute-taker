/**
 * 音声の取り込み。
 *
 * IC レコーダーや他のアプリで録った音声をこのアプリに入れて、
 * 打刻・文字起こし・話者の識別の対象にできるようにする。
 *
 * 取り込み経路は 2 つ。
 *   1. ファイル選択
 *   2. 他アプリからの共有（Android の共有ターゲット。Service Worker が受け取る）
 */

import { useEffect, useRef, useState } from 'react'
import { formatBytes, formatDurationJa } from '../../core/format'
import { containerFromMime } from '../../audio/formats'
import { createLogger } from '../../core/logger'
import { MAX_IMPORT_BYTES } from '../../core/swShared'
import { discardSharedAudio, peekSharedAudio } from '../../pwa/register'
import { appendChunk, createMeeting, deleteMeeting, patchMeeting } from '../../storage/meetings'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { invalidateMeetings, refreshStorageInfo, settingsStore } from '../../state/app'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { Button, Card, Field, SectionTitle } from '../components/common'
import { Icon } from '../components/Icon'
import { navigate } from '../hooks/useRoute'

const log = createLogger('import')

/*
 * 取り込みの上限は core/swShared.ts が持つ。
 *
 * Service Worker も同じ値で共有ファイルを弾いており、ここに書き写すと
 * ずれたときに **実際に適用された上限とは違う数字を案内する**ことになる
 * （下の 'toolarge' の文言がまさにそれを表示している）。
 */

/**
 * 音声の長さを調べる。
 *
 * decodeAudioData は長い音声でメモリを大量に使うため、
 * ここでは audio 要素のメタデータだけを読む（軽い）。
 * MediaRecorder が作った webm は duration が Infinity になることがあるので
 * その場合は null を返し、呼び出し側で扱う。
 */
/** 拡張子から MIME タイプを推測する（ファイル側が空だった場合の保険）。 */
function guessMimeFromName(fileName: string): string {
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''
  const map: Record<string, string> = {
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    aac: 'audio/aac',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    webm: 'audio/webm',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/ogg',
    flac: 'audio/flac',
  }
  return map[ext] ?? 'application/octet-stream'
}

export interface ProbeResult {
  /** 長さ (ms)。判定できなければ null。 */
  durationMs: number | null
  /**
   * この端末で再生・デコードできないと判明したか。
   *
   * 「長さが分からない」（webm の duration が Infinity など）と
   * 「そもそも扱えない形式」を区別する。前者は取り込んでよいが、
   * 後者は取り込んでも再生も変換もできない。
   */
  undecodable: boolean
}

function probeDuration(blob: Blob, timeoutMs = 10_000): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(blob)
    const audio = document.createElement('audio')
    audio.preload = 'metadata'

    let settled = false
    const finish = (durationMs: number | null, undecodable: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
      resolve({ durationMs, undecodable })
    }

    // 応答が無いだけでは「扱えない」と断定しない
    const timer = setTimeout(() => finish(null, false), timeoutMs)

    audio.addEventListener('loadedmetadata', () => {
      const seconds = audio.duration
      finish(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null, false)
    })

    // audio 要素の error は「この端末では扱えない」という決定的な信号
    audio.addEventListener('error', () => finish(null, true))

    audio.src = url
  })
}

interface Candidate {
  blob: Blob
  fileName: string
  durationMs: number | null
  /** 共有経由で来たか。 */
  fromShare: boolean
}

export function ImportScreen() {
  const { settings } = useStore(settingsStore)
  const inputRef = useRef<HTMLInputElement>(null)

  const [candidate, setCandidate] = useState<Candidate | null>(null)
  const [title, setTitle] = useState('')
  const [probing, setProbing] = useState(false)
  const [importing, setImporting] = useState(false)
  /*
   * 録音中は取り込まない。
   *
   * 取り込みは最大 2GB を IndexedDB へ書く。**録音のチャンク書き込みと
   * ストレージを取り合う**ので、バックアップ・音声の自動削除・性能計測を
   * 録音中に禁じているのと同じ理由がそのまま当てはまる。
   * ここだけ表から漏れていた。
   */
  const isRecording = isActiveRecorderState(useStore(recordingStore).state)

  /*
   * 共有ターゲットが失敗した場合、Service Worker はクエリで理由を伝えてくる。
   * これを拾わないと「共有したのに何も起きない」ようにしか見えない。
   */
  useEffect(() => {
    const reason = new URLSearchParams(location.search).get('share')
    if (!reason) return
    const messages: Record<string, string> = {
      empty: '共有されたデータに音声が含まれていませんでした。',
      toolarge: `共有されたファイルが大きすぎます（${formatBytes(MAX_IMPORT_BYTES)} まで）。`,
      failed: '共有されたファイルを受け取れませんでした。もう一度お試しください。',
    }
    showToast(messages[reason] ?? '共有されたファイルを取り込めませんでした。', 'error')
    // 同じメッセージが再表示されないよう履歴からクエリを外す
    history.replaceState(null, '', `${location.pathname}${location.hash}`)
  }, [])

  // 他アプリから共有されたファイルがあれば候補として読み込む。
  // キャッシュからの削除は取り込み完了時・破棄時に行う（途中で画面を離れても失われない）。
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const shared = await peekSharedAudio()
      if (!shared || cancelled) return
      if (shared.blob.size === 0 || shared.blob.size > MAX_IMPORT_BYTES) {
        log.warn('共有されたファイルのサイズが不正なため破棄しました', { bytes: shared.blob.size })
        await discardSharedAudio()
        showToast('共有されたファイルを取り込めませんでした。', 'error')
        return
      }
      setProbing(true)
      const probe = await probeDuration(shared.blob)
      if (cancelled) return
      setProbing(false)

      if (probe.undecodable) {
        log.warn('共有されたファイルはこの端末で再生できません', { name: shared.fileName })
        await discardSharedAudio()
        showToast(
          'この形式はこの端末で再生できないため取り込めません。m4a・mp3・wav などをお試しください。',
          'error',
        )
        return
      }

      setCandidate({
        blob: shared.blob,
        fileName: shared.fileName,
        durationMs: probe.durationMs,
        fromShare: true,
      })
      setTitle(shared.title || shared.fileName.replace(/\.[^.]+$/, ''))
      showToast('共有された音声を読み込みました', 'success')
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const handleFile = async (file: File) => {
    // 中身が無いファイルを取り込むと、再生も変換もできない会議が残るだけなので弾く
    if (file.size === 0) {
      showToast('このファイルは中身が空です。別のファイルを選んでください。', 'error')
      return
    }
    if (file.size > MAX_IMPORT_BYTES) {
      showToast(
        `ファイルが大きすぎます（${formatBytes(file.size)}）。` +
          `${formatBytes(MAX_IMPORT_BYTES)} までに分割してください。`,
        'error',
      )
      return
    }

    setProbing(true)
    // 共有経由の候補を置き換える場合は、元データも破棄する。
    // 残すと次に取り込み画面を開いたとき再び候補として現れる。
    if (candidate?.fromShare) void discardSharedAudio()
    setCandidate(null)
    try {
      const probe = await probeDuration(file)

      // 再生できないと判明したものは取り込まない。
      // 取り込んでも再生も変換もできず、原因の分からない会議が残るだけになる。
      if (probe.undecodable) {
        showToast(
          'この形式はこの端末で再生できないため取り込めません。m4a・mp3・wav などをお試しください。',
          'error',
        )
        return
      }

      setCandidate({
        blob: file,
        fileName: file.name,
        durationMs: probe.durationMs,
        fromShare: false,
      })
      setTitle(file.name.replace(/\.[^.]+$/, ''))
      if (probe.durationMs === null) {
        showToast('長さを判定できませんでした。取り込みは可能です。', 'warn')
      }
    } catch (err) {
      showError(err, 'ファイルを読み込めませんでした')
    } finally {
      setProbing(false)
    }
  }

  const handleImport = async () => {
    if (!candidate) return
    // ボタン側でも押せなくしているが、経路が増えても安全なようにここでも止める
    if (isRecording) {
      showToast('録音中は取り込めません。録音を終えてからお試しください。', 'warn')
      return
    }
    setImporting(true)
    try {
      /*
       * MIME が空のときは拡張子から推測する。
       * 決め打ちで audio/mpeg にすると、実体が m4a でも .mp3 として
       * 書き出されるなど、以後ずっと誤った形式として扱われる。
       */
      const mimeType = candidate.blob.type || guessMimeFromName(candidate.fileName)
      const meeting = await createMeeting({
        title: title.trim() || candidate.fileName,
        mimeType,
        container: containerFromMime(mimeType),
        sampleRate: null,
        channels: null,
        chunkMs: 0,
        lang: settings.defaultLang,
        status: 'imported',
        sourceFileName: candidate.fileName,
      })

      // 取り込んだファイルは 1 個のチャンクとして保存する。
      // 途中で失敗したら、音声を持たない会議レコードだけが残ってしまうので消す。
      const durationMs = candidate.durationMs ?? 0
      try {
        await appendChunk(meeting.id, candidate.blob, durationMs, 0)
        await patchMeeting(meeting.id, (m) => {
          m.status = 'imported'
          m.endedAt = m.startedAt + durationMs
          m.durationMs = durationMs
        })
      } catch (err) {
        log.error('音声の保存に失敗したため会議レコードを取り消します', err)
        await deleteMeeting(meeting.id).catch(() => undefined)
        throw err
      }

      // 取り込みが確定したので、共有経由の元データは消す
      if (candidate.fromShare) await discardSharedAudio()

      invalidateMeetings()
      void refreshStorageInfo()
      log.info('音声を取り込みました', {
        id: meeting.id,
        bytes: candidate.blob.size,
        durationMs,
      })
      showToast('取り込みました', 'success')
      navigate({ name: 'meeting', id: meeting.id })
    } catch (err) {
      showError(err, '取り込みに失敗しました')
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="stack stack--loose">
      <Card>
        <div className="card__title">音声ファイルを取り込む</div>
        <p className="text-sm text-muted">
          {'IC レコーダーや他のアプリで録った音声を取り込めます。' +
            '対応形式は端末のブラウザが再生できるもの（m4a・mp3・wav・webm など）です。'}
        </p>
      </Card>

      <input
        ref={inputRef}
        type="file"
        accept="audio/*,video/mp4,.m4a,.mp3,.wav,.webm,.ogg,.aac"
        style={{ display: 'none' }}
        onChange={(ev) => {
          const file = ev.target.files?.[0]
          // 値のリセットは handleFile を呼ぶ前に行う。
          // 空ファイルやサイズ超過で弾いたあとも、同じファイルを選び直せるようにするため
          // （リセットしないと change イベントが発火せず、選択できなくなる）。
          ev.target.value = ''
          if (file) void handleFile(file)
        }}
      />

      <Button
        icon="file"
        block
        size="lg"
        busy={probing}
        onClick={() => inputRef.current?.click()}
      >
        {probing ? '読み込んでいます…' : 'ファイルを選ぶ'}
      </Button>

      {candidate ? (
        <div className="stack stack--tight">
          <SectionTitle>取り込む内容</SectionTitle>
          <Card variant="accent">
            <div className="stack stack--tight">
              <div className="row">
                <Icon name="file" style={{ width: 18, height: 18, flex: 'none', color: 'var(--accent)' }} />
                <span className="truncate mono text-sm">{candidate.fileName}</span>
              </div>
              <div className="text-sm text-muted">
                {formatBytes(candidate.blob.size)}
                {' ・ '}
                {candidate.durationMs != null ? formatDurationJa(candidate.durationMs) : '長さ不明'}
                {' ・ '}
                {candidate.blob.type || '形式不明'}
              </div>
              {candidate.fromShare ? (
                <div className="text-xs text-subtle">他のアプリから共有されたファイルです。</div>
              ) : null}
            </div>
          </Card>

          <Field label="会議名">
            <input
              className="input"
              value={title}
              maxLength={120}
              onChange={(ev) => setTitle(ev.target.value)}
              placeholder={candidate.fileName}
              enterKeyHint="done"
            />
          </Field>

          <Button
            variant="primary"
            icon="import"
            block
            busy={importing}
            disabled={isRecording}
            onClick={() => void handleImport()}
          >
            取り込む
          </Button>
          {isRecording ? (
            <p className="text-xs text-subtle">
              {'録音中は取り込めません。保存の書き込みを取り合うと、' +
                '録音のほうが取りこぼします。録音を終えてからお試しください。'}
            </p>
          ) : null}
          <Button
            variant="ghost"
            block
            disabled={importing}
            onClick={() => {
              // 共有経由の候補を捨てるときは元データも消す（残しても再表示されるだけ）
              if (candidate.fromShare) void discardSharedAudio()
              setCandidate(null)
            }}
          >
            やめる
          </Button>
        </div>
      ) : null}

      <Card>
        <div className="card__title">他のアプリから直接送る</div>
        <p className="text-sm text-muted">
          {'Android では、ファイルアプリやボイスレコーダーの共有メニューに' +
            'Minute Taker が現れます。そこから直接送れます。' +
            'iOS はこの機能に対応していないため、上の「ファイルを選ぶ」を使ってください。'}
        </p>
      </Card>
    </div>
  )
}
