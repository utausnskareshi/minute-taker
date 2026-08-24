/**
 * 音量メーター。
 *
 * 直近の音量の履歴を棒グラフとして左から右へ流す。
 * 「今まさに音を拾っている」ことが一目で分かるのが目的。
 *
 * 1 秒に 10 回更新されるため、React の再レンダリングを避けて
 * DOM を直接書き換えている。録音画面全体の再描画を誘発しない。
 */

import { useEffect, useRef } from 'react'
import { levelToBar } from '../../audio/level'
import { levelStore } from '../../session/RecordingController'

const BAR_COUNT = 32

export function LevelMeterView({ active }: { active: boolean }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const barsRef = useRef<HTMLDivElement[]>([])
  const historyRef = useRef<number[]>(new Array(BAR_COUNT).fill(0))
  const clipRef = useRef<boolean[]>(new Array(BAR_COUNT).fill(false))

  // 棒は一度だけ作る
  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    container.replaceChildren()
    const bars: HTMLDivElement[] = []
    for (let i = 0; i < BAR_COUNT; i++) {
      const bar = document.createElement('div')
      bar.className = 'meter__bar meter__bar--idle'
      bar.style.height = '3px'
      container.appendChild(bar)
      bars.push(bar)
    }
    barsRef.current = bars

    return () => {
      container.replaceChildren()
      barsRef.current = []
    }
  }, [])

  useEffect(() => {
    if (!active) {
      // 停止時は静かな状態に戻す
      historyRef.current.fill(0)
      clipRef.current.fill(false)
      for (const bar of barsRef.current) {
        bar.className = 'meter__bar meter__bar--idle'
        bar.style.height = '3px'
      }
      return
    }

    /**
     * 最後に **音量が届いた** 時刻。
     *
     * 下の保険のタイマーが、届いているときまで履歴を進めてしまわないようにする。
     * 更新するのは購読側だけにすること。render の中で更新すると、タイマー自身の
     * 描画で時刻が進んで次の回を自分で抑制し、保険が半分の速さになる。
     */
    let lastFedAt = 0

    const render = () => {
      const level = levelStore.get()
      const history = historyRef.current
      const clips = clipRef.current

      history.shift()
      history.push(levelToBar(level.peak))
      clips.shift()
      clips.push(level.clipping)

      const bars = barsRef.current
      const max = 40 // メーターの高さ (px)

      for (let i = 0; i < bars.length; i++) {
        const bar = bars[i]
        if (!bar) continue
        const value = history[i] ?? 0
        bar.style.height = `${Math.max(3, Math.round(value * max))}px`

        const cls =
          clips[i] === true
            ? 'meter__bar meter__bar--clip'
            : value > 0.78
              ? 'meter__bar meter__bar--hot'
              : value > 0.02
                ? 'meter__bar'
                : 'meter__bar meter__bar--idle'
        if (bar.className !== cls) bar.className = cls
      }
    }

    const unsubscribe = levelStore.subscribe(() => {
      lastFedAt = performance.now()
      render()
    })

    /*
     * 音量が届かないときの保険。
     *
     * **届いているときは動かさない。** 録音中の音量は 100ms ごとに必ず
     * 届く（audio/level.ts の SAMPLE_INTERVAL_MS）。無条件に 100ms の
     * タイマーも回すと履歴が二重に進み、メーターが設計の 2 倍の速さで流れて
     * 見える履歴の幅が半分（3.2 秒 → 1.6 秒）になっていた。棒 32 本の
     * 書き換えも倍走る。録音画面はこのアプリで最も長く開かれる画面なので、
     * 無駄な描画は落としておく。
     */
    const timer = setInterval(() => {
      if (performance.now() - lastFedAt < 150) return
      render()
    }, 100)

    return () => {
      unsubscribe()
      clearInterval(timer)
    }
  }, [active])

  return (
    <div
      ref={containerRef}
      className="meter"
      role="img"
      aria-label={active ? '入力音量の推移' : '音量メーター（停止中）'}
    />
  )
}
