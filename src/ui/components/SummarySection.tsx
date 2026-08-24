/**
 * 会議詳細画面の「まとめ」の部分。
 *
 * 発言の一覧は長い。会議の後で他の人に渡すのは「何が決まって、誰が何をするか」
 * であって、全文ではない。この欄はそこだけを抜き出して見せる。
 *
 * ## 抽出型であることを隠さない
 *
 * 項目は**発言の原文そのまま**で、要約された文章ではない。読み手が
 * 「これは機械が選んだ発言だ」と分かっていれば、おかしな項目を見ても
 * アプリが壊れたとは思わない。逆に、要約したように見せると
 * 「言っていないことが書かれている」と受け取られる。
 *
 * だから、時刻から音声へ飛べること・1 件ずつ消せることを前面に出す。
 */

import { useState } from 'react'
import { formatTimecode } from '../../core/format'
import type { Meeting, SummaryTodo } from '../../core/types'
import { clearSummary, generateSummary, removeSummaryItem, type SummaryBucket } from '../../summary/apply'
import { isEmptySummary } from '../../summary/extract'
import { showError, showToast } from '../../state/toast'
import { useStore } from '../../state/store'
import { isTranscribingStatus, transcribeStore } from '../../transcribe/TranscribeController'
import { Badge, Button, Card, IconButton, SectionTitle } from './common'
import { ConfirmSheet } from './Sheet'

export function SummarySection({
  meeting,
  onSeek,
  onChanged,
}: {
  meeting: Meeting
  onSeek: (atMs: number) => void
  onChanged: () => void
}) {
  const [busy, setBusy] = useState(false)
  /*
   * この会議の文字起こしが走っているあいだは作らせない。
   *
   * 文字起こしは 3 区間ごとに途中結果を書き戻し、画面もそれを読み直す。
   * つまり**まだ 10 分ぶんしか無い発言でまとめが作れてしまう**のに、
   * できたものは「完成したまとめ」として議事録の先頭に載る。
   * あとから文字起こしが完走しても作り直されず、古いことを示す印も無い。
   *
   * 話者識別は止めない（本文を増やさないので、まとめの中身が変わらない）。
   * 発言がまだ 1 件も無いときも止めない。**打刻だけでまとめる**のは
   * 想定された使い方で、それは実行中でも結果が変わらない。
   */
  const transcribe = useStore(transcribeStore)
  const [confirmClear, setConfirmClear] = useState(false)

  const summary = meeting.summary
  const segments = meeting.segments ?? []
  /** この会議の文字起こしが走っていて、かつ発言が増えうる状態か。 */
  const transcribingHere =
    isTranscribingStatus(transcribe.status) &&
    transcribe.meetingId === meeting.id &&
    segments.length > 0
  const hasSource = segments.length > 0 || meeting.markers.length > 0

  /** 出典の発言の時刻。飛べない項目には時刻を出さない。 */
  const timeOf = (todo: SummaryTodo): number | null => {
    const id = todo.sourceSegmentIds[0]
    if (!id) return null
    return segments.find((s) => s.id === id)?.startMs ?? null
  }

  const run = async () => {
    setBusy(true)
    try {
      const result = await generateSummary(meeting.id)
      onChanged()
      if (isEmptySummary(result)) {
        showToast('決定事項や ToDo と読める発言が見つかりませんでした', 'warn')
      }
    } catch (err) {
      showError(err, 'まとめを作れませんでした')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (bucket: SummaryBucket, key: string) => {
    try {
      await removeSummaryItem(meeting.id, bucket, key)
      onChanged()
    } catch (err) {
      showError(err, '削除できませんでした')
    }
  }

  const doClear = async () => {
    setConfirmClear(false)
    try {
      await clearSummary(meeting.id)
      onChanged()
    } catch (err) {
      showError(err, '削除できませんでした')
    }
  }

  /** 文字列の一覧（議題・決定事項・保留）。 */
  const renderList = (bucket: SummaryBucket, label: string, items: string[]) => {
    if (items.length === 0) return null
    return (
      <div className="stack stack--tight">
        <div className="text-xs text-subtle" style={{ fontWeight: 600 }}>
          {label}（{items.length}）
        </div>
        {/*
          key も本文で作る。削除は既に本文で引いているのに（同じ本文は種別ごとに
          1 件しか入らないので一意）、key だけ添字を混ぜていた。先頭を消すと
          後続の key が全部変わって作り直されるうえ、「どちらの前提が正しいのか」が
          読む人に伝わらない。
        */}
        {items.map((item) => (
          <div key={`${bucket}-${item}`} className="list__item">
            <div className="list__body">
              <div className="text-sm">{item}</div>
            </div>
            {/*
              添字ではなく本文を渡す。添字だと、消えて並びが詰まる前に
              もう 1 件タップしたときに別の項目が消える。
            */}
            <IconButton
              icon="close"
              label={`「${item}」をまとめから外す`}
              onClick={() => void remove(bucket, item)}
            />
          </div>
        ))}
      </div>
    )
  }

  return (
    <div className="stack stack--tight">
      <SectionTitle
        aside={
          summary ? (
            <button
              type="button"
              className="link-btn tap44 text-xs text-subtle"
              style={{ textDecoration: 'underline' }}
              onClick={() => setConfirmClear(true)}
            >
              まとめを消す
            </button>
          ) : null
        }
      >
        まとめ
      </SectionTitle>

      <Card>
        <p className="text-sm text-muted">
          {'決定事項・ToDo・保留・議題を、発言と打刻から抜き出して並べます。' +
            '文章は作りません（言っていないことが書かれるのを避けるためです）。'}
        </p>
        {!hasSource ? (
          <p className="text-sm text-subtle" style={{ marginTop: 8 }}>
            打刻も文字起こしも無いため、まとめるものがありません。
          </p>
        ) : (
          <>
            <Button
              variant={summary ? 'ghost' : 'primary'}
              icon={summary ? 'refresh' : 'play'}
              block
              busy={busy}
              disabled={transcribingHere}
              style={{ marginTop: 10 }}
              onClick={() => void run()}
            >
              {summary ? 'まとめを作り直す' : 'まとめを作る'}
            </Button>
            {transcribingHere ? (
              <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                {'文字起こしの実行中は作れません。途中までの発言だけでまとめができ、' +
                  'それが完成したものとして議事録の先頭に載ってしまいます。'}
              </p>
            ) : null}
          </>
        )}
        {segments.length === 0 && meeting.markers.length > 0 ? (
          <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
            {'いまは打刻だけからまとめます。文字起こしを実行すると、' +
              '発言からも決定事項や ToDo を拾えます。'}
          </p>
        ) : null}
      </Card>

      {summary ? (
        isEmptySummary(summary) ? (
          <Card variant="warn">
            {/*
              **原因を断定しない。** 以前は「見つかりませんでした」と言い切って
              いたが、この状態は「抽出できなかった」ときだけでなく
              **利用者が項目を全部 × で外したとき**にも起きる。
              自分で消したのに抽出の失敗と説明され、しかも案内に従って
              作り直すと、いま消した項目がそのまま復活する
              （作り直しは元の発言と打刻から作り直すので、消した記録は残らない）。
              isEmptySummary は配列が空かどうかしか見ておらず、
              2 つを区別する手段がここには無い。
            */}
            <p className="text-sm">
              {'まとめに項目がありません。読める発言が無かったか、すべて外したかのどちらかです。' +
                '「作り直す」を押すと、発言と打刻からもう一度抽出します（外した項目も戻ります）。' +
                '会議中に打刻しておくと、確実にまとめへ入ります。'}
            </p>
          </Card>
        ) : (
          <Card>
            <div className="stack stack--loose">
              {renderList('topics', '議題', summary.topics)}
              {renderList('decisions', '決定事項', summary.decisions)}

              {summary.todos.length > 0 ? (
                <div className="stack stack--tight">
                  <div className="text-xs text-subtle" style={{ fontWeight: 600 }}>
                    ToDo（{summary.todos.length}）
                  </div>
                  {summary.todos.map((todo) => {
                    const atMs = timeOf(todo)
                    return (
                      <div key={todo.id} className="list__item">
                        <div className="list__body">
                          <div className="text-sm">{todo.text}</div>
                          <div className="row row--wrap" style={{ gap: 6, marginTop: 4 }}>
                            {todo.assignee ? <Badge variant="accent">{todo.assignee}</Badge> : null}
                            {todo.due ? <Badge variant="warn">{todo.due}</Badge> : null}
                            {atMs !== null ? (
                              <button
                                type="button"
                                className="link-btn tap44 text-xs mono text-subtle"
                                style={{ textDecoration: 'underline' }}
                                onClick={() => onSeek(atMs)}
                              >
                                {formatTimecode(atMs)} から聞く
                              </button>
                            ) : null}
                          </div>
                        </div>
                        <IconButton
                          icon="close"
                          label={`「${todo.text}」をまとめから外す`}
                          onClick={() => void remove('todos', todo.id)}
                        />
                      </div>
                    )
                  })}
                </div>
              ) : null}

              {renderList('pending', '保留・持ち帰り', summary.pending)}

              <p className="text-xs text-subtle">
                {'項目は発言の原文です。要約ではないので、読みにくいものは' +
                  '× で外してから書き出してください。'}
              </p>
            </div>
          </Card>
        )
      ) : null}

      <ConfirmSheet
        open={confirmClear}
        title="まとめを消しますか？"
        message="抜き出した項目をすべて消します。発言や打刻は消えません。もう一度作ることもできます。"
        confirmLabel="消す"
        danger
        onConfirm={() => void doClear()}
        onCancel={() => setConfirmClear(false)}
      />
    </div>
  )
}
