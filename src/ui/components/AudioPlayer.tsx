/**
 * 音声プレーヤー。
 *
 * ## なぜ <audio controls> を使わないのか
 *
 * MediaRecorder が作る音声は、コンテナに「全体の長さ」を持たない。
 * 録音は「いつ止まるか分からないまま書き続ける」ものなので、
 * WebM には Duration 要素が入らず、fMP4 の moov に書かれる長さは 0 になる。
 *
 * この状態の音声を標準コントロールに渡すと、**実際には鳴っているのに
 * コントロールの中に「エラー」と表示される**（iPhone 実機で確認）。
 * あの文字は OS が描いているので、こちら側のイベント処理では消せない。
 * 「再生できているのにエラーと出る」のは、録音アプリとしては信頼を損なう。
 *
 * 長さは会議レコード（壁時計で計った値）に記録してある。自分で描けば
 * 正しい長さを出せるうえ、打刻から飛んで聞き直すという使い方にも
 * 標準コントロールより都合がよい（速度変更・10 秒送りを置ける）。
 *
 * ## 失敗の扱い
 *
 * error が上がっても再生を止めない。iOS では先読みの打ち切りやパートの
 * 切り替えで error が上がることがあり、それでも音は出る。
 * 「鳴っているのに再生できません」と出すのが最悪なので、
 * 失敗は onFailure で親へ知らせるだけにして、直す手段（変換）は親が出す。
 */

import { useEffect, useRef, useState, type RefObject } from 'react'
import { formatDuration } from '../../core/format'
import { createLogger } from '../../core/logger'
import { Icon } from './Icon'

const log = createLogger('playback')

/** 早送り・巻き戻しの幅 (秒)。聞き直しの単位として扱いやすい長さ。 */
const SKIP_S = 10

/** 選べる再生速度。会議の聞き直しでは 1.5 倍までがよく使われる。 */
const RATES = [1, 1.25, 1.5, 2] as const

export interface PlaybackFailure {
  /** MediaError.code（2=通信, 3=デコード, 4=形式非対応）。 */
  code: number
  message: string
}

export interface AudioPlayerProps {
  src: string
  /**
   * 記録上の長さ (ms)。
   *
   * コンテナに長さを持たない音声（MediaRecorder の出力）では、
   * audio.duration が Infinity や NaN になる。そのときに使う。
   */
  knownDurationMs: number
  /**
   * 親から命令的に操作するための参照（打刻からの頭出しに使う）。
   *
   * 要素をこの部品が持つので、親の ref には実体を写して渡す。
   */
  audioRef?: RefObject<HTMLAudioElement | null>
  /** 再生に失敗したとき（と、その状態から回復したとき）に呼ばれる。 */
  onFailure?: (failure: PlaybackFailure | null) => void
}

export function AudioPlayer({ src, knownDurationMs, audioRef, onFailure }: AudioPlayerProps) {
  const elementRef = useRef<HTMLAudioElement | null>(null)
  /** つまみを操作している間は timeupdate で位置を上書きしない。 */
  const draggingRef = useRef(false)
  /** 失敗の通知は「変わったときだけ」出す（毎フレーム呼ばない）。 */
  const failureRef = useRef<PlaybackFailure | null>(null)
  /**
   * この音声が一度でも鳴ったか。
   *
   * 鳴った後に上がる error は利用者に見せない。iOS では先読みの打ち切りや
   * 末尾の読み込みで error が上がるが、聞くには何の支障も無い。
   * それを「問題が報告されました」と出すのは、標準コントロールが
   * 「エラー」と描くのを自前で再現しているのと変わらない。
   */
  const everPlayedRef = useRef(false)

  const [playing, setPlaying] = useState(false)
  const [positionS, setPositionS] = useState(0)
  /** 音声自身が申告した長さ。信用できるとき（有限かつ正）だけ入る。 */
  const [nativeDurationS, setNativeDurationS] = useState(0)
  const [rate, setRate] = useState<number>(1)

  const knownS = knownDurationMs > 0 ? knownDurationMs / 1000 : 0
  const durationS = nativeDurationS > 0 ? nativeDurationS : knownS
  const seekable = durationS > 0

  /*
   * 失敗の通知。
   *
   * onFailure を依存に入れずに済むよう ref に最新を持たせる。
   * 親が毎描画で新しい関数を渡してもリスナを張り替えない。
   */
  const notifyRef = useRef(onFailure)
  notifyRef.current = onFailure

  const setFailure = (next: PlaybackFailure | null) => {
    const prev = failureRef.current
    if (prev?.code === next?.code) return
    failureRef.current = next
    notifyRef.current?.(next)
  }

  // 音声要素のイベントを購読する。要素は差し替わらないので 1 回だけ張る。
  useEffect(() => {
    const audio = elementRef.current
    if (!audio) return

    const readDuration = () => {
      const value = audio.duration
      setNativeDurationS(Number.isFinite(value) && value > 0 ? value : 0)
    }
    const onTime = () => {
      if (!draggingRef.current) setPositionS(audio.currentTime)
    }
    const onPlay = () => setPlaying(true)
    const onPause = () => setPlaying(false)
    const onEnded = () => setPlaying(false)
    const onPlaying = () => {
      everPlayedRef.current = true
      setPlaying(true)
      readDuration()
      setFailure(null)
    }
    const onOk = () => {
      readDuration()
      setFailure(null)
    }
    const onError = () => {
      const code = audio.error?.code ?? 0
      /*
       * 中断（MEDIA_ERR_ABORTED = 1）は失敗ではない。
       * パートの切り替えや先読みの打ち切りで上がる。
       */
      if (!code || code === 1) return

      const played = everPlayedRef.current || audio.currentTime > 0
      log.warn('音声の読み込みでエラーが上がりました', {
        code,
        message: audio.error?.message,
        // 鳴っていたかどうかで、本当に再生できないのかを見分けられる
        played,
        currentTime: audio.currentTime,
      })
      // 一度鳴っている音声なら、利用者に伝えることは何も無い（記録だけ残す）
      if (played) return
      setFailure({ code, message: audio.error?.message ?? '' })
    }

    audio.addEventListener('timeupdate', onTime)
    audio.addEventListener('durationchange', readDuration)
    audio.addEventListener('loadedmetadata', onOk)
    audio.addEventListener('canplay', onOk)
    audio.addEventListener('playing', onPlaying)
    audio.addEventListener('play', onPlay)
    audio.addEventListener('pause', onPause)
    audio.addEventListener('ended', onEnded)
    audio.addEventListener('error', onError)

    return () => {
      audio.removeEventListener('timeupdate', onTime)
      audio.removeEventListener('durationchange', readDuration)
      audio.removeEventListener('loadedmetadata', onOk)
      audio.removeEventListener('canplay', onOk)
      audio.removeEventListener('playing', onPlaying)
      audio.removeEventListener('play', onPlay)
      audio.removeEventListener('pause', onPause)
      audio.removeEventListener('ended', onEnded)
      audio.removeEventListener('error', onError)
    }
  }, [])

  /*
   * 音声が差し替わったら表示を初期に戻す。
   *
   * 残したままにすると、別のパートへ切り替えた直後に前の位置と長さが
   * 表示され、つまみが実際とずれた場所を指す。
   */
  useEffect(() => {
    setPositionS(0)
    setNativeDurationS(0)
    setPlaying(false)
    setFailure(null)
    draggingRef.current = false
    everPlayedRef.current = false
  }, [src])

  /*
   * 再生速度。読み込みのたびに既定へ戻る実装があるため
   * defaultPlaybackRate も併せて設定する。
   */
  useEffect(() => {
    const audio = elementRef.current
    if (!audio) return
    audio.defaultPlaybackRate = rate
    audio.playbackRate = rate
  }, [rate, src])

  const togglePlay = () => {
    const audio = elementRef.current
    if (!audio) return
    if (audio.paused || audio.ended) {
      void audio.play().catch((err: unknown) => {
        // iOS では操作直後以外の再生は拒否される。押した直後なので通常は通る
        log.warn('再生を開始できませんでした', err)
      })
    } else {
      audio.pause()
    }
  }

  const skip = (deltaS: number) => {
    const audio = elementRef.current
    if (!audio) return
    const limit = durationS > 0 ? durationS : Number.POSITIVE_INFINITY
    const next = Math.min(limit, Math.max(0, audio.currentTime + deltaS))
    audio.currentTime = next
    setPositionS(next)
  }

  const seekTo = (seconds: number) => {
    const audio = elementRef.current
    setPositionS(seconds)
    if (audio) audio.currentTime = seconds
  }

  return (
    <div className="player">
      {/*
        controls を付けない。長さを持たない音声で「エラー」と描かれるのを避ける。
        preload は metadata に留める（会議 1 本ぶんを先読みさせない）。
        playsInline は iOS で全画面に遷移させないため。
      */}
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <audio
        ref={(el) => {
          elementRef.current = el
          if (audioRef) audioRef.current = el
        }}
        src={src}
        preload="metadata"
        playsInline
      />

      <div className="player__transport">
        <button
          type="button"
          className="icon-btn player__skip"
          aria-label={`${SKIP_S} 秒戻る`}
          onClick={() => skip(-SKIP_S)}
        >
          <Icon name="chevronLeft" />
          <span className="player__skip-label">{SKIP_S}</span>
        </button>

        <button
          type="button"
          className="player__play"
          aria-label={playing ? '一時停止' : '再生'}
          onClick={togglePlay}
        >
          <Icon name={playing ? 'pause' : 'play'} style={{ width: 22, height: 22 }} />
        </button>

        <button
          type="button"
          className="icon-btn player__skip"
          aria-label={`${SKIP_S} 秒進む`}
          onClick={() => skip(SKIP_S)}
        >
          <span className="player__skip-label">{SKIP_S}</span>
          <Icon name="chevronRight" />
        </button>

        <div className="player__time mono">
          {formatDuration(positionS * 1000)}
          <span className="text-subtle">
            {' / '}
            {seekable ? formatDuration(durationS * 1000) : '--:--'}
          </span>
        </div>
      </div>

      <input
        className="player__seek"
        type="range"
        min={0}
        max={seekable ? durationS : 1}
        step={0.1}
        value={Math.min(positionS, seekable ? durationS : 1)}
        disabled={!seekable}
        aria-label="再生位置"
        aria-valuetext={formatDuration(positionS * 1000)}
        onChange={(ev) => seekTo(Number(ev.target.value))}
        onPointerDown={() => {
          draggingRef.current = true
        }}
        onPointerUp={() => {
          draggingRef.current = false
        }}
        onPointerCancel={() => {
          draggingRef.current = false
        }}
        /*
         * 掴んだままの状態を残さない。
         *
         * pointerup を取りこぼすと（指が要素の外で離れた場合など）、
         * timeupdate による位置の更新が止まったままになり、
         * 鳴っているのにつまみが動かなくなる。
         */
        onBlur={() => {
          draggingRef.current = false
        }}
        onKeyDown={() => {
          draggingRef.current = false
        }}
      />

      <div className="player__rates">
        <span className="text-xs text-subtle">速度</span>
        {RATES.map((value) => (
          <button
            key={value}
            type="button"
            className="player__rate"
            aria-pressed={value === rate}
            onClick={() => setRate(value)}
          >
            {value}x
          </button>
        ))}
      </div>
    </div>
  )
}
