/**
 * 動作ログ画面。
 *
 * スマートフォンでは DevTools を繋げないため、
 * 「1 時間録音していたら落ちた」ときの調査手段がこれになる。
 * 前回起動時のログも見られるので、異常終了の直前の記録が追える。
 */

import { useEffect, useMemo, useState } from 'react'
import {
  clearLog,
  flushLog,
  formatLogText,
  loadPreviousLog,
  subscribeLog,
  type LogEntry,
} from '../../core/logger'
import { copyText, shareFiles } from '../../export/share'
import { showToast } from '../../state/toast'
import { Button, Card, EmptyState, SectionTitle, Segmented } from '../components/common'

type Which = 'current' | 'previous'

export function LogScreen() {
  const [which, setWhich] = useState<Which>('current')
  const [current, setCurrent] = useState<readonly LogEntry[]>([])
  const [previous, setPrevious] = useState<LogEntry[]>([])
  const [onlyProblems, setOnlyProblems] = useState(false)

  useEffect(() => subscribeLog(setCurrent), [])
  useEffect(() => setPrevious(loadPreviousLog()), [])

  const entries = which === 'current' ? current : previous

  const filtered = useMemo(() => {
    if (!onlyProblems) return entries
    return entries.filter((e) => e.level === 'warn' || e.level === 'error')
  }, [entries, onlyProblems])

  const problemCount = useMemo(
    () => entries.filter((e) => e.level === 'warn' || e.level === 'error').length,
    [entries],
  )

  const handleCopy = async () => {
    const ok = await copyText(formatLogText(filtered))
    showToast(ok ? 'ログをコピーしました' : 'コピーできませんでした', ok ? 'success' : 'error')
  }

  const handleShare = async () => {
    // コピーと同じ対象にする。並んだ 2 つのボタンで範囲が違うと、
    // 絞り込んだつもりで全行を送ってしまう。
    const text = formatLogText(filtered)
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' })
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
    const result = await shareFiles(
      [{ blob, fileName: `minute-taker-log-${which}-${stamp}.txt` }],
      { title: 'Minute Taker 動作ログ' },
    )
    if (result.outcome === 'downloaded') showToast('端末に保存しました', 'success')
  }

  return (
    <div className="stack stack--loose">
      <Card>
        <p className="text-sm text-muted">
          アプリの動作記録です。録音が途中で止まったときなど、原因を調べるために使います。
        </p>
        {/*
          何が含まれるかは実態に合わせて書く。
          「個人情報は含まれません」と言い切るのも、書き出しの記録だけに
          限るのも誤り。実際には次の 3 か所で名前が記録される。

            session/RecordingController.ts  録音を始めるたびに会議名
            storage/people.ts               メンバーを追加したときにその名前
            export/share.ts                 書き出し・共有したファイル名

          ログは「調べるために誰かへ渡す」ことを想定した画面なので、
          渡す前に何が入っているかを正しく伝える必要がある。
          ここを増やす変更をしたら、この文言も見直すこと。
        */}
        <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
          {'音声そのものと発言の内容は含まれません。ただし会議名・メンバーの名前・' +
            '書き出したファイル名は記録されます。共有する前に内容をご確認ください。'}
        </p>
      </Card>

      <Segmented
        label="表示するログ"
        value={which}
        onChange={setWhich}
        options={[
          { value: 'current', label: `今回（${current.length}）` },
          { value: 'previous', label: `前回（${previous.length}）` },
        ]}
      />

      {which === 'previous' && previous.length > 0 ? (
        <Card variant="accent">
          <p className="text-sm">
            前回の起動時のログです。異常終了した場合、その直前までの記録がここに残ります。
          </p>
        </Card>
      ) : null}

      <div className="row row--between">
        <SectionTitle>
          {filtered.length} 行
          {problemCount > 0 ? ` ／ 警告・エラー ${problemCount} 件` : ''}
        </SectionTitle>
        <button
          type="button"
          className="link-btn tap44 text-xs"
          style={{ color: 'var(--accent)' }}
          onClick={() => setOnlyProblems((v) => !v)}
        >
          {onlyProblems ? 'すべて表示' : '警告のみ表示'}
        </button>
      </div>

      {filtered.length === 0 ? (
        <Card>
          <EmptyState
            icon="terminal"
            title={onlyProblems ? '警告・エラーはありません' : 'ログがありません'}
          />
        </Card>
      ) : (
        <div className="log-view">
          {filtered.map((entry, index) => (
            <div key={`${entry.t}-${index}`} className={`log-line--${entry.level}`}>
              {new Date(entry.t).toISOString().slice(11, 23)} {entry.level.toUpperCase().padEnd(5)} [
              {entry.scope}] {entry.msg}
              {entry.data !== undefined ? ` ${JSON.stringify(entry.data)}` : ''}
            </div>
          ))}
        </div>
      )}

      <div className="row" style={{ gap: 8 }}>
        <Button size="sm" icon="file" onClick={() => void handleCopy()} style={{ flex: 1 }}>
          コピー
        </Button>
        <Button size="sm" icon="share" onClick={() => void handleShare()} style={{ flex: 1 }}>
          共有
        </Button>
      </div>

      {which === 'current' ? (
        <Button
          size="sm"
          variant="ghost"
          block
          onClick={() => {
            clearLog()
            flushLog()
            showToast('ログを消去しました', 'info')
          }}
        >
          今回のログを消去
        </Button>
      ) : null}
    </div>
  )
}
