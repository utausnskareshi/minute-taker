/**
 * 会議詳細画面。
 *
 * 打刻（マーカー）をタップすると音声のその位置へ飛ぶ。
 * 会議直後に「決定事項のところだけ聞き直す」用途を想定している。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatDurationOrUnknown,
  formatTime,
  sanitizeTitle,
} from '../../core/format'
import { createLogger } from '../../core/logger'
import { MARKER_ICONS, MARKER_LABELS } from '../../core/types'
import { canPlayMime } from '../../audio/formats'
import { partsToWav } from '../../audio/wav'
import {
  estimateWavExportBytes,
  prepareAudioExport,
  shouldPreferWav,
  type AudioExportFormat,
} from '../../export/audio'
import { prepareDocxExport } from '../../export/docx'
import { prepareMinutesExport, type MinutesFormat } from '../../export/minutes'
import { printMinutes } from '../../export/print'
import { prepareSubtitleExport, type SubtitleFormat } from '../../export/subtitles'
import { canShareFiles, downloadFiles, shareFiles, type ShareableFile } from '../../export/share'
import {
  assembleAudio,
  deleteMeeting,
  patchMeeting,
  removeMarker,
  type AssembledPart,
} from '../../storage/meetings'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { invalidateMeetings, refreshStorageInfo } from '../../state/app'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { Badge, Button, Card, EmptyState, Progress, SectionTitle } from '../components/common'
import { AudioPlayer, type PlaybackFailure } from '../components/AudioPlayer'
import { SpeakerSection } from '../components/SpeakerSection'
import { SummarySection } from '../components/SummarySection'
import { TranscriptSection } from '../components/TranscriptSection'
import { isTranscribingStatus, transcribeStore } from '../../transcribe/TranscribeController'
import { diarizeStore, isDiarizingStatus } from '../../diarize/DiarizeController'
import { Icon } from '../components/Icon'
import { ConfirmSheet, Sheet } from '../components/Sheet'
import { navigate } from '../hooks/useRoute'
import { useMeeting } from '../hooks/useMeetings'

const log = createLogger('playback')

type ExportChoice =
  | { kind: 'audio'; format: AudioExportFormat }
  | { kind: 'minutes'; format: MinutesFormat }
  | { kind: 'docx' }
  | { kind: 'subtitle'; format: SubtitleFormat }

interface PreparedExport {
  choice: ExportChoice
  files: ShareableFile[]
  warnings: string[]
  totalBytes: number
}

export function MeetingDetailScreen({ id }: { id: string }) {
  const { meeting, loading, reload } = useMeeting(id)
  /**
   * この会議がいま文字起こし中かどうか。
   *
   * 判定は TranscribeController に集約したものを使う（書き写さない）。
   * 購読しないと、実行が終わってもボタンが無効のまま残る。
   */
  const transcribe = useStore(transcribeStore)
  const isBeingTranscribed =
    isTranscribingStatus(transcribe.status) && transcribe.meetingId === id

  /**
   * この会議がいま話者識別中かどうか。
   *
   * 文字起こしとまったく同じ理由で削除を止める必要がある。
   * 消しても実行は止まらず、書き戻し先だけが消える。利用者からは
   * 「削除したのに処理が続いている」ように見え、結果はどこにも残らない。
   *
   * 「話者」の欄は同じ画面にあるのに、文字起こしの判定だけを見て
   * 削除ボタンを出していた（＝ここから始めた処理は素通りだった）。
   */
  const diarize = useStore(diarizeStore)
  const isBeingDiarized = isDiarizingStatus(diarize.status) && diarize.meetingId === id

  /** 重い処理の最中は、書き戻し先を消させない。 */
  const isBusyElsewhere = isBeingTranscribed || isBeingDiarized

  /**
   * この会議がいま録音中かどうか。
   *
   * 録音中の会議を削除すると、録音は続いているのに保存先が消えるという
   * 壊れた状態になるため、削除操作を止める必要がある。
   */
  const recording = useStore(recordingStore)
  const isBeingRecorded = recording.meetingId === id
  /**
   * WAV への変換（partsToWav）を始めてよいか。
   *
   * 変換は OfflineAudioContext で 1 パートを丸ごとデコードする。
   * 16kHz モノラル 20 分で Float32 が約 77MB、中断の手段は無い。
   * その間チャンクの書き込みが遅れると、**録音は取り返しがつかない**。
   *
   * 止めるのは録音中だけにしてある。文字起こし・話者識別の最中も
   * メモリは競合するが、そちらまで止めると「この端末で再生できない形式の
   * 会議を、数十分終わるまで一切聞けない」ことになる。確率的な害を避けるために
   * 確実に使えている唯一の再生手段を奪う取引はしない。
   */
  const heavyBlocked = isActiveRecorderState(recording.state)

  const audioRef = useRef<HTMLAudioElement>(null)
  /** 待機中の loadedmetadata リスナを外す関数（張り替え時に呼ぶ）。 */
  const pendingSeekRef = useRef<(() => void) | null>(null)
  /** 予約したシークが、まだ同じパートを対象にしているかの照合用。 */
  const partIndexRef = useRef(0)
  /** 選択中のパート。AudioPart.index であり配列の添字ではない。 */
  const [partIndex, setPartIndex] = useState(0)
  partIndexRef.current = partIndex
  const [audioParts, setAudioParts] = useState<AssembledPart[]>([])
  /** 登録済みだが音声が記録されなかったパート。 */
  const [emptyParts, setEmptyParts] = useState<number[]>([])
  const [audioUrl, setAudioUrl] = useState<string | null>(null)
  const [audioError, setAudioError] = useState<string | null>(null)
  /** 音声要素が報告した失敗。鳴っていても上がることがあるので再生は止めない。 */
  const [playbackFailure, setPlaybackFailure] = useState<PlaybackFailure | null>(null)
  /**
   * 再生できない形式を WAV に変換したもの。
   *
   * パート番号を一緒に持つ。持たないと、別のパートへ切り替えたときに
   * 前のパートの変換結果をそのまま鳴らしてしまう。
   */
  const [repaired, setRepaired] = useState<{ partIndex: number; url: string } | null>(null)
  const repairedRef = useRef<{ partIndex: number; url: string } | null>(null)
  repairedRef.current = repaired
  const [repairing, setRepairing] = useState(false)
  const [repairProgress, setRepairProgress] = useState<number | null>(null)
  /**
   * この画面がまだ生きているか。
   *
   * 変換（partsToWav）は中断できず、20 分のパートで 10〜60 秒かかる。
   * その間に画面を離れると、解決したときには state も ref も更新できず、
   * 作った Blob URL を解放する経路がどこにも残らない。
   * 16kHz/16bit モノラルなので 20 分で約 38MB が、タブを閉じるまで残り続ける。
   */
  const aliveRef = useRef(true)

  const [titleDraft, setTitleDraft] = useState('')
  const [editingTitle, setEditingTitle] = useState(false)
  const [notesDraft, setNotesDraft] = useState('')
  /*
   * 画面を離れるときの保存に使う参照。
   *
   * 会議 ID と下書きを 1 つのオブジェクトで持つ。別々の ref にすると、
   * 別の会議へ切り替わった直後（下書きの再初期化前）に書き出しが走ったとき、
   * 「新しい会議 ID に古いメモを書く」という取り違えが起きうる。
   */
  const draftRef = useRef<{ id: string | null; notes: string; saved: string }>({
    id: null,
    notes: '',
    saved: '',
  })

  const [exportOpen, setExportOpen] = useState(false)
  const [preparing, setPreparing] = useState<ExportChoice | null>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const [prepared, setPrepared] = useState<PreparedExport | null>(null)

  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  /** 削除確認中の打刻 ID。取り消せない操作なので確認を挟む。 */
  const [confirmDeleteMarker, setConfirmDeleteMarker] = useState<string | null>(null)

  /*
   * 下書きの初期化は「別の会議を開いたとき」の 1 回だけにする。
   *
   * 依存を meeting オブジェクト全体にすると、打刻の削除やタイトル変更で
   * レコードが読み直されるたびに notesDraft が上書きされ、
   * 入力途中のメモが消える。
   * かといって [id] だけにすると meeting の到着前に走ってしまうため、
   * 「この会議で初期化済みか」を ref で覚えておく。
   */
  const draftInitializedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!meeting || draftInitializedFor.current === meeting.id) return
    draftInitializedFor.current = meeting.id
    const notes = meeting.notes ?? ''
    setTitleDraft(meeting.title)
    setNotesDraft(notes)
    draftRef.current = { id: meeting.id, notes, saved: notes }
  }, [meeting])

  // 別の会議へ移動したらパートの選択を戻す。
  // 残したままだと、パートが少ない会議へ移ったときに範囲外を指して音声が出ない。
  useEffect(() => {
    setPartIndex(0)
  }, [id])

  /**
   * 音声を読み込む（IndexedDB の Blob は参照なのでこの処理自体は軽い）。
   *
   * 依存は「会議 ID」と「チャンク数」に限定する。meeting オブジェクト全体を
   * 依存にすると、メモの保存や打刻の削除でオブジェクトが作り直されるたびに
   * 音声を読み直し、再生中の音声が先頭に戻ってしまう。
   */
  const meetingId = meeting?.id
  const chunkCount = meeting?.audio.chunkCount
  /**
   * 音声を自動削除した時刻。
   *
   * 下の読み込みは依存を「会議 ID とチャンク数」に絞っているため、
   * meeting 全体をそこで参照できない。判定に必要な 1 つだけ ref で渡す。
   */
  const deletedAtRef = useRef<number | undefined>(undefined)
  deletedAtRef.current = meeting?.audio.audioDeletedAt

  useEffect(() => {
    if (!meetingId) return
    let cancelled = false

    assembleAudio(meetingId)
      .then((result) => {
        if (cancelled) return
        setAudioParts(result.parts)
        setEmptyParts(result.emptyParts)
        /*
         * 音声が無い理由を分けて伝える。
         *
         * 自動削除で消したのなら、そう言わないと不具合と区別できない
         * （自分で設定したことでも、数十日後には覚えていない）。
         */
        setAudioError(
          result.parts.length > 0
            ? null
            : deletedAtRef.current !== undefined
              ? '設定に従って音声を自動削除しました。文字起こしと打刻は残っています。'
              : '保存された音声がありません',
        )
        // 先頭のパートが空（登録直後に中断）の場合もあるため、
        // 実際に音声があるパートを選ぶ
        setPartIndex((current) =>
          result.parts.some((p) => p.index === current) ? current : (result.parts[0]?.index ?? 0),
        )
      })
      .catch((err) => {
        if (!cancelled) setAudioError(err instanceof Error ? err.message : String(err))
      })

    return () => {
      cancelled = true
    }
  }, [meetingId, chunkCount])

  /**
   * 選択中のパートの Blob URL を作る。差し替え時に必ず解放する。
   *
   * partIndex は AudioPart.index であり配列の添字ではない。
   * チャンクを持たないパートがあると両者はずれるので必ず index で検索する。
   */
  useEffect(() => {
    const part = audioParts.find((p) => p.index === partIndex)
    if (!part) {
      setAudioUrl(null)
      return
    }
    const url = URL.createObjectURL(part.blob)
    setAudioUrl(url)
    /*
     * 別の音声に差し替えるので、前の音声の失敗表示は取り下げる。
     * 残すと、鳴っているパートの下に「再生できませんでした」が出たままになる。
     */
    setPlaybackFailure(null)
    return () => URL.revokeObjectURL(url)
  }, [audioParts, partIndex])

  /*
   * 変換した音声の URL を解放する。
   *
   * Blob URL は明示的に解放しないと、その会議を開くたびに数十MBが
   * 積み上がったまま残る（画面を閉じても消えない）。
   */
  useEffect(() => {
    /*
     * **マウントのたびに true へ戻すこと。**
     * React 19 の StrictMode は effect を mount → cleanup → mount と
     * 二重に呼ぶ。初期値 true のままだと 1 回目の cleanup で false に落ちたきり
     * 戻らず、開発ビルドでは変換結果が常に捨てられる（本番だけ動く形になる）。
     */
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (repairedRef.current) URL.revokeObjectURL(repairedRef.current.url)
    }
  }, [])

  /** マーカーの時刻へ移動する。パートをまたぐ場合はパートも切り替える。 */
  const seekTo = useCallback(
    (atMs: number) => {
      if (!meeting) return
      // 音声が存在するパートだけを対象にする（空パートへ飛ぶと再生できない）
      const playable = meeting.audio.parts.filter((p) =>
        audioParts.some((a) => a.index === p.index),
      )
      const target =
        playable.find((p) => atMs >= p.startMs && atMs <= p.endMs) ??
        playable.filter((p) => p.startMs <= atMs).pop() ??
        playable[0]
      if (!target) return

      const localSeconds = Math.max(0, (atMs - target.startMs) / 1000)

      // 読み込み待ちの予約は、どの経路から来ても必ず先に解除する。
      // パート切替のときだけ解除していると、同じパート内での連続タップや
      // パートボタン操作のあとに古い予約が発火して別の位置へ飛ぶ。
      pendingSeekRef.current?.()

      if (target.index !== partIndex) {
        setPartIndex(target.index)

        /*
         * src の差し替え直後はシークできないので読み込みを待つ。
         *
         * once だけでは足りない。対象パートの読み込みが失敗すると
         * loadedmetadata が発火せずリスナが残り、次に別のパートへ切り替えた
         * ときに古い位置へ飛んでしまう。前回のリスナを必ず外してから張る。
         */
        const audio = audioRef.current
        if (audio) {
          const reservedFor = target.index
          const onReady = () => {
            pendingSeekRef.current = null
            // 予約したパートと、いま選ばれているパートが違うなら何もしない
            if (reservedFor !== partIndexRef.current) return
            audio.currentTime = localSeconds
            void audio.play().catch(() => undefined)
          }
          audio.addEventListener('loadedmetadata', onReady, { once: true })
          pendingSeekRef.current = () => {
            audio.removeEventListener('loadedmetadata', onReady)
            pendingSeekRef.current = null
          }
        }
        return
      }

      const audio = audioRef.current
      if (!audio) return
      audio.currentTime = localSeconds
      void audio.play().catch(() => undefined)
    },
    [meeting, partIndex, audioParts],
  )

  /** 選択中のパートの長さ (ms)。コンテナに長さが無い音声の表示に使う。 */
  const partDurationMs = useMemo(() => {
    const meta = meeting?.audio.parts.find((p) => p.index === partIndex)
    if (meta && meta.endMs > meta.startMs) return meta.endMs - meta.startMs
    // パートの記録が無い（古いレコード）場合は、会議全体から開始位置を引く
    const startMs = audioParts.find((p) => p.index === partIndex)?.startMs ?? 0
    return Math.max(0, (meeting?.durationMs ?? 0) - startMs)
  }, [meeting, audioParts, partIndex])

  /** このパートの MIME。パートごとに違うことがある（中断して録り直した場合）。 */
  const partMimeType =
    meeting?.audio.parts.find((p) => p.index === partIndex)?.mimeType ??
    meeting?.audio.mimeType ??
    ''

  /**
   * この端末がこの形式を再生できるか。
   *
   * できないと分かっているものを音声要素に渡すと、OS が描くコントロールに
   * 「エラー」と出るだけで、利用者は何をすればよいか分からない。
   * 渡す前に判定して、変換して再生する経路を案内する。
   */
  const containerPlayable = canPlayMime(partMimeType)

  /** いま鳴らしている音声。変換済みならそちらを使う。 */
  const playingUrl = repaired?.partIndex === partIndex ? repaired.url : audioUrl

  /**
   * 再生できる形式（WAV）へ変換する。
   *
   * 元の音声には手を付けない。あくまで再生のためだけの写しで、
   * 画面を離れれば破棄される。
   *
   * 変換は partsToWav に任せる。長い音声でもメモリに載る量を一定に保つ
   * 実装がそこにあり、この画面で同じことを書き直すと片方だけ直る事故になる。
   */
  const repair = async () => {
    const part = audioParts.find((p) => p.index === partIndex)
    if (!part || repairing) return
    // 描画とタップの間に録音が始まる競合を塞ぐ
    if (heavyBlocked) {
      showToast('録音中は変換できません。録音を止めてから実行してください。', 'warn')
      return
    }

    setRepairing(true)
    setRepairProgress(0)
    try {
      const result = await partsToWav([{ index: part.index, blob: part.blob, startMs: 0 }], partDurationMs, {
        onProgress: (done, total) => setRepairProgress(total > 0 ? done / total : 0),
      })
      const url = URL.createObjectURL(result.blob)
      if (!aliveRef.current) {
        // 画面を離れたあとに解決した。ここで解放しないと revoke する経路が残らない
        URL.revokeObjectURL(url)
        log.info('画面を離れたあとに変換が終わったため、結果を破棄しました', {
          part: part.index,
          bytes: result.blob.size,
        })
        return
      }
      setRepaired((prev) => {
        if (prev) URL.revokeObjectURL(prev.url)
        return { partIndex: part.index, url }
      })
      setPlaybackFailure(null)
      log.info('再生用に WAV へ変換しました', {
        part: part.index,
        bytes: result.blob.size,
        durationMs: result.durationMs,
        shortfallMs: result.shortfallMs,
      })
      if (result.shortfallMs > 0) {
        showToast('変換できましたが、記録より短くなりました（音声の一部が壊れています）', 'warn')
      } else {
        showToast('この端末で再生できる形式に変換しました', 'success')
      }
    } catch (err) {
      showError(err, '変換できませんでした')
    } finally {
      setRepairing(false)
      setRepairProgress(null)
    }
  }

  const saveTitle = async () => {
    if (!meeting) return
    const next = sanitizeTitle(titleDraft, meeting.title)
    setEditingTitle(false)
    if (!next || next === meeting.title) {
      setTitleDraft(meeting.title)
      return
    }
    try {
      await patchMeeting(meeting.id, (m) => {
        m.title = next
      })
      // 保存した値を下書きにも反映する。下書きは会議 ID が変わるまで
      // 再初期化されないため、正規化前の入力が残ったままになるのを防ぐ。
      setTitleDraft(next)
      invalidateMeetings()
      reload()
    } catch (err) {
      showError(err, '会議名を変更できませんでした')
    }
  }

  const saveNotes = async () => {
    if (!meeting) return
    if (notesDraft === (meeting.notes ?? '')) return
    try {
      await patchMeeting(meeting.id, (m) => {
        m.notes = notesDraft
      })
      draftRef.current.saved = notesDraft
      reload()
      showToast('メモを保存しました', 'success')
    } catch (err) {
      showError(err, 'メモを保存できませんでした')
    }
  }

  /*
   * メモの取りこぼしを防ぐ。
   *
   * onBlur だけでは足りない。フォーカスされた要素が DOM から取り除かれても
   * blur は発火しないため、端末の戻る操作で画面を離れると入力が消える。
   * ウィンドウがフォーカスを失っただけでも blur は起きない。
   * プレースホルダで「自動保存」と約束している以上、
   * 画面を離れるときとタブが隠れるときに必ず書く。
   */
  useEffect(() => {
    const flush = () => {
      const { id: targetId, notes, saved } = draftRef.current
      if (!targetId || notes === saved) return
      draftRef.current.saved = notes
      void patchMeeting(targetId, (m) => {
        m.notes = notes
      }).catch(() => undefined)
    }

    const onHidden = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', onHidden)

    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', onHidden)
      // アンマウント時（画面遷移・戻る操作）にも書く
      flush()
    }
  }, [])

  const handleDeleteMarker = async (markerId: string) => {
    if (!meeting) return
    try {
      await removeMarker(meeting.id, markerId)
      invalidateMeetings()
      reload()
    } catch (err) {
      showError(err, '打刻を削除できませんでした')
    }
  }

  // -------------------------------------------------------------------------
  // 書き出し
  // -------------------------------------------------------------------------

  /**
   * 書き出しの準備。
   *
   * navigator.share() はユーザー操作の直後にしか呼べないため、
   * 時間のかかる準備（WAV 変換）を先に済ませてから
   * 別のタップで共有する 2 段階にしている。
   */
  const prepare = async (choice: ExportChoice) => {
    if (!meeting) return
    // WAV への変換だけは録音中に走らせない（理由は heavyBlocked の宣言に書いた）
    if (choice.kind === 'audio' && choice.format === 'wav' && heavyBlocked) {
      showToast('録音中は WAV に変換できません', 'warn')
      return
    }
    setPreparing(choice)
    setPrepared(null)
    setProgress(null)

    try {
      if (choice.kind === 'minutes') {
        const file = prepareMinutesExport(meeting, choice.format)
        setPrepared({ choice, files: [file], warnings: [], totalBytes: file.blob.size })
      } else if (choice.kind === 'docx') {
        const file = prepareDocxExport(meeting)
        setPrepared({ choice, files: [file], warnings: [], totalBytes: file.blob.size })
      } else if (choice.kind === 'subtitle') {
        const file = prepareSubtitleExport(meeting, choice.format)
        setPrepared({
          choice,
          files: [file],
          warnings:
            (meeting.segments ?? []).length === 0
              ? ['文字起こしがまだ無いため、中身が空の字幕になります。']
              : [],
          totalBytes: file.blob.size,
        })
      } else {
        if (choice.format === 'wav') setProgress(0)
        const result = await prepareAudioExport(meeting, choice.format, (done, total) =>
          setProgress(total > 0 ? done / total : 0),
        )
        setPrepared({
          choice,
          files: result.files,
          warnings: result.warnings,
          totalBytes: result.totalBytes,
        })
      }
    } catch (err) {
      showError(err, '書き出しの準備に失敗しました')
    } finally {
      setPreparing(null)
      setProgress(null)
    }
  }

  const doShare = async () => {
    if (!prepared || !meeting) return
    const result = await shareFiles(prepared.files, {
      title: meeting.title,
      text: `${meeting.title}（${formatDateTime(meeting.startedAt)}）`,
    })
    if (result.outcome === 'shared') {
      setExportOpen(false)
      setPrepared(null)
    } else if (result.outcome === 'downloaded') {
      showToast('端末に保存しました', 'success')
      setExportOpen(false)
      setPrepared(null)
    } else if (result.outcome === 'failed') {
      showToast(result.error ?? '共有できませんでした', 'error')
    }
  }

  const doDownload = async () => {
    if (!prepared) return
    const count = prepared.files.length
    setExportOpen(false)
    setPrepared(null)
    await downloadFiles(prepared.files)
    showToast(count > 1 ? `${count} 個のファイルを保存しました` : '端末に保存しました', 'success')
  }

  const handleDelete = async () => {
    if (!meeting) return

    /*
     * 文字起こし・話者識別の最中は削除しない。
     *
     * 消しても実行は止まらず、書き戻し先だけが消える。利用者からは
     * 「削除したのに処理が続いている」ように見え、結果はどこにも残らない。
     * 録音中に削除させないのと同じ理由。
     */
    if (isBusyElsewhere) {
      showToast(
        `${isBeingTranscribed ? '文字起こし' : '話者識別'}の実行中は削除できません。先に中断してください。`,
        'warn',
      )
      setConfirmDelete(false)
      return
    }

    setDeleting(true)
    try {
      await deleteMeeting(meeting.id)
      invalidateMeetings()
      void refreshStorageInfo()
      showToast('会議を削除しました', 'success')
      navigate({ name: 'meetings' })
    } catch (err) {
      showError(err, '削除に失敗しました')
      setDeleting(false)
      setConfirmDelete(false)
    }
  }

  const sortedMarkers = useMemo(
    () => (meeting ? [...meeting.markers].sort((a, b) => a.atMs - b.atMs) : []),
    [meeting],
  )

  // -------------------------------------------------------------------------

  if (loading) {
    return (
      <Card>
        <div className="row">
          <span className="spinner" />
          <span className="text-sm text-muted">読み込んでいます…</span>
        </div>
      </Card>
    )
  }

  if (!meeting) {
    return (
      <Card>
        <EmptyState
          icon="alert"
          title="会議が見つかりません"
          description="削除されたか、別の端末のデータかもしれません。"
          action={<Button onClick={() => navigate({ name: 'meetings' })}>一覧へ戻る</Button>}
        />
      </Card>
    )
  }

  const wavBytes = estimateWavExportBytes(meeting)

  return (
    <div className="stack stack--loose">
      {/* タイトル */}
      <div>
        {editingTitle ? (
          <input
            className="input"
            autoFocus
            value={titleDraft}
            maxLength={120}
            enterKeyHint="done"
            onChange={(ev) => setTitleDraft(ev.target.value)}
            onBlur={() => void saveTitle()}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter') void saveTitle()
              if (ev.key === 'Escape') {
                setTitleDraft(meeting.title)
                setEditingTitle(false)
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="row"
            // 会議名が 1 行だと高さが 28px しかなく、指では押しにくい
            style={{ width: '100%', textAlign: 'left', gap: 8, minHeight: 44 }}
            onClick={() => setEditingTitle(true)}
            aria-label={`会議名「${meeting.title}」を変更`}
          >
            {/* h1 はヘッダーの画面名が担うため、ここは h2 にする */}
            <h2 style={{ flex: 1, fontSize: 21, fontWeight: 700, lineHeight: 1.35 }}>
              {meeting.title}
            </h2>
            <Icon name="edit" style={{ width: 17, height: 17, color: 'var(--fg-subtle)', flex: 'none' }} />
          </button>
        )}
        <p className="text-sm text-subtle" style={{ marginTop: 4 }}>
          {formatDateTime(meeting.startedAt)}
          {meeting.endedAt ? ` 〜 ${formatTime(meeting.endedAt)}` : ''}
        </p>
      </div>

      <div className="row row--wrap" style={{ gap: 6 }}>
        <Badge variant="accent">{formatDurationOrUnknown(meeting.durationMs)}</Badge>
        <Badge>{formatBytes(meeting.audio.totalBytes)}</Badge>
        <Badge>{meeting.audio.container.toUpperCase()}</Badge>
        {meeting.audio.partCount > 1 ? (
          <Badge variant="warn">{meeting.audio.partCount} パート</Badge>
        ) : null}
        {meeting.status === 'interrupted' ? <Badge variant="warn">中断あり</Badge> : null}
        {meeting.status === 'imported' ? <Badge>取り込み</Badge> : null}
        {meeting.audio.audioDeletedAt ? <Badge variant="warn">音声は削除済み</Badge> : null}
      </div>

      {/* 再生 */}
      <div className="stack stack--tight">
        <SectionTitle>再生</SectionTitle>
        {audioError ? (
          <Card variant="danger">
            <p className="text-sm">{audioError}</p>
          </Card>
        ) : (
          <Card>
            {audioParts.length > 1 ? (
              <div className="row row--wrap" style={{ gap: 6, marginBottom: 10 }}>
                {audioParts.map((p) => (
                  <Button
                    key={p.index}
                    size="sm"
                    variant={p.index === partIndex ? 'primary' : 'default'}
                    onClick={() => setPartIndex(p.index)}
                  >
                    パート {p.index + 1}
                  </Button>
                ))}
              </div>
            ) : null}

            {playingUrl ? (
              <AudioPlayer
                audioRef={audioRef}
                src={playingUrl}
                knownDurationMs={partDurationMs}
                onFailure={setPlaybackFailure}
              />
            ) : (
              <div className="row">
                <span className="spinner" />
                <span className="text-sm text-muted">音声を準備しています…</span>
              </div>
            )}

            {repaired?.partIndex === partIndex ? (
              <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
                {'この端末で再生できる形式（WAV）に変換したものを鳴らしています。' +
                  '保存されている音声はそのままです。'}
              </p>
            ) : !containerPlayable ? (
              /*
               * 端末が対応していないと分かっている形式。
               * 「押せば直る」ところまで案内する（原因の説明だけでは終わらせない）。
               */
              <div className="stack stack--tight" style={{ marginTop: 10 }}>
                <p className="text-sm" style={{ color: 'var(--warn)' }}>
                  この端末はこの形式（{meeting.audio.container.toUpperCase()}
                  {'）の再生に対応していません。変換すると聞けるようになります。'}
                </p>
                <Button
                  icon="refresh"
                  busy={repairing}
                  disabled={heavyBlocked}
                  onClick={() => void repair()}
                >
                  変換して再生できるようにする
                </Button>
                {heavyBlocked ? (
                  <p className="text-xs text-subtle">
                    録音中は変換できません。録音を止めてから実行してください。
                  </p>
                ) : null}
              </div>
            ) : playbackFailure ? (
              /*
               * 形式は対応しているのに失敗が上がった場合。
               *
               * ここで「再生できません」と断言しない。iOS では鳴っていても
               * 先読みの打ち切りで error が上がる（実機で確認）。
               * 音が出ているかは利用者にしか分からないので、そう尋ねる。
               */
              <div className="stack stack--tight" style={{ marginTop: 10 }}>
                <p className="text-sm text-muted">
                  音声の読み込みで問題が報告されました（コード {playbackFailure.code}）。
                  音が出ていればそのままお使いいただけます。出ない場合は変換をお試しください。
                </p>
                <Button
                  icon="refresh"
                  busy={repairing}
                  disabled={heavyBlocked}
                  onClick={() => void repair()}
                >
                  変換して再生できるようにする
                </Button>
                {heavyBlocked ? (
                  <p className="text-xs text-subtle">
                    録音中は変換できません。録音を止めてから実行してください。
                  </p>
                ) : null}
              </div>
            ) : null}

            {repairProgress !== null ? (
              <div className="stack stack--tight" style={{ marginTop: 8 }}>
                <Progress value={repairProgress} />
                <p className="text-xs text-subtle">変換しています… 画面を閉じないでください</p>
              </div>
            ) : null}

            {audioParts.length > 1 ? (
              <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
                {/*
                  分かれた理由を取り違えない。長時間の録音は正常に分割される。
                  それを「中断があった」と書くと、壊れた録音だと思わせてしまう。
                */}
                {meeting.audio.parts.some((p) => p.reason === 'restart-after-interruption')
                  ? '録音中に中断があったため音声が分かれています。'
                  : '長時間の録音のため、音声は一定の長さで分けて保存されています。'}
                1 本のファイルにするには書き出しで WAV を選んでください。
              </p>
            ) : null}

            {emptyParts.length > 0 ? (
              <p className="text-sm" style={{ marginTop: 8, color: 'var(--warn)' }}>
                中断の直後に再び中断したため、音声が記録されなかった区間があります（パート{' '}
                {emptyParts.map((i) => i + 1).join('、')}）。
              </p>
            ) : null}
          </Card>
        )}
      </div>

      {/* 打刻 */}
      <div className="stack stack--tight">
        <SectionTitle aside={<span className="text-xs text-subtle">{sortedMarkers.length} 件</span>}>
          打刻
        </SectionTitle>
        {sortedMarkers.length === 0 ? (
          <Card>
            <p className="text-sm text-subtle">
              {'打刻はありません。録音中に「決定事項」「ToDo」などを押すと、' +
                'その時刻が記録されて後から聞き直せます。'}
            </p>
          </Card>
        ) : (
          <div className="marker-list">
            {sortedMarkers.map((marker) => (
              <div key={marker.id} className="marker-list__item">
                <button
                  type="button"
                  className="marker-list__time"
                  onClick={() => seekTo(marker.atMs)}
                  aria-label={`${formatDuration(marker.atMs)} から再生`}
                  style={{ textDecoration: 'underline' }}
                >
                  {formatDuration(marker.atMs)}
                </button>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="text-sm" style={{ fontWeight: 600 }}>
                    {MARKER_ICONS[marker.kind]} {MARKER_LABELS[marker.kind]}
                  </div>
                  {marker.note ? <div className="text-sm text-muted">{marker.note}</div> : null}
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ width: 44, height: 44 }}
                  aria-label={`${formatDuration(marker.atMs)} の打刻を削除`}
                  // 取り消しが無い操作なので確認を挟む。
                  // 44px はタップ領域の下限（小さいと再生位置の指定と押し間違える）
                  onClick={() => setConfirmDeleteMarker(marker.id)}
                >
                  <Icon name="trash" style={{ width: 15, height: 15 }} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 文字起こし */}
      <div className="stack stack--tight">
        <SectionTitle>文字起こし</SectionTitle>
        <TranscriptSection meeting={meeting} onSeek={seekTo} onChanged={reload} />
      </div>

      {/* 話者 */}
      <SpeakerSection meeting={meeting} onChanged={reload} />

      {/* まとめ */}
      <SummarySection meeting={meeting} onSeek={seekTo} onChanged={reload} />

      {/* メモ */}
      <div className="stack stack--tight">
        <SectionTitle>メモ</SectionTitle>
        <textarea
          className="textarea"
          value={notesDraft}
          maxLength={20000}
          placeholder="議事メモを自由に書けます（自動保存）"
          onChange={(ev) => {
            setNotesDraft(ev.target.value)
            // 画面を離れるときの保存に使う参照も同時に更新する
            draftRef.current.notes = ev.target.value
          }}
          onBlur={() => void saveNotes()}
        />
      </div>

      {/* 操作 */}
      <div className="stack stack--tight">
        {isBeingRecorded ? (
          <Card variant="accent">
            <div className="row" style={{ alignItems: 'flex-start' }}>
              <span className="rec__dot" style={{ marginTop: 6 }} />
              <div>
                <p className="text-sm">
                  この会議はいま録音中です。録音を終了すると全体を書き出せます。
                </p>
                {/* 表示中の値はこの画面を開いた時点のもの。録音中は更新されない */}
                <p className="text-xs text-subtle" style={{ marginTop: 4 }}>
                  {'上に出ている長さ・サイズ・打刻は、この画面を開いた時点の内容です。' +
                    '最新の保存状況は録音画面の「保存済み」でご確認ください。'}
                </p>
                <Button size="sm" icon="refresh" style={{ marginTop: 8 }} onClick={reload}>
                  最新の状態に更新
                </Button>
              </div>
            </div>
          </Card>
        ) : null}

        <Button variant="primary" icon="share" block onClick={() => setExportOpen(true)}>
          書き出し・転送
        </Button>
        <Button
          variant="danger"
          icon="trash"
          block
          disabled={isBeingRecorded || isBusyElsewhere}
          onClick={() => setConfirmDelete(true)}
        >
          この会議を削除
        </Button>
        {isBeingRecorded ? (
          <p className="text-xs text-subtle">録音中の会議は削除できません。</p>
        ) : isBusyElsewhere ? (
          <p className="text-xs text-subtle">
            {isBeingTranscribed ? '文字起こし' : '話者識別'}
            の実行中は削除できません。先に中断してください。
          </p>
        ) : null}
      </div>

      {/* 書き出しシート */}
      <Sheet
        open={exportOpen}
        title="書き出し・転送"
        onClose={() => {
          setExportOpen(false)
          setPrepared(null)
        }}
      >
        {prepared ? (
          <div className="stack">
            <Card variant="accent">
              <div className="card__title">準備ができました</div>
              <div className="text-sm text-muted">
                {prepared.files.map((f) => (
                  <div key={f.fileName} className="truncate mono text-xs">
                    {f.fileName}
                  </div>
                ))}
                <div style={{ marginTop: 4 }}>{formatBytes(prepared.totalBytes)}</div>
              </div>
            </Card>

            {prepared.warnings.map((warning) => (
              <Card key={warning} variant="warn">
                <p className="text-sm">{warning}</p>
              </Card>
            ))}

            {canShareFiles() ? (
              <Button variant="primary" icon="share" block onClick={() => void doShare()}>
                他のアプリへ送る
              </Button>
            ) : null}
            <Button icon="download" block onClick={() => void doDownload()}>
              端末に保存
            </Button>
            <Button variant="ghost" block onClick={() => setPrepared(null)}>
              別の形式を選ぶ
            </Button>
          </div>
        ) : (
          <div className="stack stack--tight">
            <p className="text-sm text-subtle" style={{ marginBottom: 4 }}>
              形式を選ぶと準備を始めます。準備ができたら送信先を選べます。
            </p>

            {/*
              音声が無い会議では、音声の書き出しを押せないようにする。
              押せるままにすると「準備に失敗しました」と出るだけで、
              なぜ失敗したのか分からない。
            */}
            {audioParts.length === 0 ? (
              <Card variant="warn">
                <p className="text-sm">
                  {meeting.audio.audioDeletedAt
                    ? '音声は自動削除されています。書き出せるのは議事録・字幕のみです。'
                    : '音声がないため、音声の書き出しはできません。'}
                </p>
              </Card>
            ) : (
              <>
                <ExportOption
                  label="音声（そのまま）"
                  detail={`${meeting.audio.container.toUpperCase()} ・ ${formatBytes(meeting.audio.totalBytes)} ・ 変換なしで速い`}
                  busy={preparing?.kind === 'audio' && preparing.format === 'original'}
                  disabled={preparing !== null}
                  onClick={() => void prepare({ kind: 'audio', format: 'original' })}
                />

                <ExportOption
                  label="音声（WAV に変換）"
                  detail={`${wavBytes === null ? 'サイズは変換後に確定' : `約 ${formatBytes(wavBytes)}`} ・ 16kHz モノラル ・ ${
                    shouldPreferWav(meeting)
                      ? 'パートを 1 本にまとめられます'
                      : '再生できない場合の代替'
                  }`}
                  busy={preparing?.kind === 'audio' && preparing.format === 'wav'}
                  disabled={preparing !== null || heavyBlocked}
                  onClick={() => void prepare({ kind: 'audio', format: 'wav' })}
                  warning={
                    heavyBlocked
                      ? '録音中は変換できません。「音声（そのまま）」なら書き出せます。'
                      : meeting.durationMs > 45 * 60_000
                        ? '長い録音のため変換に時間がかかり、端末のメモリを多く使います。'
                        : undefined
                  }
                />
              </>
            )}

            <ExportOption
              label="議事録（Markdown）"
              detail="打刻とメモを整形。Slack や Notion に貼りやすい"
              busy={preparing?.kind === 'minutes' && preparing.format === 'markdown'}
              disabled={preparing !== null}
              onClick={() => void prepare({ kind: 'minutes', format: 'markdown' })}
            />

            <ExportOption
              label="議事録（テキスト）"
              detail="メール本文に貼りやすい素のテキスト"
              busy={preparing?.kind === 'minutes' && preparing.format === 'text'}
              disabled={preparing !== null}
              onClick={() => void prepare({ kind: 'minutes', format: 'text' })}
            />


            <ExportOption
              label="議事録（Word / .docx）"
              detail="Word・Pages・Google ドキュメントで開ける"
              busy={preparing?.kind === 'docx'}
              disabled={preparing !== null}
              onClick={() => void prepare({ kind: 'docx' })}
            />

            <ExportOption
              label="議事録（PDF・印刷）"
              detail="印刷画面から「PDF として保存」を選べます"
              busy={false}
              disabled={preparing !== null}
              onClick={() => {
                // 印刷はファイルを作らないので、この場で開いてシートを閉じる
                setExportOpen(false)
                if (meeting) printMinutes(meeting)
              }}
            />

            <ExportOption
              label="字幕（SRT）"
              detail="動画編集ソフトや多くの再生ソフトで読める"
              busy={preparing?.kind === 'subtitle' && preparing.format === 'srt'}
              disabled={preparing !== null}
              onClick={() => void prepare({ kind: 'subtitle', format: 'srt' })}
            />

            <ExportOption
              label="字幕（WebVTT）"
              detail="Web での再生に使う字幕形式"
              busy={preparing?.kind === 'subtitle' && preparing.format === 'vtt'}
              disabled={preparing !== null}
              onClick={() => void prepare({ kind: 'subtitle', format: 'vtt' })}
            />

            <ExportOption
              label="データ（JSON）"
              detail="すべての情報を保持。バックアップ・再取り込み用"
              busy={preparing?.kind === 'minutes' && preparing.format === 'json'}
              disabled={preparing !== null}
              onClick={() => void prepare({ kind: 'minutes', format: 'json' })}
            />

            {progress !== null ? (
              <div className="stack stack--tight" style={{ marginTop: 8 }}>
                <Progress value={progress} />
                <p className="text-xs text-subtle">変換しています… 画面を閉じないでください</p>
              </div>
            ) : null}
          </div>
        )}
      </Sheet>

      <ConfirmSheet
        open={confirmDeleteMarker !== null}
        title="この打刻を削除しますか？"
        message={(() => {
          const marker = sortedMarkers.find((m) => m.id === confirmDeleteMarker)
          if (!marker) return '削除すると元に戻せません。'
          return `${formatDuration(marker.atMs)} の「${MARKER_LABELS[marker.kind]}」${
            marker.note ? `（${marker.note}）` : ''
          }を削除します。元に戻せません。`
        })()}
        confirmLabel="削除する"
        danger
        onConfirm={() => {
          const id = confirmDeleteMarker
          setConfirmDeleteMarker(null)
          if (id) void handleDeleteMarker(id)
        }}
        onCancel={() => setConfirmDeleteMarker(null)}
      />

      <ConfirmSheet
        open={confirmDelete}
        title="この会議を削除しますか？"
        message={`「${meeting.title}」の音声（${formatBytes(meeting.audio.totalBytes)}）と打刻がすべて削除されます。この操作は取り消せません。`}
        confirmLabel="削除する"
        danger
        busy={deleting}
        onConfirm={() => void handleDelete()}
        onCancel={() => setConfirmDelete(false)}
      />
    </div>
  )
}

function ExportOption({
  label,
  detail,
  warning,
  busy,
  disabled,
  onClick,
}: {
  label: string
  detail: string
  warning?: string
  busy?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="list__item"
      onClick={onClick}
      disabled={disabled}
      style={disabled && !busy ? { opacity: 0.5 } : undefined}
    >
      <div className="list__body">
        <div style={{ fontWeight: 600 }}>{label}</div>
        <div className="text-xs text-subtle">{detail}</div>
        {warning ? (
          <div className="text-xs" style={{ color: 'var(--warn)', marginTop: 3 }}>
            {warning}
          </div>
        ) : null}
      </div>
      <span className="list__chevron">
        {busy ? <span className="spinner" /> : <Icon name="chevronRight" />}
      </span>
    </button>
  )
}
