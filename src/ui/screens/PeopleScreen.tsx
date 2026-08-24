/**
 * メンバー名簿と声紋の登録。
 *
 * 声を登録しておくと、話者識別が「分離」から「識別」に変わる。
 * 議事録が「話者 1・話者 2」ではなく「田中・鈴木」で出るのは、
 * 読み手にとってまったく別の価値になる。
 *
 * ## 生体情報を扱う画面であることを隠さない
 *
 * 声の特徴は生体情報にあたる。**どこへも送らないこと**と、
 * **いつでも消せること**を画面上で明示する。書いていなければ、
 * 利用者は「送られていないこと」を確かめようがない。
 */

import { useEffect, useRef, useState } from 'react'
import type { Participant } from '../../core/types'
import { checkSpeakerModel } from '../../diarize/catalog'
import { abortEnroll, EnrollAborted, ENROLL_MS, enrollVoice, isEnrolling } from '../../diarize/enroll'
import { releaseEmbedder } from '../../diarize/embed'
import { diarizeStore, isDiarizing, isDiarizingStatus } from '../../diarize/DiarizeController'
import {
  isTranscribingStatus,
  transcribeStore,
} from '../../transcribe/TranscribeController'
import {
  addPerson,
  listPeople,
  listVoiceprints,
  removePerson,
  removeVoiceprint,
  renamePerson,
} from '../../storage/people'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { Badge, Button, Card, EmptyState, IconButton, Progress, SectionTitle } from '../components/common'
import { ConfirmSheet } from '../components/Sheet'
import { navigate } from '../hooks/useRoute'

type EnrollPhase = 'recording' | 'analyzing'

export function PeopleScreen() {
  const [people, setPeople] = useState<Participant[] | null>(null)
  const [prints, setPrints] = useState<Set<string>>(new Set())
  const [modelReady, setModelReady] = useState<boolean | null>(null)

  const [name, setName] = useState('')
  const [adding, setAdding] = useState(false)

  const [enrolling, setEnrolling] = useState<string | null>(null)
  const [phase, setPhase] = useState<EnrollPhase>('recording')
  const [progress, setProgress] = useState(0)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [confirmRemove, setConfirmRemove] = useState<Participant | null>(null)

  const isRecording = isActiveRecorderState(useStore(recordingStore).state)
  /** 話者識別の実行中は、同じ Worker とモデルを使う声の登録を止める。 */
  const diarizing = isDiarizingStatus(useStore(diarizeStore).status)
  /*
   * 文字起こし中も登録させない。enrollVoice の入口と対にする。
   * ここを見ないと「押せるのに始まらずエラーだけが出るボタン」になる。
   */
  const transcribing = isTranscribingStatus(useStore(transcribeStore).status)
  const timerRef = useRef<ReturnType<typeof setInterval> | undefined>(undefined)

  const refresh = async () => {
    const [list, voice] = await Promise.all([listPeople(), listVoiceprints()])
    setPeople(list)
    setPrints(new Set(voice.map((v) => v.id)))
  }

  useEffect(() => {
    void refresh()
    void checkSpeakerModel()
      .then((state) => setModelReady(state.ready))
      .catch(() => setModelReady(false))
  }, [])

  /*
   * 画面を離れたら、読み込んだモデル（26MB）を解放する。
   * 登録は一度きりの操作なので、抱えたままにする理由がない。
   *
   * **ただし話者識別が動いているなら解放しない。**
   *
   * Worker は声紋の登録と話者識別で共有している。releaseEmbedder は
   * 処理中（pending > 0）なら解放を先送りするが、話者識別は発言を 1 つずつ
   * 順に処理するので、**発言と発言の合間は pending が 0 になる**。
   * そこに当たると Worker が終了し、次の発言で 26MB のモデルを
   * 読み込み直すことになる。進捗が数秒〜十数秒止まり、
   * 「実行中にこの画面を開いて戻ると固まる」という形で現れる。
   *
   * 解放は話者識別自身が終わるときに行われる（DiarizeController の finally）
   * ので、ここで見送っても抱えっぱなしにはならない。
   */
  useEffect(
    () => () => {
      if (timerRef.current) clearInterval(timerRef.current)
      /*
       * **進行中の登録を打ち切る。**
       *
       * 打ち切らないと、画面を離れたあとも 6 秒間録り続け、その音声が
       * そのまま声紋として保存される。声紋は標本を最大 5 本まで平均するので、
       * 離席後の環境音や他人の声が黙って混ざる。無音しか弾かない判定なので
       * 会議室のざわつきは素通りし、直すには登録し直すしかない。
       */
      abortEnroll()
      if (!isDiarizing() && !isEnrolling()) releaseEmbedder()
    },
    [],
  )

  const handleAdd = async () => {
    // 経路が増えても二重に走らせない（同じ画面の handleEnroll と揃える）
    if (adding) return
    setAdding(true)
    try {
      await addPerson(name)
      setName('')
      await refresh()
    } catch (err) {
      showError(err, '追加できませんでした')
    } finally {
      setAdding(false)
    }
  }

  const handleEnroll = async (person: Participant) => {
    if (enrolling) return
    setEnrolling(person.id)
    setPhase('recording')
    setProgress(0)

    // 録音中は残り時間を進める（何秒話せばよいか分からないと話し続けられない）
    const started = performance.now()
    timerRef.current = setInterval(() => {
      setProgress(Math.min(1, (performance.now() - started) / ENROLL_MS))
    }, 100)

    try {
      const result = await enrollVoice(person.id, { onPhase: setPhase })
      await refresh()
      showToast(
        `${person.name} さんの声を登録しました（${result.print.sampleCount} 回目）`,
        'success',
      )
    } catch (err) {
      // 中断は失敗ではない（画面を離れたときに起きる）ので通知を出さない
      if (!(err instanceof EnrollAborted)) showError(err, '声を登録できませんでした')
    } finally {
      if (timerRef.current) clearInterval(timerRef.current)
      timerRef.current = undefined
      setEnrolling(null)
      setProgress(0)
    }
  }

  const saveName = async (id: string) => {
    const value = draft
    setEditingId(null)
    try {
      await renamePerson(id, value)
      await refresh()
    } catch (err) {
      showError(err, '名前を変更できませんでした')
    }
  }

  const handleRemove = async (person: Participant) => {
    setConfirmRemove(null)
    try {
      await removePerson(person.id)
      await refresh()
      showToast(`${person.name} さんを削除しました`, 'success')
    } catch (err) {
      showError(err, '削除できませんでした')
    }
  }

  const handleRemoveVoice = async (person: Participant) => {
    try {
      await removeVoiceprint(person.id)
      await refresh()
      showToast('声紋を削除しました', 'success')
    } catch (err) {
      showError(err, '削除できませんでした')
    }
  }

  return (
    <div className="stack stack--loose">
      <Card>
        <p className="text-sm text-muted">
          {'会議によく出る人を登録しておくと、話者識別の結果に実名が入ります。' +
            '声を登録すると「誰が話したか」を声から判断できるようになります。'}
        </p>
        <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
          {'声の特徴はこの端末の中だけに保存され、外部へ送信されません。' +
            'バックアップにも含まれません（端末を換えたときは登録し直してください）。' +
            'いつでも削除できます。'}
        </p>
      </Card>

      {modelReady === false ? (
        <Card variant="warn">
          <p className="text-sm">
            {'声を登録するには話者モデルが必要です。設定 →「文字起こしモデル」から' +
              '取得してください。名前だけの登録は今でもできます。'}
          </p>
          <Button
            size="sm"
            icon="download"
            block
            style={{ marginTop: 8 }}
            onClick={() => navigate({ name: 'models' })}
          >
            話者モデルを準備する
          </Button>
        </Card>
      ) : null}

      {/* 追加 */}
      <div className="stack stack--tight">
        <SectionTitle>追加する</SectionTitle>
        <Card>
          <label className="field">
            <span className="field__label">名前</span>
            <input
              className="input"
              value={name}
              maxLength={40}
              placeholder="例: 田中"
              enterKeyHint="done"
              onChange={(ev) => setName(ev.target.value)}
              onKeyDown={(ev) => {
                /*
                 * **adding を見る。** ボタンには busy={adding} が付いているのに
                 * ここに無かった。setName('') は addPerson を待ったあとなので、
                 * 待っている間も入力が残り、キーリピートが次の handleAdd を撃つ。
                 * addPerson は重複判定と書き込みが別トランザクションなので、
                 * 並走すると全員が判定を通過して同名が複数できる。
                 */
                if (ev.key === 'Enter' && !adding && name.trim()) void handleAdd()
              }}
            />
          </label>
          <Button
            variant="primary"
            icon="plus"
            block
            busy={adding}
            disabled={!name.trim()}
            style={{ marginTop: 10 }}
            onClick={() => void handleAdd()}
          >
            追加する
          </Button>
        </Card>
      </div>

      {/* 一覧 */}
      <div className="stack stack--tight">
        <SectionTitle aside={<span className="text-xs text-subtle">{people?.length ?? 0} 人</span>}>
          メンバー
        </SectionTitle>

        {people === null ? (
          <Card>
            <div className="row">
              <span className="spinner" />
              <span className="text-sm text-muted">読み込んでいます…</span>
            </div>
          </Card>
        ) : people.length === 0 ? (
          <Card>
            <EmptyState
              icon="mic"
              title="まだ登録がありません"
              description="よく参加する人を登録しておくと、議事録に実名が入ります。"
            />
          </Card>
        ) : (
          people.map((person) => {
            const hasVoice = prints.has(person.id)
            const busy = enrolling === person.id

            if (editingId === person.id) {
              return (
                <Card key={person.id}>
                  <input
                    className="input"
                    value={draft}
                    maxLength={40}
                    autoFocus
                    enterKeyHint="done"
                    onChange={(ev) => setDraft(ev.target.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === 'Enter') void saveName(person.id)
                      if (ev.key === 'Escape') setEditingId(null)
                    }}
                  />
                  <div className="row" style={{ gap: 8, marginTop: 8 }}>
                    <Button
                      size="sm"
                      variant="primary"
                      icon="check"
                      style={{ flex: 1 }}
                      onClick={() => void saveName(person.id)}
                    >
                      保存
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditingId(null)}>
                      取消
                    </Button>
                  </div>
                </Card>
              )
            }

            return (
              <Card key={person.id}>
                <div className="row row--between" style={{ gap: 10 }}>
                  <div className="row" style={{ minWidth: 0, gap: 8 }}>
                    <span className={`speaker-dot speaker-dot--${person.colorIndex % 6}`} />
                    <div style={{ minWidth: 0 }}>
                      <div className="text-sm" style={{ fontWeight: 600 }}>
                        {person.name}
                      </div>
                      <div className="text-xs text-subtle">
                        {hasVoice ? '声を登録済み' : '声は未登録'}
                      </div>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 4 }}>
                    {hasVoice ? <Badge variant="ok">声あり</Badge> : null}
                    <IconButton
                      icon="edit"
                      label={`${person.name} の名前を変える`}
                      onClick={() => {
                        setEditingId(person.id)
                        setDraft(person.name)
                      }}
                    />
                    <IconButton
                      icon="trash"
                      label={`${person.name} を削除`}
                      onClick={() => setConfirmRemove(person)}
                    />
                  </div>
                </div>

                {busy ? (
                  <div className="stack stack--tight" style={{ marginTop: 10 }}>
                    <Progress value={phase === 'recording' ? progress : 1} />
                    <p className="text-sm" style={{ color: 'var(--accent)' }}>
                      {phase === 'recording'
                        ? 'お名前と、ひとことお話しください…'
                        : '声の特徴を調べています…'}
                    </p>
                  </div>
                ) : (
                  <div className="row" style={{ gap: 8, marginTop: 10 }}>
                    <Button
                      size="sm"
                      variant={hasVoice ? 'ghost' : 'primary'}
                      icon="mic"
                      style={{ flex: 1 }}
                      disabled={
                        isRecording ||
                        diarizing ||
                        transcribing ||
                        modelReady !== true ||
                        enrolling !== null
                      }
                      onClick={() => void handleEnroll(person)}
                    >
                      {hasVoice ? '声を追加で登録' : '声を登録する'}
                    </Button>
                    {hasVoice ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="trash"
                        disabled={enrolling !== null}
                        onClick={() => void handleRemoveVoice(person)}
                      >
                        声を消す
                      </Button>
                    ) : null}
                  </div>
                )}

                {hasVoice && !busy ? (
                  <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                    何回か登録すると、聞き分けが安定します（最大 5 回ぶんを平均します）。
                  </p>
                ) : null}
              </Card>
            )
          })
        )}

        {isRecording ? (
          <p className="text-xs text-subtle">
            録音中は声を登録できません。マイクを取り合うと録音が止まる端末があるためです。
          </p>
        ) : diarizing ? (
          <p className="text-xs text-subtle">
            話者識別の実行中は声を登録できません。同じモデルを使うためです。終わってからお試しください。
          </p>
        ) : transcribing ? (
          <p className="text-xs text-subtle">
            文字起こしの実行中は声を登録できません。推論のモデルが 2
            つ同時に載るためです。終わってからお試しください。
          </p>
        ) : null}
      </div>

      <ConfirmSheet
        open={confirmRemove !== null}
        title={`${confirmRemove?.name ?? ''} さんを削除しますか？`}
        message="登録した声も一緒に削除されます。すでに作成された議事録の話者名は変わりません。"
        confirmLabel="削除する"
        danger
        onConfirm={() => {
          if (confirmRemove) void handleRemove(confirmRemove)
        }}
        onCancel={() => setConfirmRemove(null)}
      />
    </div>
  )
}
