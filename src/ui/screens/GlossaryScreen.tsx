/**
 * 用語集の管理。
 *
 * 「この表記が出たらこう直す」を登録しておくと、文字起こしのたびに
 * 自動で当たる。社名・製品名・人名は認識がまず取り違えるので、
 * 同じ直しを毎回手でやらずに済ませるための画面。
 */

import { useEffect, useState } from 'react'
import {
  applyGlossary,
  loadGlossaryOrThrow,
  newEntry,
  saveGlossary,
  validateEntry,
  type GlossaryEntry,
} from '../../storage/glossary'
import { showError, showToast } from '../../state/toast'
import {
  Button,
  Card,
  EmptyState,
  IconButton,
  SectionTitle,
  Switch,
} from '../components/common'

export function GlossaryScreen() {
  const [entries, setEntries] = useState<GlossaryEntry[] | null>(null)
  const [wrong, setWrong] = useState('')
  const [correct, setCorrect] = useState('')
  const [busy, setBusy] = useState(false)
  /**
   * 読み込みに失敗したか。
   *
   * entries === null を「読み込み中」と「読めなかった」の両方に使っていたため、
   * 失敗すると永久に「読み込んでいます…」のまま止まっていた。
   */
  const [loadFailed, setLoadFailed] = useState(false)

  /*
   * **投げる版で読む。** loadGlossary は読めなかったときに [] を返す。
   * その [] を土台にして 1 件足すと、保存済みの用語集が丸ごと消える
   * （画面には「1 件」と出て、消えたことに気付けない）。
   */
  const reload = async () => {
    try {
      setEntries(await loadGlossaryOrThrow())
      setLoadFailed(false)
    } catch (err) {
      setEntries(null)
      setLoadFailed(true)
      showError(err, '用語集を読み込めませんでした')
    }
  }

  useEffect(() => {
    void reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** @returns 保存できたか。呼び出し側はこれを見てから入力欄を片付ける。 */
  const persist = async (next: GlossaryEntry[]): Promise<boolean> => {
    setEntries(next)
    try {
      await saveGlossary(next)
      return true
    } catch (err) {
      showError(err, '用語集を保存できませんでした')
      // 保存できなかったものを画面に残すと、直ったように見えて次回消える
      await reload()
      return false
    }
  }

  const handleAdd = async () => {
    // 読めていないものを土台に保存しない（保存済みを消すことになる）
    if (entries === null) return
    const problem = validateEntry(wrong, correct)
    if (problem) {
      showToast(problem, 'warn')
      return
    }

    /*
     * 同じ「誤り」を二重に登録させない。
     *
     * 置き換えは先に見つかったものが当たるので、後から入れた方は
     * **永久に当たらない**。しかも画面には並んで見えるので、
     * 「登録したのに直らない」という調べようのない状態になる。
     * バックアップの復元側は元から wrong を鍵にして重複を除いており、
     * 追加側だけが素通りだった。
     */
    const duplicate = (entries ?? []).find((e) => e.wrong === wrong.trim())
    if (duplicate) {
      showToast(
        `「${duplicate.wrong}」は既に登録されています（→ ${duplicate.correct}）。` +
          '先に削除してから登録してください。',
        'warn',
      )
      return
    }
    setBusy(true)
    try {
      const next = [...(entries ?? []), newEntry(wrong, correct)]
      /*
       * **保存できたときだけ入力欄を片付ける。** persist は内部で catch して
       * 例外を投げないので、以前は失敗しても必ず空にしていた。
       * 「保存できませんでした」と出て一覧からも消え、そのうえ入力まで
       * 消えるので打ち直しになる。
       */
      if (await persist(next)) {
        setWrong('')
        setCorrect('')
      }
    } finally {
      setBusy(false)
    }
  }

  const handleToggle = (id: string, enabled: boolean) => {
    void persist((entries ?? []).map((e) => (e.id === id ? { ...e, enabled } : e)))
  }

  const handleRemove = (id: string) => {
    void persist((entries ?? []).filter((e) => e.id !== id))
  }

  /*
   * 入力中の内容がどう効くかを見せる。
   * newEntry を使うと描画のたびに ID と時刻を作ることになるので、
   * 表示のためだけの仮の項目をその場で組む。
   */
  const preview =
    wrong.trim() && correct.trim()
      ? applyGlossary(`例: 打ち合わせで ${wrong.trim()} の話が出ました`, [
          {
            id: 'preview',
            wrong: wrong.trim(),
            correct: correct.trim(),
            enabled: true,
            createdAt: 0,
          },
        ])
      : ''

  return (
    <div className="stack stack--loose">
      <Card>
        <p className="text-sm text-muted">
          {'文字起こしの結果に出る誤りを、決まった表記へ自動で置き換えます。' +
            '社名・製品名・人名など、毎回同じように間違えるものを登録してください。'}
        </p>
        <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
          {'文字起こしを実行したときに自動で当たります。' +
            '既にある文字起こしには、会議の詳細画面から当て直せます。'}
        </p>
      </Card>

      {/* 追加 */}
      <div className="stack stack--tight">
        <SectionTitle>追加する</SectionTitle>
        <Card>
          <div className="stack stack--tight">
            <label className="field">
              <span className="field__label">認識される表記（誤り）</span>
              <input
                className="input"
                value={wrong}
                maxLength={100}
                placeholder="例: 三田システム"
                onChange={(ev) => setWrong(ev.target.value)}
              />
            </label>
            <label className="field">
              <span className="field__label">置き換えた後（正しい表記）</span>
              <input
                className="input"
                value={correct}
                maxLength={100}
                placeholder="例: ミタシステム"
                onChange={(ev) => setCorrect(ev.target.value)}
              />
            </label>

            {wrong && correct ? (
              <p className="text-xs text-subtle">{preview}</p>
            ) : null}

            <Button
              variant="primary"
              icon="plus"
              block
              busy={busy}
              disabled={entries === null || !wrong.trim() || !correct.trim()}
              onClick={() => void handleAdd()}
            >
              追加する
            </Button>
          </div>
        </Card>
      </div>

      {/* 一覧 */}
      <div className="stack stack--tight">
        <SectionTitle>登録済み（{entries?.length ?? 0} 件）</SectionTitle>

        {entries === null && loadFailed ? (
          <Card variant="warn">
            <div className="card__title">用語集を読み込めませんでした</div>
            <p className="text-sm">
              {'登録は消えていません。読めないまま登録すると、保存済みのものが' +
                '丸ごと入れ替わってしまうため、追加を止めています。'}
            </p>
            <Button icon="refresh" block style={{ marginTop: 10 }} onClick={() => void reload()}>
              もう一度読み込む
            </Button>
          </Card>
        ) : entries === null ? (
          <Card>
            <div className="row">
              <span className="spinner" />
              <span className="text-sm text-muted">読み込んでいます…</span>
            </div>
          </Card>
        ) : entries.length === 0 ? (
          <Card>
            <EmptyState
              icon="file"
              title="まだ登録がありません"
              description="よく間違えられる社名や製品名を登録すると、文字起こしのたびに自動で直ります。"
            />
          </Card>
        ) : (
          entries.map((entry) => (
            <div key={entry.id} className="list__item">
              <div className="list__body">
                <div className="text-sm">
                  <span className={entry.enabled ? '' : 'text-subtle'}>{entry.wrong}</span>
                  <span className="text-subtle"> → </span>
                  <strong className={entry.enabled ? '' : 'text-subtle'}>{entry.correct}</strong>
                </div>
              </div>
              <Switch
                label={`${entry.wrong} の置き換えを使う`}
                checked={entry.enabled}
                onChange={(next) => handleToggle(entry.id, next)}
              />
              <IconButton
                icon="trash"
                label={`${entry.wrong} の登録を削除`}
                onClick={() => handleRemove(entry.id)}
              />
            </div>
          ))
        )}
      </div>
    </div>
  )
}
