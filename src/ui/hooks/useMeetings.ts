/** 会議一覧・単一の会議を読み込むフック。 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { Meeting, MeetingListItem } from '../../core/types'
import { getMeeting, listMeetings, listInterrupted } from '../../storage/meetings'
import { meetingsRevision } from '../../state/app'
import { useStore } from '../../state/store'
import { showError } from '../../state/toast'

export function useMeetingList(): { items: MeetingListItem[]; loading: boolean } {
  const { value: revision } = useStore(meetingsRevision)
  const [items, setItems] = useState<MeetingListItem[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)

    listMeetings()
      .then((list) => {
        if (!cancelled) setItems(list)
      })
      .catch((err) => {
        if (!cancelled) showError(err, '会議一覧を読み込めませんでした')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [revision])

  return { items, loading }
}

export function useMeeting(id: string | null): {
  meeting: Meeting | null
  loading: boolean
  reload: () => void
} {
  const { value: revision } = useStore(meetingsRevision)
  const [meeting, setMeeting] = useState<Meeting | null>(null)
  const [loading, setLoading] = useState(true)
  const [localRevision, setLocalRevision] = useState(0)
  /** 既に読み込み済みの会議 ID。再読み込みかどうかの判定に使う。 */
  const loadedIdRef = useRef<string | null>(null)

  const reload = useCallback(() => setLocalRevision((v) => v + 1), [])

  useEffect(() => {
    if (!id) {
      setMeeting(null)
      setLoading(false)
      loadedIdRef.current = null
      return
    }

    let cancelled = false

    /*
     * 同じ会議の再読み込みでは loading を立てない。
     *
     * 立てると呼び出し側が画面全体をスピナーに差し替え、その 1 コミットで
     * <audio> が DOM から外れて再生が止まる。打刻の削除やメモの保存でも
     * reload() は走るため、聞きながら操作すると必ず中断してしまう。
     */
    if (loadedIdRef.current !== id) setLoading(true)

    getMeeting(id)
      .then((found) => {
        if (cancelled) return
        setMeeting(found ?? null)
        loadedIdRef.current = id
      })
      .catch((err) => {
        if (!cancelled) showError(err, '会議を読み込めませんでした')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [id, revision, localRevision])

  return { meeting, loading, reload }
}

/** 中断された録音（復旧候補）。 */
export function useInterrupted(): Meeting[] {
  const { value: revision } = useStore(meetingsRevision)
  const [items, setItems] = useState<Meeting[]>([])

  useEffect(() => {
    let cancelled = false
    listInterrupted()
      .then((list) => {
        if (!cancelled) setItems(list)
      })
      .catch(() => {
        /* 復旧候補が取れなくてもアプリは使える */
      })
    return () => {
      cancelled = true
    }
  }, [revision])

  return items
}
