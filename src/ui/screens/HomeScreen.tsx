/** ホーム画面。録音の開始と、直前の会議へのアクセスを最短にする。 */

import { useEffect } from 'react'
import {
  formatBytes,
  formatDateHeading,
  formatDuration,
  formatDurationJa,
  formatDurationOrUnknown,
  formatTime,
} from '../../core/format'
import { estimateRecordableMs } from '../../storage/quota'
import { finalizeMeeting } from '../../storage/meetings'
import { invalidateMeetings, refreshStorageInfo, settingsStore, storageStore } from '../../state/app'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { swStore } from '../../pwa/register'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { Badge, Button, Card, EmptyState, ListItem, SectionTitle } from '../components/common'
import { Icon } from '../components/Icon'
import { navigate } from '../hooks/useRoute'
import { useInterrupted, useMeetingList } from '../hooks/useMeetings'

export function HomeScreen() {
  const { items, loading } = useMeetingList()
  const interrupted = useInterrupted()
  const { info } = useStore(storageStore)
  const { settings } = useStore(settingsStore)
  const sw = useStore(swStore)
  const snap = useStore(recordingStore)

  useEffect(() => {
    void refreshStorageInfo()
  }, [])

  const recordableMs =
    info?.available != null ? estimateRecordableMs(info.available, settings.audioBitsPerSecond) : null

  const recent = items.slice(0, 4)
  // 判定は RecordingController に集約（書き写すと必ずずれる）
  const isRecording = isActiveRecorderState(snap.state)

  const handleKeepInterrupted = async (id: string) => {
    try {
      await finalizeMeeting(id)
      invalidateMeetings()
      showToast('録音を保存しました', 'success')
      navigate({ name: 'meeting', id })
    } catch (err) {
      showError(err, '保存に失敗しました')
    }
  }

  return (
    <div className="stack stack--loose">
      {/* 中断された録音の復旧 */}
      {interrupted.length > 0 ? (
        <Card variant="warn">
          <div className="card__title">中断された録音があります</div>
          <p className="text-sm text-muted" style={{ marginBottom: 10 }}>
            前回、録音中にアプリが終了しました。ここまで保存されている音声を確認できます。
          </p>
          <div className="stack stack--tight">
            {interrupted.slice(0, 3).map((meeting) => (
              <div key={meeting.id} className="card" style={{ background: 'var(--bg-raised)' }}>
                <div className="row row--between" style={{ marginBottom: 8 }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="truncate" style={{ fontWeight: 600 }}>
                      {meeting.title}
                    </div>
                    <div className="text-xs text-subtle">
                      {formatDateHeading(meeting.startedAt)} {formatTime(meeting.startedAt)} ・{' '}
                      {formatDurationOrUnknown(meeting.durationMs)} ・{' '}
                      {formatBytes(meeting.audio.totalBytes)}
                    </div>
                  </div>
                </div>
                <div className="row" style={{ gap: 8 }}>
                  <Button size="sm" variant="primary" onClick={() => void handleKeepInterrupted(meeting.id)}>
                    保存して開く
                  </Button>
                  <Button size="sm" onClick={() => navigate({ name: 'meeting', id: meeting.id })}>
                    詳細
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      {/* 録音の開始 */}
      {isRecording ? (
        <Card variant="accent">
          <div className="row row--between">
            <div className="row">
              <span className="rec__dot" />
              <div>
                <div style={{ fontWeight: 700 }}>録音中</div>
                <div className="text-sm text-muted mono">
                  {formatDuration(snap.elapsedMs, { forceHours: true })} ／ 保存済み{' '}
                  {formatDuration(snap.savedUntilMs, { forceHours: true })}
                </div>
              </div>
            </div>
            <Button variant="primary" size="sm" onClick={() => navigate({ name: 'record' })}>
              開く
            </Button>
          </div>
        </Card>
      ) : (
        <Button
          variant="primary"
          size="lg"
          icon="mic"
          block
          onClick={() => navigate({ name: 'record' })}
        >
          録音を開始
        </Button>
      )}

      {/* 状態 */}
      <div className="stack stack--tight">
        <SectionTitle>状態</SectionTitle>
        <Card>
          <div className="stack stack--tight text-sm">
            <div className="row row--between">
              <span className="text-muted">オフライン動作</span>
              {sw.registered ? (
                <Badge variant="ok">
                  <Icon name="check" style={{ width: 13, height: 13 }} />
                  準備完了
                </Badge>
              ) : sw.supported ? (
                <Badge variant="warn">準備中</Badge>
              ) : (
                <Badge variant="danger">非対応</Badge>
              )}
            </div>

            <div className="row row--between">
              <span className="text-muted">保存データ</span>
              <span className="mono">
                {info?.usage != null ? formatBytes(info.usage) : '—'}
                {info?.quota != null ? ` / ${formatBytes(info.quota)}` : ''}
              </span>
            </div>

            <div className="row row--between">
              <span className="text-muted">録音できる残り時間</span>
              <span className="mono">
                {recordableMs != null ? `約 ${formatDurationJa(recordableMs)}` : '—'}
              </span>
            </div>

            <div className="row row--between">
              <span className="text-muted">データの永続化</span>
              {info?.persisted ? (
                <Badge variant="ok">有効</Badge>
              ) : (
                <Badge variant="warn">未設定</Badge>
              )}
            </div>
          </div>
        </Card>
      </div>

      {/* 最近の会議 */}
      <div className="stack stack--tight">
        <SectionTitle
          aside={
            items.length > recent.length ? (
              <button
                type="button"
                className="text-xs"
                style={{ color: 'var(--accent)' }}
                onClick={() => navigate({ name: 'meetings' })}
              >
                すべて見る（{items.length}）
              </button>
            ) : undefined
          }
        >
          最近の会議
        </SectionTitle>

        {loading ? (
          <Card>
            <div className="row">
              <span className="spinner" />
              <span className="text-sm text-muted">読み込んでいます…</span>
            </div>
          </Card>
        ) : recent.length === 0 ? (
          <Card>
            <EmptyState
              icon="mic"
              title="まだ録音がありません"
              description="「録音を開始」を押すと会議の録音が始まります。"
            />
          </Card>
        ) : (
          <div className="list">
            {recent.map((meeting) => (
              <ListItem key={meeting.id} onClick={() => navigate({ name: 'meeting', id: meeting.id })}>
                <div className="truncate" style={{ fontWeight: 600 }}>
                  {meeting.title}
                </div>
                <div className="text-xs text-subtle">
                  {formatDateHeading(meeting.startedAt)} {formatTime(meeting.startedAt)} ・{' '}
                  {formatDurationOrUnknown(meeting.durationMs)}
                  {meeting.markerCount > 0 ? ` ・ 打刻 ${meeting.markerCount}` : ''}
                  {meeting.status === 'interrupted' ? ' ・ 中断あり' : ''}
                </div>
              </ListItem>
            ))}
          </div>
        )}
      </div>

      {/*
        このバージョンでできること。

        **実装した機能をここへ反映し忘れないこと。** 以前、文字起こしと話者の
        識別を実装したあともここが「予定」のままで、使える機能を使えないと
        案内していた。開発の区切り（Phase）は内部の呼び名なので画面には出さない。
      */}
      <Card>
        <div className="card__title">このバージョンでできること</div>
        <div className="stack stack--tight text-sm text-muted" style={{ marginTop: 4 }}>
          <div className="row">
            <Badge variant="ok">実装済み</Badge>
            <span>録音・打刻・音声の書き出しと転送</span>
          </div>
          <div className="row">
            <Badge variant="ok">実装済み</Badge>
            <span>文字起こし・用語集・議事録の書き出し</span>
          </div>
          <div className="row">
            <Badge variant="ok">実装済み</Badge>
            <span>話者の識別・声の登録・まとめの抽出</span>
          </div>
        </div>
        <p className="text-xs text-subtle" style={{ marginTop: 10 }}>
          音声はすべて端末内に保存され、外部には送信されません。
        </p>
      </Card>

      <div className="row" style={{ gap: 8 }}>
        <Button size="sm" icon="cpu" onClick={() => navigate({ name: 'diagnostics' })} style={{ flex: 1 }}>
          端末診断
        </Button>
        <Button size="sm" icon="import" onClick={() => navigate({ name: 'import' })} style={{ flex: 1 }}>
          音声を取り込む
        </Button>
      </div>
    </div>
  )
}
