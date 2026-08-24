/**
 * 録音画面。
 *
 * この画面の最重要要素は「保存済み ○○:○○」の表示。
 * 経過時間だけでは「録れているつもりで録れていない」事故が防げないため、
 * 実際にストレージへ書き終わった長さを常に見せる。
 */

import { useEffect, useMemo, useState } from 'react'
import { formatDuration, formatBytes, formatDurationJa } from '../../core/format'
import { MARKER_ICONS, MARKER_LABELS, type MarkerKind, type Participant } from '../../core/types'
import { isActiveRecorderState, recording, recordingStore } from '../../session/RecordingController'
import { settingsStore } from '../../state/app'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { updateMarkerNote } from '../../storage/meetings'
import { listPeople } from '../../storage/people'
import { Badge, Button, Card, Field, SectionTitle, Segmented } from '../components/common'
import { Icon } from '../components/Icon'
import { LevelMeterView } from '../components/LevelMeterView'
import { ConfirmSheet } from '../components/Sheet'
import { navigate } from '../hooks/useRoute'

/** マーカーボタンの並び順。会議でよく押す順にしている。 */
const MARKER_ORDER: MarkerKind[] = ['decision', 'todo', 'important', 'topic', 'pending']

function defaultTitle(now = new Date()): string {
  const m = now.getMonth() + 1
  const d = now.getDate()
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  return `${m}月${d}日 ${hh}:${mm} の会議`
}

export function RecordScreen() {
  const snap = useStore(recordingStore)
  const { settings } = useStore(settingsStore)

  const [title, setTitle] = useState(() => defaultTitle())
  const [lang, setLang] = useState<'ja' | 'en'>(settings.defaultLang)
  const [confirmStop, setConfirmStop] = useState(false)
  const [starting, setStarting] = useState(false)
  /** メモを書き込み中のマーカー ID。 */
  const [annotating, setAnnotating] = useState<string | null>(null)
  const [noteDraft, setNoteDraft] = useState('')

  /*
   * 録音画面を出す状態。
   *
   * 判定は RecordingController に集約したものから導く。**一覧を書き写さない。**
   * 書き写すと状態が増えたときにこの画面だけ漏れる（設定画面とホーム画面で
   * 実際に 'stopping' や 'preparing' が抜けていた）。
   *
   * 'stopping' が含まれるのは大事な点で、終了処理の最中（最後のチャンクの
   * 保存待ち）に録音前の画面へ戻ると、busy 中の文言
   * 「マイクの使用許可を確認しています…」が出てしまう。
   *
   * 唯一引くのが 'preparing'。**この画面でだけ意図して外している。**
   * マイクの取得待ち（権限ダイアログの応答待ちで最大 45 秒）に録音中の画面へ
   * 切り替えると、まだ 1 秒も録れていないのに 00:00 のタイマーと、押しても
   * 何も起きない打刻ボタンが並ぶ。その間は録音前の画面のまま
   * 「準備中」を出す方が正しい。
   */
  const active = isActiveRecorderState(snap.state) && snap.state !== 'preparing'

  useEffect(() => {
    setLang(settings.defaultLang)
  }, [settings.defaultLang])

  const handleStart = async () => {
    setStarting(true)
    try {
      await recording.start({ title: title.trim() || defaultTitle(), lang })
      showToast('録音を開始しました', 'success')
    } catch (err) {
      showError(err, '録音を開始できませんでした')
    } finally {
      setStarting(false)
    }
  }

  const handleStop = async () => {
    setConfirmStop(false)
    try {
      const result = await recording.stop()

      if (!result) {
        /*
         * 保存先が既に失われていた場合（復帰処理と終了が競合したときなど）。
         * stop() 側がストアに理由を書いているので、reset() で消さずに残す。
         * ここで「保存しました」と出すと、存在しない会議を探させてしまう。
         */
        showToast('録音を保存できませんでした。もう一度録音を開始してください。', 'error')
        return
      }

      if (result.interrupted) {
        // 中止処理と重なって「中断」として確定した場合に
        // 「保存しました」と言ってはいけない
        showToast('録音は中断として保存されました。詳細画面で内容を確認してください。', 'warn')
      } else {
        showToast('録音を保存しました', 'success')
      }
      recording.reset()
      setTitle(defaultTitle())
      navigate({ name: 'meeting', id: result.id })
    } catch (err) {
      showError(err, '録音の停止に失敗しました')
    }
  }

  const handleMarker = async (kind: MarkerKind) => {
    // 先に打刻してから、あとでメモを足せるようにする。
    // 逆にすると入力している間に時刻がずれてしまう。
    try {
      const marker = await recording.addMarker(kind)
      if (!marker) {
        /*
         * 保存先がもう無い（終了処理が会議を確定させた後）。
         *
         * 黙って何もしないと、押したのに何も起きない——反応も、記録も、
         * 理由も無い——という状態になる。打刻は「いま大事なことが起きた」と
         * 思って押すものなので、取れなかったことは必ず伝える。
         */
        showToast('録音の終了処理中のため打刻できませんでした', 'warn')
        return
      }
      setAnnotating(marker.id)
      setNoteDraft('')
      if (navigator.vibrate) navigator.vibrate(18)
    } catch (err) {
      showError(err, '打刻できませんでした')
    }
  }

  const saveNote = async () => {
    const markerId = annotating
    const meetingId = snap.meetingId
    setAnnotating(null)
    if (!markerId || !meetingId) return

    const note = noteDraft.trim()
    setNoteDraft('')
    if (!note) return

    try {
      await updateMarkerNote(meetingId, markerId, note)
      recordingStore.patch({
        markers: recordingStore
          .get()
          .markers.map((m) => (m.id === markerId ? { ...m, note } : m)),
      })
    } catch (err) {
      showError(err, 'メモを保存できませんでした')
    }
  }

  const recentMarkers = useMemo(() => [...snap.markers].reverse().slice(0, 6), [snap.markers])

  /*
   * 名簿は録音を始める前に一度だけ読む。録音中に読み直すと、
   * 録音の裏でデータベースを触ることになる。
   */
  const [people, setPeople] = useState<Participant[]>([])
  /** 直前に押した人。押せたことが分かるように短く光らせる。 */
  const [hintedId, setHintedId] = useState<string | null>(null)

  useEffect(() => {
    void listPeople()
      .then(setPeople)
      .catch(() => setPeople([]))
  }, [])

  const handleHint = async (person: Participant) => {
    const ok = await recording.addSpeakerHint(person.id)
    if (!ok) return
    setHintedId(person.id)
    setTimeout(() => setHintedId((current) => (current === person.id ? null : current)), 900)
  }

  // -------------------------------------------------------------------------
  // 録音前
  // -------------------------------------------------------------------------

  if (!active) {
    return (
      <div className="stack stack--loose">
        <Card>
          <div className="stack">
            <Field label="会議名" hint="あとから変更できます。">
              <input
                className="input"
                value={title}
                maxLength={120}
                onChange={(ev) => setTitle(ev.target.value)}
                placeholder={defaultTitle()}
                enterKeyHint="done"
              />
            </Field>

            {/*
              group を立てる。立てないと見出し「主な言語」のタップが
              先頭のボタン（日本語）を押し、選んだ English が黙って戻る。
            */}
            <Field label="主な言語" group hint="文字起こしのときにこの言語として認識します。">
              <Segmented
                label="主な言語"
                value={lang}
                onChange={setLang}
                options={[
                  { value: 'ja', label: '日本語' },
                  { value: 'en', label: 'English' },
                ]}
              />
            </Field>
          </div>
        </Card>

        <div className="stack" style={{ alignItems: 'center', gap: 14 }}>
          <button
            type="button"
            className="rec-button"
            onClick={handleStart}
            disabled={starting || snap.busy}
            aria-label="録音を開始"
          >
            {starting || snap.busy ? <span className="spinner" style={{ width: 34, height: 34, borderWidth: 3 }} /> : <Icon name="mic" />}
          </button>
          <p className="text-sm text-muted">
            {starting || snap.busy
              ? 'マイクの使用許可を確認しています…'
              : 'タップして録音を開始'}
          </p>
        </div>

        {snap.error ? (
          <Card variant="danger">
            <div className="row" style={{ alignItems: 'flex-start' }}>
              <Icon name="alert" style={{ width: 20, height: 20, flex: 'none', color: 'var(--danger)' }} />
              <div className="text-sm">{snap.error}</div>
            </div>
          </Card>
        ) : null}

        <Card>
          <div className="card__title">きれいに録るためのコツ</div>
          <ul className="stack stack--tight text-sm text-muted" style={{ marginTop: 6 }}>
            <li>・端末をテーブルの中央に、画面を上に向けて置く</li>
            <li>・マイクを手や書類で覆わない（下向きに置かない）</li>
            <li>・長い会議では充電しながら録る</li>
            <li>・録音中はこのアプリを前面のままにしておく</li>
          </ul>
        </Card>

        {!snap.wakeLockSupported ? (
          <Card variant="warn">
            <div className="card__title">画面ロックの自動抑止が使えません</div>
            <p className="text-sm text-muted">
              {'この端末では画面を点けたままにする機能（Wake Lock）が使えません。' +
                '画面がロックされると録音が止まることがあります。' +
                '端末の設定で自動ロックを「なし」または長い時間にしてから録音してください。'}
            </p>
          </Card>
        ) : null}
      </div>
    )
  }

  // -------------------------------------------------------------------------
  // 録音中
  // -------------------------------------------------------------------------

  const paused = snap.state === 'paused'
  const recoveringNow = snap.state === 'recovering'
  const stoppingNow = snap.state === 'stopping'
  const unsavedMs = Math.max(0, snap.elapsedMs - snap.savedUntilMs)

  return (
    <div className="rec">
      <div className="rec__status">
        <span
          className={`rec__dot ${paused ? 'rec__dot--paused' : recoveringNow || stoppingNow ? 'rec__dot--idle' : ''}`}
        />
        <span>
          {stoppingNow
            ? '保存して終了しています…'
            : recoveringNow
              ? '録音を再開しています…'
              : paused
                ? '一時停止中'
                : '録音中'}
        </span>
        {snap.parts > 1 ? <Badge variant="warn">{snap.parts} パート</Badge> : null}
      </div>

      <div className="rec__time" aria-live="off">
        {formatDuration(snap.elapsedMs, { forceHours: true })}
      </div>

      {/* 実際に保存が終わっている長さ。ここが伸びていれば安全 */}
      <div className="rec__saved">
        <Icon name="check" style={{ width: 17, height: 17, color: 'var(--ok)', flex: 'none' }} />
        <span>
          保存済み <strong>{formatDuration(snap.savedUntilMs, { forceHours: true })}</strong>
        </span>
        <span className="text-subtle text-xs">
          {formatBytes(snap.savedBytes)}
          {unsavedMs > 1500 ? ` / 未保存 ${Math.round(unsavedMs / 1000)}秒` : ''}
        </span>
      </div>

      <LevelMeterView active={snap.state === 'recording'} />

      {snap.silenceWarning ? (
        <Card variant="warn">
          <div className="row" style={{ alignItems: 'flex-start' }}>
            <Icon name="micOff" style={{ width: 20, height: 20, flex: 'none', color: 'var(--warn)' }} />
            <div>
              <div className="card__title">音声が検出されていません</div>
              <p className="text-sm text-muted">
                マイクが覆われていないか、端末の向きを確認してください。録音自体は続いています。
              </p>
            </div>
          </div>
        </Card>
      ) : null}

      {snap.interruption ? (
        <Card variant="warn">
          <div className="card__title">録音が一度中断されました</div>
          <p className="text-sm text-muted">
            {formatDuration(snap.interruption.atMs)} の時点でマイクが使えなくなりました
            {snap.interruption.willRestart ? 'が、自動で再開しています。' : '。'}
            音声はパートに分かれて保存されます。書き出し時に WAV 形式を選ぶと 1 本にまとまります。
          </p>
        </Card>
      ) : null}

      {snap.error ? (
        <Card variant="danger">
          <div className="row" style={{ alignItems: 'flex-start' }}>
            <Icon name="alert" style={{ width: 20, height: 20, flex: 'none', color: 'var(--danger)' }} />
            <div className="text-sm">{snap.error}</div>
          </div>
        </Card>
      ) : null}

      {/* マーカー */}
      <div className="stack stack--tight" style={{ width: '100%' }}>
        <SectionTitle>その場で打刻</SectionTitle>
        <div className="markers">
          {/*
            終了処理中は押せなくする。この間に押した打刻は、会議が確定した
            後だと保存先が無く、取れないまま消える。押せない方が正直で、
            数秒待てば会議の詳細画面から打てる。
          */}
          {MARKER_ORDER.map((kind) => (
            <button
              key={kind}
              type="button"
              className="marker-btn"
              disabled={stoppingNow}
              onClick={() => void handleMarker(kind)}
            >
              <span className="marker-btn__glyph">{MARKER_ICONS[kind]}</span>
              <span>{MARKER_LABELS[kind]}</span>
            </button>
          ))}
        </div>
      </div>

      {/*
        話者の目印。
        会議中に「いま話している人」を押しておくと、後の話者識別に正解を
        与えられる。声紋を登録していなくても実名で出せるようになる。
        名簿が空のときは出さない（押せないボタンを並べても迷わせるだけ）。
      */}
      {people.length > 0 ? (
        <div className="stack stack--tight" style={{ width: '100%' }}>
          <SectionTitle
            aside={
              snap.speakerHints > 0 ? (
                <span className="text-xs text-subtle">{snap.speakerHints} 件</span>
              ) : null
            }
          >
            いま話している人
          </SectionTitle>
          <div className="row row--wrap" style={{ gap: 6 }}>
            {people.map((person) => (
              <button
                key={person.id}
                type="button"
                className={`speaker-tag${hintedId === person.id ? ' speaker-tag--on' : ''}`}
                /*
                 * ここは横に並ぶので、要素そのものを 44px にする。
                 *
                 * .speaker-tag は当たり判定を ::before で 44px まで広げるが、
                 * それに頼ると隣のタグの判定と重なる（間隔は 6px しかない）。
                 * 会議中に押し間違えると別人の発言として記録され、あとの
                 * 話者識別に誤った正解を与えることになる。
                 * 要素が最初から 44px あれば ::before は広がらない。
                 */
                style={{ minHeight: 44, minWidth: 44, padding: '6px 12px' }}
                onClick={() => void handleHint(person)}
              >
                <span className={`speaker-dot speaker-dot--${person.colorIndex % 6}`} />
                <span className="speaker-tag__name">{person.name}</span>
              </button>
            ))}
          </div>
          <p className="text-xs text-subtle">
            {'話し始めた人を押すと、あとで「誰が話したか」を実名で出せます。' +
              '押さなくても録音には影響しません。'}
          </p>
        </div>
      ) : null}

      {recentMarkers.length > 0 ? (
        <div className="stack stack--tight" style={{ width: '100%' }}>
          <SectionTitle aside={<span className="text-xs text-subtle">{snap.markers.length} 件</span>}>
            打刻した記録
          </SectionTitle>
          <div className="marker-list">
            {recentMarkers.map((marker) => (
              <div key={marker.id} className="marker-list__item">
                <span className="marker-list__time">{formatDuration(marker.atMs)}</span>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="text-sm" style={{ fontWeight: 600 }}>
                    {MARKER_ICONS[marker.kind]} {MARKER_LABELS[marker.kind]}
                  </div>

                  {annotating === marker.id ? (
                    <input
                      className="input"
                      style={{ marginTop: 6 }}
                      autoFocus
                      value={noteDraft}
                      maxLength={500}
                      placeholder="メモ（任意）"
                      enterKeyHint="done"
                      onChange={(ev) => setNoteDraft(ev.target.value)}
                      onBlur={() => void saveNote()}
                      onKeyDown={(ev) => {
                        if (ev.key === 'Enter') void saveNote()
                        if (ev.key === 'Escape') {
                          setAnnotating(null)
                          setNoteDraft('')
                        }
                      }}
                    />
                  ) : marker.note ? (
                    <div className="text-sm text-muted">{marker.note}</div>
                  ) : (
                    <button
                      type="button"
                      className="text-xs"
                      style={{ color: 'var(--accent)', padding: '2px 0' }}
                      onClick={() => {
                        setAnnotating(marker.id)
                        setNoteDraft('')
                      }}
                    >
                      ＋ メモを追加
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* 操作 */}
      <div className="row" style={{ width: '100%', gap: 12, marginTop: 4 }}>
        <Button
          icon={paused ? 'play' : 'pause'}
          onClick={() => (paused ? recording.resume() : recording.pause())}
          disabled={recoveringNow || stoppingNow}
          style={{ flex: 1 }}
        >
          {paused ? '再開' : '一時停止'}
        </Button>
        <Button
          variant="danger"
          icon="stop"
          onClick={() => setConfirmStop(true)}
          busy={snap.busy}
          disabled={stoppingNow}
          style={{ flex: 1 }}
        >
          終了
        </Button>
      </div>

      <p className="text-xs text-subtle" style={{ textAlign: 'center' }}>
        {snap.wakeLockActive
          ? '画面ロックを抑止しています'
          : snap.wakeLockSupported
            ? '画面ロックの抑止は待機中です（画面を表示すると有効になります）'
            : 'この端末では画面ロックを抑止できません。自動ロックを切ってください。'}
      </p>

      <ConfirmSheet
        open={confirmStop}
        title="録音を終了しますか？"
        message={
          <>
            ここまでの録音（{formatDurationJa(snap.elapsedMs)}）を保存して終了します。
            {unsavedMs > 1500 ? '未保存の部分も保存してから終了します。' : ''}
          </>
        }
        confirmLabel="終了して保存"
        danger
        busy={snap.busy}
        onConfirm={() => void handleStop()}
        onCancel={() => setConfirmStop(false)}
      />
    </div>
  )
}
