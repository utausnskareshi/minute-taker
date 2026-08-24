/**
 * 会議詳細画面の「文字起こし」の部分。
 *
 * 詳細画面が既に大きいので分けている。この画面が背負うのは
 * 「いま何が起きているか」と「次に何を押せばよいか」を迷わせないこと。
 * 推論は数分〜数十分かかるので、進捗と残り時間の目安が要る。
 */

import { useEffect, useState } from 'react'
import { formatDurationJa, formatTimecode } from '../../core/format'
import type { Meeting } from '../../core/types'
import { orderSegments } from '../../core/segments'
import {
  cancelTranscription,
  dismissTranscribeResult,
  isTranscribing,
  resolveSetup,
  startTranscription,
  transcribeStore,
  type TranscribeSetup,
} from '../../transcribe/TranscribeController'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { applyGlossary, loadGlossary } from '../../storage/glossary'
import { reapplyGlossary, updateSegmentText } from '../../storage/meetings'
import { Badge, Button, Card, IconButton, Progress } from './common'
import { ConfirmSheet, Sheet } from './Sheet'
import { navigate } from '../hooks/useRoute'
import {
  assignSpeaker,
  diarizeStore,
  isDiarizingStatus,
  mergeSpeakers,
} from '../../diarize/DiarizeController'

export function TranscriptSection({
  meeting,
  onSeek,
  onChanged,
}: {
  meeting: Meeting
  onSeek: (atMs: number) => void
  /** 結果が会議レコードへ書き込まれたときに呼ぶ（画面の読み直し用）。 */
  onChanged: () => void
}) {
  const snap = useStore(transcribeStore)
  const recording = useStore(recordingStore)
  const diarize = useStore(diarizeStore)
  const [setup, setSetup] = useState<TranscribeSetup | null>(null)
  const [ready, setReady] = useState<boolean | null>(null)
  /** 手直し中の発言。null なら閲覧のみ。 */
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [confirmRerun, setConfirmRerun] = useState(false)
  /** 話者を付け替える対象の発言 ID。null なら閉じている。 */
  const [assigningId, setAssigningId] = useState<string | null>(null)

  const isRecording = isActiveRecorderState(recording.state)
  /** この会議についての実行中か。他の会議の実行は混ぜて表示しない。 */
  const activeHere = isTranscribing() && snap.meetingId === meeting.id
  /**
   * 別の会議の文字起こしが動いているか。
   *
   * 文字起こしは同時に 1 件しか走らせない。ここを見ずにボタンを押せる
   * ままにすると、押しても何も起きない（司令塔側が無視する）。
   */
  const busyElsewhere = isTranscribing() && snap.meetingId !== meeting.id
  /**
   * 話者識別が動いているか（会議を問わず）。
   *
   * 文字起こしと話者識別は同時に走らせない（司令塔側で止めている。
   * 数百MBのモデルが 2 つ載るうえ、文字起こしの書き戻しが segments を
   * 丸ごと置き換えて話者の割り当てを消すため）。ここを見ないと、
   * 押せるのに始まらずエラーだけが出るボタンになる。
   */
  const diarizing = isDiarizingStatus(diarize.status)
  const canStart = !isRecording && !busyElsewhere && !diarizing && ready !== null

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        // 準備できているかの判定は resolveSetup に含まれている。
        // ここで調べ直すと、実行側と食い違ったときに原因が追えなくなる。
        const resolved = await resolveSetup()
        if (!alive) return
        setSetup(resolved)
        setReady(resolved.ready)
      } catch {
        if (alive) setReady(false)
      }
    })()
    return () => {
      alive = false
    }
    // 準備状況は「実行が終わった時点」で変わりうる（モデル画面から戻った場合も含む）
  }, [snap.finishedAt])

  // 書き込みが起きたら親に読み直させる
  useEffect(() => {
    if (snap.finishedAt && snap.meetingId === meeting.id) onChanged()
  }, [snap.finishedAt, snap.meetingId, meeting.id, onChanged])

  /*
   * 画面を離れるときに結果表示を片付ける。
   *
   * 残すと、別の会議を開いたときや後から戻ったときに、前回の失敗の案内が
   * 出たままになる。実行中は消さない（続いているものを隠してはいけない）。
   */
  useEffect(() => () => dismissTranscribeResult(), [])

  /*
   * 文字起こしが始まったら手直しを閉じる。
   *
   * 開いたままにすると、実行の書き戻しで発言が総入れ替えされたあとに
   * 保存を押すことになる。対象の ID は既に無いので、書き込みは
   * どこにも当たらない。編集ボタンを無効にするだけでは、
   * 開いている最中に始まった場合を防げない。
   */
  useEffect(() => {
    if (!activeHere) return
    cancelEdit()
    /*
     * 開いたままの話者シートも閉じる。
     * disabled はシートを開く前にしか効かないので、これが無いと
     * 「開いている最中に実行が始まり、選んだ話者が次の書き戻しで消える」が残る。
     */
    setAssigningId(null)
  }, [activeHere])

  const segments = orderSegments(meeting.segments)
  const status = meeting.transcript.status
  /*
   * 保存済みの途中結果へ戻れるか。
   *
   * **'running' も含める。** 文字起こしの途中でタブが閉じる・破棄されると、
   * status は 'running' のまま残る。これを書き戻す側はどこにも無い
   * （reconcileInterrupted は録音のレコードしか見ない）。
   * その結果、processedUntilMs も途中結果も保存されているのに、
   * 再開の入口だけが status のゲートで塞がれていた。1 時間の録音は
   * 端末によって数十分かかるので、タブの破棄はいちばん起きやすい中断。
   *
   * このカードは !activeHere のときしか描かない。つまりここに来た時点で
   * 「この会議の実行はこのタブに無い」ことは確実なので、
   * 走っているものを誤って再開扱いにする心配は無い。
   *
   * 実行側にハートビートが無いため、起動時に一括で 'partial' へ落とす方法は
   * 採らない（別タブで実行中のものを死んだと誤判定する）。
   */
  const resumable = status === 'partial' || status === 'running'
  /*
   * 手を入れた発言があるか。**話者だけ直したものも数える。**
   * 文字起こしをやり直すと発言は総入れ替えになり、本文の手直しも
   * 話者の付け替えも同じように消える。片方だけ数えると、
   * 話者を直しただけの人に警告が出ないまま消えることになる。
   */
  const hasEdits = segments.some((segment) => segment.edited || segment.speakerEdited)

  /*
   * 最後まで処理したのに 1 件も取れなかった状態。
   *
   * 「完了」と出しながら中身が空だと、利用者には成功と失敗の区別がつかない。
   * 実測（無音として省いた長さ）と突き合わせて、原因の見当を画面で伝える。
   * partial（中断）は対象にしない。まだ途中なので 0 件は当たり前。
   */
  const emptyResult = status === 'done' && segments.length === 0
  /*
   * 無音として省いた長さ。
   *
   * **記録が無い（undefined）ことと、0 だったことを混同しない。** この項目を
   * 残すようにしたのは途中からなので、それ以前に文字起こしした会議には入って
   * いない。?? 0 で埋めると「無音として省いた区間はありません」と根拠なく
   * 言い切ることになり、利用者を誤った方向へ調べさせる。
   */
  const silentMs = meeting.transcript.silentMs
  const silentKnown = typeof silentMs === 'number' && Number.isFinite(silentMs)
  /** 録音のほぼ全体を無音と判定した。閾値は 9 割。 */
  const skippedAll =
    silentKnown && silentMs > 0 && meeting.durationMs > 0 && silentMs >= meeting.durationMs * 0.9
  const partiallySkipped = silentKnown && silentMs > 0 && !skippedAll
  const noSilenceSkipped = silentKnown && silentMs === 0
  /** 音声が自動削除されている（やり直しはできない）。 */
  const audioGone = meeting.audio.audioDeletedAt !== undefined

  /** 話者キー → 参加者。発言ごとに配列を探し直さないための引き当て表。 */
  const speakerOf = new Map(
    meeting.participants.filter((p) => p.speakerKey).map((p) => [p.speakerKey!, p]),
  )
  /** 話者が 1 人も付いていないなら、話者の欄そのものを出さない。 */
  const hasSpeakers = segments.some((segment) => segment.speakerKey)

  /** 話者を付け替える。 */
  const handleAssign = async (segmentId: string, speakerKey: string | undefined) => {
    setAssigningId(null)
    try {
      await assignSpeaker(meeting.id, segmentId, speakerKey)
      onChanged()
    } catch (err) {
      showError(err, '話者を変更できませんでした')
    }
  }

  /**
   * この発言と同じ話者の発言を、まとめて別の話者へ移す。
   *
   * 聞き分けが 1 人ぶん丸ごと外れることがある（似た声の 2 人が入れ替わる等）。
   * そのとき 1 件ずつ直させるのは現実的ではない。
   */
  const handleMerge = async (segmentId: string, toKey: string) => {
    const from = segments.find((s) => s.id === segmentId)?.speakerKey
    setAssigningId(null)
    // 出し分けで塞いだが、経路が増えても黙って戻らないようにする
    if (!from) {
      showToast('この発言にはまだ話者が付いていないため、まとめて移せません', 'warn')
      return
    }
    if (from === toKey) return
    try {
      const moved = await mergeSpeakers(meeting.id, from, toKey)
      onChanged()
      showToast(`${moved} 件の発言を移しました`, 'success')
    } catch (err) {
      showError(err, 'まとめて変更できませんでした')
    }
  }

  /** 用語集を既存の結果へ当て直す。手で直した発言には当てない。 */
  const handleReapplyGlossary = async () => {
    setSaving(true)
    try {
      const entries = await loadGlossary()
      if (entries.filter((e) => e.enabled).length === 0) {
        showToast('用語集に有効な登録がありません', 'warn')
        return
      }
      const changed = await reapplyGlossary(meeting.id, (text) => applyGlossary(text, entries))
      onChanged()
      showToast(
        changed > 0 ? `${changed} 件の発言を置き換えました` : '置き換える箇所はありませんでした',
        changed > 0 ? 'success' : 'info',
      )
    } catch (err) {
      showError(err, '用語集を適用できませんでした')
    } finally {
      setSaving(false)
    }
  }

  const beginEdit = (id: string, text: string) => {
    setEditingId(id)
    setDraft(text)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setDraft('')
  }

  const saveEdit = async (id: string) => {
    /*
     * 改行は空白に潰す。
     *
     * 発言は議事録に **1 行として**埋め込まれる（`- \`00:00:01\` 本文` /
     * `  00:00:01  田中: 本文`）。途中に改行が残ると、2 行目以降は行頭の
     * 時刻と話者が付かない裸の行になり、空行が入ればリストが分断され、
     * 行頭が `#` なら会議名と同じ見出しに化ける。
     *
     * 画面表示は元から改行を空白に潰しているので（.text-sm に
     * white-space: pre-wrap が無い）、**入れた本人も気付けない**。
     */
    const text = draft.replace(/[\r\n]+/g, ' ').replace(/[ \t]+/g, ' ').trim()
    if (!text) {
      showToast('本文が空です', 'warn')
      return
    }
    setSaving(true)
    try {
      const applied = await updateSegmentText(meeting.id, id, text)
      cancelEdit()
      onChanged()
      if (!applied) {
        showToast('この発言は既に置き換わっているため保存できませんでした', 'warn')
      }
    } catch (err) {
      showError(err, '保存できませんでした')
    } finally {
      setSaving(false)
    }
  }

  /** 残り時間の目安。実測の速さが出てからでないと出さない（外れた数字は害になる）。 */
  const remainingLabel = (() => {
    if (!activeHere || !snap.speed || snap.speed <= 0) return null
    const remainingAudioMs = Math.max(0, snap.totalMs - snap.processedMs)
    if (remainingAudioMs <= 0) return null
    return formatDurationJa(remainingAudioMs / snap.speed)
  })()

  return (
    <div className="stack stack--tight">
      {/* 実行中 */}
      {activeHere ? (
        <Card variant="accent">
          <div className="row row--between">
            <div className="card__title">
              {snap.loading ? 'モデルを読み込んでいます' : '文字起こし中'}
            </div>
            <span className="text-xs mono">
              {snap.totalMs > 0 ? `${Math.round((snap.processedMs / snap.totalMs) * 100)}%` : ''}
            </span>
          </div>

          <Progress
            value={
              snap.loading && snap.processedMs === 0
                ? snap.loading.ratio
                : snap.totalMs > 0
                  ? snap.processedMs / snap.totalMs
                  : 0
            }
          />

          <p className="text-xs text-muted" style={{ marginTop: 6 }}>
            {snap.loading && snap.processedMs === 0
              ? '初回は数十秒かかることがあります。'
              : `${formatTimecode(snap.processedMs)} / ${formatTimecode(snap.totalMs)}`}
            {snap.segmentCount > 0 ? ` ／ ${snap.segmentCount} 件` : ''}
            {remainingLabel ? ` ／ 残り約 ${remainingLabel}` : ''}
          </p>
          <p className="text-xs text-subtle" style={{ marginTop: 4 }}>
            {'画面を離れても続きます。端末が熱くなる場合は中断してください。' +
              '中断しても、そこまでの結果は残ります。'}
          </p>

          <Button
            size="sm"
            variant="ghost"
            block
            style={{ marginTop: 8 }}
            onClick={() => cancelTranscription()}
          >
            中断する
          </Button>
        </Card>
      ) : null}

      {/* 失敗 */}
      {!activeHere && snap.status === 'error' && snap.meetingId === meeting.id && snap.error ? (
        <Card variant="danger">
          <div className="card__title">文字起こしに失敗しました</div>
          <p className="text-sm">{snap.error}</p>
        </Card>
      ) : null}

      {/* 利用者が押した以外の理由で止まった場合は、その理由を出す */}
      {/*
        中断だけでなく完了時も出す。読めなかったパートがあったことは
        「完了」の裏に隠れるので、note があれば必ず見せる。
      */}
      {!activeHere &&
      (snap.status === 'cancelled' || snap.status === 'done') &&
      snap.meetingId === meeting.id &&
      snap.note ? (
        <Card variant="warn">
          <div className="card__title">
            {snap.status === 'cancelled'
              ? '文字起こしを中断しました'
              : '音声の一部を読み込めませんでした'}
          </div>
          <p className="text-sm">{snap.note}</p>
        </Card>
      ) : null}

      {/*
        最後まで処理したのに 1 件も取れなかった場合。

        「完了」とだけ出して中身が空だと、成功したのか失敗したのか
        利用者には区別がつかない（実機で実際に迷う形になった）。
        原因の見当と、次に何を試せばよいかをその場で出す。
      */}
      {/*
        音声が自動削除されている会議には出さない。この案内は「再生して声が
        聞こえるか確かめて、もう一度実行してください」と言うが、同じ画面の下は
        「音声が自動削除されているため、文字起こしはやり直せません」と言っている。
        どちらの手順も実行できず、画面が自分自身と矛盾する。
      */}
      {!activeHere && emptyResult && audioGone ? (
        <Card variant="warn">
          <div className="card__title">文字は 1 件も取れませんでした</div>
          <p className="text-sm">
            {'音声は自動削除されているため、原因を確かめることも、' +
              'やり直すこともできません。'}
          </p>
        </Card>
      ) : !activeHere && emptyResult ? (
        <Card variant="warn">
          <div className="card__title">文字は 1 件も取れませんでした</div>
          <p className="text-sm">
            音声は最後まで処理しましたが、認識できた発言がありませんでした。
          </p>
          {skippedAll ? (
            <p className="text-sm" style={{ marginTop: 8 }}>
              録音の<strong>ほぼ全体（{formatDurationJa(silentMs ?? 0)}）</strong>
              {'を無音と判定しています。声が小さい、マイクが手や書類で覆われていた、' +
                'といった場合にこうなります。まず再生して声が聞こえるか確かめてください。' +
                '聞こえるのにこうなるときは、下の設定を切ってやり直すと全区間を認識します。'}
            </p>
          ) : partiallySkipped ? (
            <p className="text-sm" style={{ marginTop: 8 }}>
              {/* 「3秒」は和文の単位まで含むので、後ろに空きを入れない（前だけ空ける） */}
              うち {formatDurationJa(silentMs ?? 0)}
              {'を無音として省いています。残りは認識に掛けましたが、言葉として拾えませんでした。' +
                '話し声以外の音だけだった可能性があります。'}
            </p>
          ) : noSilenceSkipped ? (
            <p className="text-sm" style={{ marginTop: 8 }}>
              {'無音として省いた区間はありません。音声そのものは届いているので、' +
                'モデルが言葉として拾えなかったことになります。' +
                '小さいモデルでは短い発話を拾えないことがあるため、' +
                '大きいモデルに変えると改善する場合があります。'}
            </p>
          ) : (
            /* 内訳を記録する前に文字起こしした会議。断定せず、確かめ方だけ示す */
            <p className="text-sm" style={{ marginTop: 8 }}>
              {'この会議は内訳が記録されていないため、原因の切り分けができません。' +
                '再生して声が聞こえるか確かめたうえで、もう一度実行してください。' +
                '次からは無音として省いた長さがここに出ます。'}
            </p>
          )}
          {meeting.transcript.skipSilence !== false && (skippedAll || partiallySkipped) ? (
            <Button
              icon="settings"
              block
              style={{ marginTop: 10 }}
              onClick={() => navigate({ name: 'settings' })}
            >
              設定を開く（無音を飛ばす）
            </Button>
          ) : null}
        </Card>
      ) : null}

      {/* 開始・再開 */}
      {!activeHere ? (
        <Card>
          {audioGone ? (
            /*
             * 音声が無ければ文字起こしはできない。押せるままにすると
             * 「音声がありません」と失敗するだけで、なぜかが伝わらない。
             */
            <p className="text-sm text-muted">
              {'音声が自動削除されているため、文字起こしはやり直せません。' +
                'いまの結果は残っており、手直しと書き出しはできます。'}
            </p>
          ) : ready === false ? (
            <>
              <p className="text-sm text-muted">
                {'文字起こしに使うモデルがまだ端末にありません。' +
                  '先にダウンロードしてください（一度入れればオフラインで使えます）。'}
              </p>
              <Button
                variant="primary"
                icon="download"
                block
                style={{ marginTop: 8 }}
                onClick={() => navigate({ name: 'models' })}
              >
                モデルを準備する
              </Button>
            </>
          ) : (
            <>
              <div className="row row--between">
                <span className="text-sm text-muted">
                  {setup
                    ? `${setup.spec.label} ／ ${setup.backend === 'webgpu' ? 'GPU' : 'CPU'}`
                    : '設定を確認しています…'}
                </span>
                {status === 'done' ? (
                  // 中身が空なら「完了」と出さない。成功したように見えてしまう
                  emptyResult ? (
                    <Badge variant="warn">0 件</Badge>
                  ) : (
                    <Badge variant="ok">完了</Badge>
                  )
                ) : resumable ? (
                  <Badge variant="warn">途中まで</Badge>
                ) : status === 'failed' ? (
                  <Badge variant="danger">失敗</Badge>
                ) : null}
              </div>

              {resumable ? (
                <div className="row" style={{ gap: 8, marginTop: 10 }}>
                  <Button
                    variant="primary"
                    icon="play"
                    style={{ flex: 1 }}
                    disabled={!canStart}
                    onClick={() => void startTranscription(meeting.id, { resume: true })}
                  >
                    続きから
                  </Button>
                  <Button
                    variant="ghost"
                    icon="refresh"
                    disabled={!canStart}
                    onClick={() => {
                      // 「もう一度実行する」と同じく、消えるものがあれば確認する
                      if (hasEdits || hasSpeakers) setConfirmRerun(true)
                      else void startTranscription(meeting.id)
                    }}
                  >
                    最初から
                  </Button>
                </div>
              ) : (
                <Button
                  variant={segments.length > 0 ? 'ghost' : 'primary'}
                  icon={segments.length > 0 ? 'refresh' : 'play'}
                  block
                  style={{ marginTop: 10 }}
                  disabled={!canStart}
                  onClick={() => {
                    /*
                     * 消えるものがあれば確認する。
                     *
                     * **話者の割り当ても数える。** 機械が付けた speakerKey には
                     * 手直しの印が立たないので、hasEdits だけを見ていると
                     * 「話者識別まで終えた会議」を無確認で白紙に戻せた。
                     * やり直すと segments は総入れ替えになり、割り当ては全部消える。
                     */
                    if (hasEdits || hasSpeakers) setConfirmRerun(true)
                    else void startTranscription(meeting.id)
                  }}
                >
                  {segments.length > 0 ? 'もう一度実行する' : '文字起こしを開始'}
                </Button>
              )}

              <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                {isRecording
                  ? '録音中は実行できません。'
                  : busyElsewhere
                    ? '別の会議の文字起こしが実行中です。終わってから実行してください。'
                    : diarizing
                      ? '話者識別の実行中は実行できません。終わってから実行してください。'
                      : '処理はすべて端末内で行います。音声は外部へ送られません。'}
              </p>
            </>
          )}
        </Card>
      ) : null}

      {/* 結果 */}
      {segments.length > 0 && !activeHere ? (
        <Button
          size="sm"
          variant="ghost"
          icon="refresh"
          block
          busy={saving}
          onClick={() => void handleReapplyGlossary()}
        >
          用語集を当て直す
        </Button>
      ) : null}

      {segments.length > 0 ? (
        <div className="stack stack--tight">
          {segments.map((segment) =>
            editingId === segment.id ? (
              <Card key={segment.id}>
                <div className="text-xs mono text-subtle">{formatTimecode(segment.startMs)}</div>
                <textarea
                  className="textarea"
                  value={draft}
                  maxLength={2000}
                  autoFocus
                  style={{ marginTop: 6, minHeight: 72 }}
                  onChange={(ev) => setDraft(ev.target.value)}
                />
                <div className="row" style={{ gap: 8, marginTop: 8 }}>
                  <Button
                    size="sm"
                    variant="primary"
                    icon="check"
                    style={{ flex: 1 }}
                    busy={saving}
                    onClick={() => void saveEdit(segment.id)}
                  >
                    保存
                  </Button>
                  <Button size="sm" variant="ghost" disabled={saving} onClick={cancelEdit}>
                    取消
                  </Button>
                </div>
              </Card>
            ) : (
              <div key={segment.id} className="list__item">
                <div className="list__body" style={{ minWidth: 0 }}>
                  <button
                    type="button"
                    className="link-btn"
                    // 短い発言（「はい。」など）でも押せる高さを保つ
                    style={{ textAlign: 'left', width: '100%', minHeight: 44 }}
                    onClick={() => onSeek(segment.startMs)}
                  >
                    <div className="text-xs mono text-subtle">
                      {formatTimecode(segment.startMs)}
                      {segment.edited ? (
                        <span style={{ color: 'var(--accent)' }}> ・修正済み</span>
                      ) : segment.speakerEdited ? (
                        <span style={{ color: 'var(--accent)' }}> ・話者を修正</span>
                      ) : null}
                    </div>
                    <div className="text-sm" style={{ marginTop: 2 }}>
                      {segment.text}
                    </div>
                  </button>

                  {/*
                    話者。押すと付け替えられる。
                    まだ誰も割り当てられていない会議では出さない
                    （「話者不明」ばかりが並ぶと本文が読みにくくなる）。
                  */}
                  {hasSpeakers ? (
                    <button
                      type="button"
                      className={`speaker-tag${segment.speakerKey ? '' : ' speaker-tag--none'}`}
                      /*
                       * 実行中は付け替えられない。理由は隣の編集ボタンと同じで、
                       * 書き戻し（persist の segments: [...collected]）が発言を
                       * 丸ごと置き換えるため、付け替えが次の定期保存で黙って消える。
                       *
                       * 掛けるのは activeHere だけ。別の会議の書き戻しはこの会議に
                       * 触れないし、話者識別の書き戻しは ID で引いて speakerEdited を
                       * 見るので消さない。壊すのはこの会議の文字起こしだけ。
                       */
                      disabled={activeHere}
                      /*
                       * 6px だと、広げた当たり判定（44px）が上の発言ボタンに
                       * 4px かぶり、本文の下端を押したときに話者の選択が開く。
                       * 押し間違いは戻せるが、意図しない画面が出るのは避ける。
                       */
                      style={{ marginTop: 12 }}
                      aria-label={
                        segment.speakerKey
                          ? `話者「${speakerOf.get(segment.speakerKey)?.displayName ?? segment.speakerKey}」を変更`
                          : '話者を指定'
                      }
                      onClick={() => setAssigningId(segment.id)}
                    >
                      <span
                        className={`speaker-dot speaker-dot--${
                          (speakerOf.get(segment.speakerKey ?? '')?.colorIndex ?? 0) % 6
                        }`}
                        style={segment.speakerKey ? undefined : { background: 'var(--fg-subtle)' }}
                      />
                      <span className="speaker-tag__name">
                        {segment.speakerKey
                          ? (speakerOf.get(segment.speakerKey)?.displayName ?? segment.speakerKey)
                          : '話者を指定'}
                      </span>
                    </button>
                  ) : null}
                </div>
                {/* 実行中は直せない。書き戻しで上書きされて消えるため */}
                <IconButton
                  icon="edit"
                  label="この発言を直す"
                  disabled={activeHere}
                  onClick={() => beginEdit(segment.id, segment.text)}
                />
              </div>
            ),
          )}
        </div>
      ) : null}

      {/*
        話者の付け替え。
        機械の判断を人が上書きできることが、この機能を使える条件になる
        （声の聞き分けは重なりや小さな声で必ず外す）。
      */}
      <Sheet
        open={assigningId !== null}
        title="この発言の話者"
        onClose={() => setAssigningId(null)}
      >
        <div className="stack stack--tight">
          {[...speakerOf.values()].map((participant) => {
            const current =
              segments.find((s) => s.id === assigningId)?.speakerKey === participant.speakerKey
            return (
              <button
                key={participant.speakerKey}
                type="button"
                className="list__item"
                onClick={() => {
                  if (assigningId) void handleAssign(assigningId, participant.speakerKey)
                }}
              >
                <span
                  className={`speaker-dot speaker-dot--${participant.colorIndex % 6}`}
                />
                <div className="list__body">
                  <div className="text-sm" style={{ fontWeight: current ? 700 : 400 }}>
                    {participant.displayName}
                  </div>
                </div>
                {current ? <Badge variant="accent">いま</Badge> : null}
              </button>
            )
          })}

          <p className="text-xs text-subtle">
            {'選ぶと、この発言だけが変わります。次に話者を割り当て直しても、' +
              '手で直した発言は上書きされません。'}
          </p>

          {/*
            聞き分けが 1 人ぶん丸ごと外れることがある。
            1 件ずつ直させるのは現実的ではないので、まとめて移す道を用意する。
          */}
          {/*
            **移す元が無いときは出さない。**
            条件が speakerOf.size > 1 だけだったので、話者がまだ付いていない
            発言のシートにも出ていた。しかも下の filter の比較相手が undefined に
            なるため全参加者が条件を通り、**本来 0 個であるべき場面で全員ぶんの
            ボタンが並ぶ**という逆の出方をしていた。押しても handleMerge が
            無言で戻るだけ（シートは閉じる）で、移せたと思わせていた。
          */}
          {speakerOf.size > 1 && segments.find((s) => s.id === assigningId)?.speakerKey ? (
            <div className="stack stack--tight" style={{ marginTop: 6 }}>
              <div className="text-xs text-subtle" style={{ fontWeight: 600 }}>
                同じ話者の発言をまとめて移す
              </div>
              {[...speakerOf.values()]
                .filter(
                  (p) =>
                    p.speakerKey !== segments.find((s) => s.id === assigningId)?.speakerKey,
                )
                .map((participant) => (
                  <Button
                    key={`merge-${participant.speakerKey}`}
                    size="sm"
                    variant="ghost"
                    block
                    onClick={() => {
                      if (assigningId) void handleMerge(assigningId, participant.speakerKey!)
                    }}
                  >
                    すべて「{participant.displayName}」にする
                  </Button>
                ))}
            </div>
          ) : null}
        </div>
      </Sheet>

      <ConfirmSheet
        open={confirmRerun}
        title="もう一度実行しますか？"
        message={
          hasSpeakers
            ? '手で直した箇所も、話者の割り当ても、いまの文字起こしはすべて置き換わります。話者はもう一度「話者を割り当てる」から付け直すことになります。'
            : '手で直した箇所を含めて、いまの文字起こしはすべて置き換わります。'
        }
        confirmLabel="実行する"
        danger
        onConfirm={() => {
          setConfirmRerun(false)
          void startTranscription(meeting.id)
        }}
        onCancel={() => setConfirmRerun(false)}
      />
    </div>
  )
}
