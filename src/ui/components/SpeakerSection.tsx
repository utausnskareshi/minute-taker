/**
 * 会議詳細画面の「話者」の部分。
 *
 * この画面が背負うのは 2 つ。
 *   - 「誰が話したか」を機械に割り当てさせること
 *   - その結果を**人が直せる**ようにすること
 *
 * 後者を軽く見てはいけない。声の聞き分けは重なりや小さな声で必ず外す。
 * 直せない前提で作ると、外れた瞬間に議事録全体が信用できなくなる。
 * 名前を付ける操作（「話者 1」→「田中」）はその入口でもある。
 */

import { useEffect, useState } from 'react'
import type { Meeting } from '../../core/types'
import {
  cancelDiarization,
  diarizeStore,
  dismissDiarizeResult,
  isDiarizingStatus,
  renameSpeaker,
  startDiarization,
} from '../../diarize/DiarizeController'
import { checkSpeakerModel, SPEAKER_LABEL, speakerBytes } from '../../diarize/catalog'
import { formatBytes } from '../../core/format'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { isTranscribingStatus, transcribeStore } from '../../transcribe/TranscribeController'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { Button, Card, IconButton, Progress, SectionTitle } from './common'
import { navigate } from '../hooks/useRoute'

/** 選べる人数。会議の参加者数は利用者が知っているので、最も強い手がかりになる。 */
const COUNTS = [0, 2, 3, 4, 5, 6, 8] as const

export function SpeakerSection({
  meeting,
  onChanged,
}: {
  meeting: Meeting
  onChanged: () => void
}) {
  /*
   * 購読の書き方を 1 通りにそろえる。
   *
   * 以前はこの関数の中に 3 通りが混ざっていた——購読して名前を付けたもの、
   * 購読していない isDiarizing() の直読み、式の中で useStore を呼ぶもの。
   * いま壊れてはいないが、同じストアを 2 通りに読むと並行レンダリング中に
   * 片方だけ新しい値を見る瞬間ができるし、式の中でフックを呼ぶ形は
   * 1 文字足せば DiagnosticsScreen を落としたのと同じ事故になる
   * （`cond && useStore(...)`）。同じ判断が TranscriptSection では
   * 購読値の const にそろえてあるので、そちらに合わせる。
   */
  const snap = useStore(diarizeStore)
  const recording = useStore(recordingStore)
  const transcribe = useStore(transcribeStore)
  const [ready, setReady] = useState<boolean | null>(null)
  const [expected, setExpected] = useState<number>(0)
  const [editingKey, setEditingKey] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  const isRecording = isActiveRecorderState(recording.state)
  const diarizing = isDiarizingStatus(snap.status)
  const activeHere = diarizing && snap.meetingId === meeting.id
  const busyElsewhere = diarizing && snap.meetingId !== meeting.id
  /**
   * 文字起こしが動いているか（会議を問わず）。
   *
   * 両方は同時に走らせない（司令塔側で止めている。数百MBのモデルが 2 つ
   * 載るうえ、文字起こしの書き戻しが segments を丸ごと置き換えて、
   * こちらが付けた話者を消すため）。ここを見ないと、押せるのに始まらず
   * エラーだけが出るボタンになる。
   */
  const transcribing = isTranscribingStatus(transcribe.status)
  const segments = meeting.segments ?? []
  const speakers = meeting.participants.filter((p) => p.speakerKey)

  useEffect(() => {
    let alive = true
    void checkSpeakerModel()
      .then((state) => {
        if (alive) setReady(state.ready)
      })
      .catch(() => {
        if (alive) setReady(false)
      })
    return () => {
      alive = false
    }
    // 準備状況はモデル画面から戻ったときと、実行が終わった時点で変わりうる
  }, [snap.finishedAt])

  // 書き込みが起きたら親に読み直させる
  useEffect(() => {
    if (snap.finishedAt && snap.meetingId === meeting.id) onChanged()
  }, [snap.finishedAt, snap.meetingId, meeting.id, onChanged])

  /*
   * 画面を離れるときに結果表示を片付ける。残すと、別の会議を開いたときに
   * 前回の失敗の案内が出たままになる。実行中は消さない。
   */
  useEffect(() => () => dismissDiarizeResult(), [])

  const saveName = async (speakerKey: string) => {
    const name = draft.trim()
    setEditingKey(null)
    if (!name) return
    try {
      await renameSpeaker(meeting.id, speakerKey, name)
      onChanged()
    } catch (err) {
      showError(err, '名前を保存できませんでした')
    }
  }

  const start = () => {
    if (segments.length === 0) {
      showToast('先に文字起こしを実行してください', 'warn')
      return
    }
    void startDiarization(meeting.id, expected > 0 ? { expected } : {})
  }

  return (
    <div className="stack stack--tight">
      <SectionTitle
        aside={
          speakers.length > 0 ? (
            <span className="text-xs text-subtle">{speakers.length} 人</span>
          ) : null
        }
      >
        話者
      </SectionTitle>

      {/* 実行中 */}
      {activeHere ? (
        <Card variant="accent">
          <div className="row row--between">
            <div className="card__title">
              {snap.loading ? 'モデルを読み込んでいます' : '声を聞き分けています'}
            </div>
            <span className="text-xs mono">
              {snap.total > 0 ? `${snap.processed} / ${snap.total}` : ''}
            </span>
          </div>
          <Progress
            value={
              snap.loading && snap.processed === 0
                ? snap.loading.ratio
                : snap.total > 0
                  ? snap.processed / snap.total
                  : 0
            }
          />
          <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
            {snap.loading && snap.processed === 0
              ? '初回は数十秒かかることがあります。'
              : '発言ごとに声の特徴を調べています。中断してもやり直せます。'}
          </p>
          <Button
            size="sm"
            variant="ghost"
            block
            style={{ marginTop: 8 }}
            onClick={() => cancelDiarization()}
          >
            中断する
          </Button>
        </Card>
      ) : null}

      {/* 失敗・中断 */}
      {!activeHere && snap.status === 'error' && snap.meetingId === meeting.id && snap.error ? (
        <Card variant="danger">
          <div className="card__title">話者識別に失敗しました</div>
          <p className="text-sm">{snap.error}</p>
        </Card>
      ) : null}
      {!activeHere && snap.status === 'cancelled' && snap.meetingId === meeting.id && snap.note ? (
        <Card variant="warn">
          <p className="text-sm">{snap.note}</p>
        </Card>
      ) : null}

      {/* 開始 */}
      {!activeHere ? (
        <Card>
          {meeting.audio.audioDeletedAt ? (
            /*
             * 声の特徴は音声からしか取れない。
             * 押せるままにすると「音声がありません」と失敗するだけで、
             * なぜかが伝わらない。すでに付いている話者はそのまま使える。
             */
            <p className="text-sm text-muted">
              {'音声が自動削除されているため、声の聞き分けはできません。' +
                'すでに割り当てられている話者は残っており、手で付け替えられます。'}
            </p>
          ) : ready === false ? (
            <>
              <p className="text-sm text-muted">
                {/*
                  括弧を続けない。SPEAKER_LABEL 自体が「話者モデル（声の聞き分け）」
                  なので、その直後に大きさの括弧を置くと「）（」が並んで読みにくい。
                */}
                声を聞き分けるには{SPEAKER_LABEL}
                {'が必要です（' + formatBytes(speakerBytes()) + '）。一度入れればオフラインで使えます。'}
              </p>
              <Button
                variant="primary"
                icon="download"
                block
                style={{ marginTop: 8 }}
                onClick={() => navigate({ name: 'models' })}
              >
                話者モデルを準備する
              </Button>
            </>
          ) : segments.length === 0 ? (
            <p className="text-sm text-subtle">
              先に文字起こしを実行してください。発言の区切りを手がかりに声を分けます。
            </p>
          ) : (
            <>
              <label className="field">
                <span className="field__label">参加者の人数（分かる場合）</span>
                <select
                  className="input"
                  value={expected}
                  onChange={(ev) => setExpected(Number(ev.target.value))}
                >
                  {COUNTS.map((count) => (
                    <option key={count} value={count}>
                      {count === 0 ? '自動で判断する' : `${count} 人`}
                    </option>
                  ))}
                </select>
              </label>
              <p className="text-xs text-subtle" style={{ marginTop: 4 }}>
                {'人数を指定すると、声の似た人でも分けられます。' +
                  '自動だと、声が似ている場合に同じ人としてまとまることがあります。'}
              </p>

              <Button
                variant={speakers.length > 0 ? 'ghost' : 'primary'}
                icon={speakers.length > 0 ? 'refresh' : 'play'}
                block
                style={{ marginTop: 10 }}
                disabled={isRecording || busyElsewhere || transcribing || ready === null}
                onClick={start}
              >
                {speakers.length > 0 ? '話者を割り当て直す' : '話者を割り当てる'}
              </Button>

              <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                {isRecording
                  ? '録音中は実行できません。'
                  : busyElsewhere
                    ? '別の会議の話者識別が実行中です。'
                    : transcribing
                      ? '文字起こしの実行中は実行できません。終わってから実行してください。'
                      : '手で直した割り当ては、やり直しても残ります。'}
              </p>
            </>
          )}
        </Card>
      ) : null}

      {/* 話者の一覧（名前を付ける） */}
      {speakers.length > 0 ? (
        <div className="stack stack--tight">
          {speakers.map((participant) => {
            const key = participant.speakerKey!
            const count = segments.filter((s) => s.speakerKey === key).length
            return editingKey === key ? (
              <Card key={key}>
                <input
                  className="input"
                  value={draft}
                  maxLength={40}
                  autoFocus
                  enterKeyHint="done"
                  onChange={(ev) => setDraft(ev.target.value)}
                  onKeyDown={(ev) => {
                    if (ev.key === 'Enter') void saveName(key)
                    if (ev.key === 'Escape') setEditingKey(null)
                  }}
                />
                <div className="row" style={{ gap: 8, marginTop: 8 }}>
                  <Button
                    size="sm"
                    variant="primary"
                    icon="check"
                    style={{ flex: 1 }}
                    onClick={() => void saveName(key)}
                  >
                    保存
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditingKey(null)}>
                    取消
                  </Button>
                </div>
              </Card>
            ) : (
              <div key={key} className="list__item">
                <span className={`speaker-dot speaker-dot--${participant.colorIndex % 6}`} />
                <div className="list__body">
                  <div className="text-sm" style={{ fontWeight: 600 }}>
                    {participant.displayName}
                  </div>
                  <div className="text-xs text-subtle">{count} 件の発言</div>
                </div>
                <IconButton
                  icon="edit"
                  label={`${participant.displayName} の名前を変える`}
                  onClick={() => {
                    setEditingKey(key)
                    setDraft(participant.displayName)
                  }}
                />
              </div>
            )
          })}
          <p className="text-xs text-subtle">
            名前を付けると、議事録や字幕の書き出しにもその名前が入ります。
          </p>
        </div>
      ) : null}
    </div>
  )
}
