/** 会議一覧。日付ごとにまとめて表示し、検索で絞り込める。 */

import { useMemo, useState } from 'react'
import {
  formatBytes,
  formatDateHeading,
  formatDurationOrUnknown,
  formatTime,
} from '../../core/format'
import type { MeetingListItem } from '../../core/types'
import { Badge, Button, Card, EmptyState, ListItem } from '../components/common'
import { navigate } from '../hooks/useRoute'
import { useMeetingList } from '../hooks/useMeetings'

function dayKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function statusBadge(item: MeetingListItem) {
  if (item.status === 'interrupted') return <Badge variant="warn">中断あり</Badge>
  if (item.status === 'recording') return <Badge variant="danger">録音中</Badge>
  if (item.status === 'imported') return <Badge>取り込み</Badge>
  if (item.transcriptStatus === 'done') return <Badge variant="ok">文字起こし済</Badge>
  return null
}

export function MeetingsScreen() {
  const { items, loading } = useMeetingList()
  const [query, setQuery] = useState('')

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return items
    return items.filter(
      (m) => m.title.toLowerCase().includes(q) || m.tags.some((t) => t.toLowerCase().includes(q)),
    )
  }, [items, query])

  const groups = useMemo(() => {
    const map = new Map<string, { heading: string; items: MeetingListItem[] }>()
    for (const item of filtered) {
      const key = dayKey(item.startedAt)
      const group = map.get(key)
      if (group) group.items.push(item)
      else map.set(key, { heading: formatDateHeading(item.startedAt), items: [item] })
    }
    return [...map.values()]
  }, [filtered])

  const totalBytes = useMemo(() => items.reduce((sum, m) => sum + m.totalBytes, 0), [items])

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

  if (items.length === 0) {
    return (
      <Card>
        <EmptyState
          icon="mic"
          title="まだ録音がありません"
          description="会議を録音すると、ここに一覧が表示されます。"
          action={
            <Button variant="primary" icon="mic" onClick={() => navigate({ name: 'record' })}>
              録音を開始
            </Button>
          }
        />
      </Card>
    )
  }

  return (
    <div className="stack stack--loose">
      {/*
        aria-label を付ける。この画面だけ Field で包んでおらず、
        読み上げに渡る名前が placeholder しか無かった（入力すると placeholder は
        消えるので、読み上げ利用者はこの欄が何なのか分からなくなる）。
      */}
      <input
        className="input"
        type="search"
        value={query}
        aria-label="会議名・タグで検索"
        placeholder="会議名・タグで検索"
        onChange={(ev) => setQuery(ev.target.value)}
      />

      <p className="text-xs text-subtle">
        {items.length} 件 ・ 合計 {formatBytes(totalBytes)}
      </p>

      {filtered.length === 0 ? (
        <Card>
          <EmptyState icon="file" title="該当する会議がありません" />
        </Card>
      ) : (
        groups.map((group) => (
          <div key={group.heading} className="stack stack--tight">
            <h2 className="section-title">{group.heading}</h2>
            <div className="list">
              {group.items.map((item) => (
                <ListItem key={item.id} onClick={() => navigate({ name: 'meeting', id: item.id })}>
                  <div className="row row--between" style={{ gap: 8 }}>
                    <div className="truncate" style={{ fontWeight: 600 }}>
                      {item.title}
                    </div>
                    {statusBadge(item)}
                  </div>
                  <div className="text-xs text-subtle">
                    {formatTime(item.startedAt)} ・ {formatDurationOrUnknown(item.durationMs)} ・{' '}
                    {formatBytes(item.totalBytes)}
                    {item.markerCount > 0 ? ` ・ 打刻 ${item.markerCount}` : ''}
                  </div>
                </ListItem>
              ))}
            </div>
          </div>
        ))
      )}
    </div>
  )
}
