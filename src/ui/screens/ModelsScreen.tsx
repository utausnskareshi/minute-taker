/**
 * 文字起こしモデルの管理。
 *
 * この画面が背負っているのは「オフラインで使える状態か」を
 * 一目で分かるようにすること。モデルは数十〜数百MBあり、
 * 会議の直前に落とし始めるようでは間に合わない。
 *
 * 通信するのはこの画面だけ（モデルの取得）。文字起こし自体は
 * 保管庫から読むだけで、一度も外部へ出ない。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { loadLastBenchmark, type BenchmarkResult } from '../../capabilities/benchmark'
import { collectCapabilities, type Capabilities } from '../../capabilities/detect'
import { formatBytes } from '../../core/format'
import {
  checkSpeakerModel,
  removeSpeakerModel,
  speakerBytes,
  SPEAKER_LABEL,
  SPEAKER_REPO,
  type SpeakerReadiness,
} from '../../diarize/catalog'
import { isDiarizingStatus, diarizeStore } from '../../diarize/DiarizeController'
import { MODELS, bytesFor, findModel, type ModelId, type ModelSpec } from '../../models/catalog'
import { importModelFiles, requiredFileNames } from '../../models/import'
import {
  checkEngine,
  checkReadiness,
  removeModel,
  requiredBytes,
  type EngineState,
  type Readiness,
} from '../../models/prepare'
import { checkCapacity, recommendModel } from '../../models/recommend'
import { resolveBackend, type BackendChoice } from '../../models/runtime'
import { clearAllModels, listFiles, partialBytes } from '../../models/store'
import { swStore } from '../../pwa/register'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { isTranscribingStatus, transcribeStore } from '../../transcribe/TranscribeController'
import { refreshStorageInfo, settingsStore, updateSettings } from '../../state/app'
import {
  cancelPreparation,
  dismissPrepareResult,
  prepareStore,
  startPreparation,
  startSpeakerPreparation,
} from '../../state/models'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { Badge, Button, Card, Progress, SectionTitle, SettingRow } from '../components/common'
import { Icon } from '../components/Icon'
import { ConfirmSheet, Sheet } from '../components/Sheet'
import { navigate } from '../hooks/useRoute'

interface Usage {
  files: number
  bytes: number
  partial: number
}

export function ModelsScreen() {
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const [bench, setBench] = useState<BenchmarkResult | null>(null)
  const [readiness, setReadiness] = useState<Partial<Record<ModelId, Readiness>>>({})
  const [engine, setEngine] = useState<EngineState | null>(null)
  const [speaker, setSpeaker] = useState<SpeakerReadiness | null>(null)
  const [confirmRemoveSpeaker, setConfirmRemoveSpeaker] = useState(false)
  const [speakerBusy, setSpeakerBusy] = useState(false)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<ModelSpec | null>(null)
  const [confirmWipe, setConfirmWipe] = useState(false)
  /** 全削除の実行中。確認シートの確定ボタンを押せなくする。 */
  const [wiping, setWiping] = useState(false)
  const [busyId, setBusyId] = useState<ModelId | null>(null)
  const [importTarget, setImportTarget] = useState<ModelSpec | null>(null)
  const [fileNames, setFileNames] = useState<string[]>([])

  const inputRef = useRef<HTMLInputElement>(null)

  const prepare = useStore(prepareStore)
  // 文字起こし中はモデルを消せない。購読しないと終わっても解除されない
  const transcribe = useStore(transcribeStore)
  const diarize = useStore(diarizeStore)
  const sw = useStore(swStore)
  const recording = useStore(recordingStore)
  const settings = useStore(settingsStore).settings

  const isRecording = isActiveRecorderState(recording.state)

  useEffect(() => {
    collectCapabilities()
      .then(setCaps)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
    void loadLastBenchmark().then(setBench)
  }, [])

  const backend: BackendChoice | null = caps ? resolveBackend(caps) : null

  /** 保管状況を読み直す。準備の完了後と削除後に呼ぶ。 */
  const refresh = useCallback(async () => {
    if (!backend) return
    try {
      const entries: Partial<Record<ModelId, Readiness>> = {}
      for (const spec of MODELS) {
        entries[spec.id] = await checkReadiness(spec, backend.precision)
      }
      const [files, partial, engineState, speakerState] = await Promise.all([
        listFiles(),
        partialBytes(),
        checkEngine(),
        checkSpeakerModel(),
      ])
      setReadiness(entries)
      setEngine(engineState)
      setSpeaker(speakerState)
      setUsage({
        files: files.length,
        bytes: files.reduce((sum, f) => sum + f.bytes, 0),
        partial,
      })
      /*
       * **空き容量も取り直す。** caps は mount で 1 回しか取っていなかったので、
       * ダウンロード前の容量判定（checkCapacity）が「画面を開いた時点」の
       * 空きで計算されていた。base を入れたあとに small を押しても
       * 「空き容量が足りない可能性があります」が出ず、途中まで落としてから
       * 容量エラーで失敗する。警告は押す前に気付かせるためのものなので、
       * 2 つ目以降で効かないのでは意味が無い。
       * memo は 30 秒で切れるだけなので fresh を指定する。
       */
      setCaps(await collectCapabilities({ fresh: true }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [backend?.precision])

  useEffect(() => {
    void refresh()
  }, [refresh, prepare.finishedAt])

  /*
   * 画面を離れるときに結果表示を片付ける。
   *
   * 残したままにすると、次にこの画面を開いたときに前回の失敗や中断の
   * 案内がいきなり出る。何もしていないのに警告が出ている状態になり、
   * いま起きたことなのか判断できない。実行中は消さない。
   */
  useEffect(() => () => dismissPrepareResult(), [])

  if (error) {
    return (
      <Card variant="danger">
        <div className="card__title">モデルの状態を読めませんでした</div>
        <p className="text-sm">{error}</p>
      </Card>
    )
  }

  if (!caps || !backend) {
    return (
      <Card>
        <div className="row">
          <span className="spinner" />
          <span className="text-sm text-muted">端末の情報を調べています…</span>
        </div>
      </Card>
    )
  }

  const recommendation = recommendModel(caps, bench, backend)
  /**
   * 明示的に選ばれているモデル。無ければ null。
   *
   * 「使用中」と表示するのはこれだけ。推奨をそのまま使用中として
   * 見せると、まだ何も入っていないのに使えるように読めてしまう。
   */
  const explicitId = findModel(settings.transcribeModelId)?.id ?? null
  const running = prepare.status === 'running'
  /*
   * 文字起こしの実行中はモデルを消させない。
   *
   * 実行中のものは読み込み済みなのでその回は完走するが、次に実行すると
   * 「準備が完了していません」になる。利用者からは、何もしていないのに
   * 使えなくなったように見える。
   */
  const transcribing = isTranscribingStatus(transcribe.status)
  /**
   * 話者識別の実行中か。
   *
   * 実行中に話者モデルを消すと、次の発言の特徴を取る段で読み込みに失敗する。
   * 文字起こし中にモデルを消せないのと同じ理由。
   */
  const diarizing = isDiarizingStatus(diarize.status)

  const handlePrepare = (spec: ModelSpec) => {
    const capacity = checkCapacity(caps, requiredBytes(spec, backend.precision))
    if (!capacity.enough && capacity.message) showToast(capacity.message, 'warn')
    void startPreparation(spec, backend.precision)
  }

  const handleSelect = async (spec: ModelSpec) => {
    try {
      await updateSettings({ transcribeModelId: spec.id })
      showToast(`${spec.label} を使います`, 'success')
    } catch (err) {
      showError(err, '設定を保存できませんでした')
    }
  }

  const handleRemove = async (spec: ModelSpec) => {
    setBusyId(spec.id)
    try {
      await removeModel(spec)
      /*
       * 削除したモデルが「使用中」だったら選択を外す。
       *
       * 残したままにすると、他にダウンロード済みのモデルがあっても
       * 消えたモデルを指し続ける。実行側にも回避策を入れてあるが、
       * 表示が「使用中」のまま残るのは紛らわしい。
       */
      if (settings.transcribeModelId === spec.id) {
        await updateSettings({ transcribeModelId: '' })
      }
      await refresh()
      await refreshStorageInfo()
      showToast(`${spec.label} を削除しました`, 'success')
    } catch (err) {
      showError(err, '削除できませんでした')
    } finally {
      setBusyId(null)
      setConfirmRemove(null)
    }
  }

  const handleWipe = async () => {
    // **最初の await より前に置く。** 後ろだと再描画が間に合わず連打を通す
    setWiping(true)
    try {
      await clearAllModels()
      if (settings.transcribeModelId) await updateSettings({ transcribeModelId: '' })
      await refresh()
      await refreshStorageInfo()
      showToast('モデルをすべて削除しました', 'success')
    } catch (err) {
      showError(err, '削除できませんでした')
    } finally {
      setWiping(false)
      setConfirmWipe(false)
    }
  }

  const handleRemoveSpeaker = async () => {
    setSpeakerBusy(true)
    try {
      await removeSpeakerModel()
      await refresh()
      await refreshStorageInfo()
      showToast(`${SPEAKER_LABEL}を削除しました`, 'success')
    } catch (err) {
      showError(err, '削除できませんでした')
    } finally {
      setSpeakerBusy(false)
      setConfirmRemoveSpeaker(false)
    }
  }

  /**
   * ファイルからの取り込みは、まず「何を用意すればよいか」を見せる。
   * いきなりファイル選択を開いても、どのファイルが必要か分からない。
   */
  const openImport = async (spec: ModelSpec) => {
    setImportTarget(spec)
    setFileNames(await requiredFileNames(spec, backend.precision))
  }

  const handleImportFiles = async (files: File[]) => {
    const spec = importTarget
    setImportTarget(null)
    setFileNames([])
    if (!spec || files.length === 0) return

    setBusyId(spec.id)
    try {
      const result = await importModelFiles(files, spec)
      await refresh()
      await refreshStorageInfo()

      if (result.failed.length > 0) {
        showToast(
          `${result.stored.length} 件を取り込み、${result.failed.length} 件は受け付けませんでした（${result.failed[0]?.message ?? ''}）`,
          'warn',
        )
      } else if (result.stored.length === 0) {
        showToast('このモデルに必要なファイルが見つかりませんでした', 'warn')
      } else {
        showToast(`${result.stored.length} 件を取り込みました`, 'success')
      }
    } catch (err) {
      showError(err, '取り込みに失敗しました')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="stack stack--loose">
      {/* 何をする画面なのか */}
      <Card>
        <p className="text-sm text-muted">
          {'文字起こしはこの端末の中で行います。そのための AI モデルを、' +
            '使う前に一度だけダウンロードしておきます。'}
          <strong>一度入れればオフライン（機内モード）でも動きます。</strong>
        </p>
        <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
          通信するのはこの画面だけです。録音した音声が外部へ送られることはありません。
        </p>
      </Card>

      {/* この端末での実行方法 */}
      <div className="stack stack--tight">
        <SectionTitle>この端末での実行方法</SectionTitle>
        <Card variant="accent">
          <div className="row" style={{ gap: 10 }}>
            <Icon
              name="cpu"
              style={{ width: 20, height: 20, color: 'var(--accent)', flex: 'none' }}
            />
            <div style={{ minWidth: 0 }}>
              <div className="card__title" style={{ marginBottom: 2 }}>
                {backend.backend === 'webgpu' ? 'WebGPU（GPU）' : 'WASM（CPU）'}
                <span className="text-xs text-muted"> ／ {backend.precision}</span>
              </div>
              <p className="text-sm text-muted">{backend.reason}</p>
              {backend.webgpuSkipped ? (
                <p className="text-xs text-subtle" style={{ marginTop: 4 }}>
                  {backend.webgpuSkipped}
                </p>
              ) : null}
            </div>
          </div>

          {/* マルチスレッドの前提が欠けている場合だけ案内する */}
          {backend.backend === 'wasm' && !caps.compute.wasm.threads ? (
            <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
              設定の「クロスオリジン分離」を有効にすると複数コアを使えるようになり、
              CPU 実行が速くなります（現在: {sw.crossOriginIsolated ? '分離済み' : '未分離'}）。
            </p>
          ) : null}

          {/*
            推論エンジンを独立して見せる。モデルとは別に必要で、かつ
            モデル間で共通なので「1 つめだけ余分にかかる」ことを示さないと、
            表示サイズと実際の通信量が食い違って見える。
          */}
          <div className="row row--between" style={{ marginTop: 10 }}>
            <span className="text-sm text-muted">
              推論エンジン
              {engine && engine.bytes > 0 ? (
                <span className="text-xs text-subtle"> ／ {formatBytes(engine.bytes)}</span>
              ) : null}
            </span>
            {engine === null ? (
              <span className="text-xs text-subtle">確認中…</span>
            ) : engine.ready ? (
              <Badge variant="ok">準備済み</Badge>
            ) : (
              <Badge>未取得</Badge>
            )}
          </div>
          {engine && !engine.ready ? (
            <p className="text-xs text-subtle" style={{ marginTop: 4 }}>
              モデルとは別に必要です。どのモデルを選んでも共通なので、取得は一度だけです。
            </p>
          ) : null}
        </Card>
      </div>

      {/* 推奨 */}
      <div className="stack stack--tight">
        <SectionTitle>推奨</SectionTitle>
        <Card>
          <div className="row row--between" style={{ gap: 10 }}>
            <div style={{ minWidth: 0 }}>
              <div className="card__title" style={{ marginBottom: 2 }}>
                {findModel(recommendation.modelId)?.label ?? recommendation.modelId}
              </div>
              <p className="text-sm text-muted">{recommendation.reason}</p>
            </div>
            {recommendation.fromBenchmark ? <Badge variant="ok">実測に基づく</Badge> : null}
          </div>

          {/*
            量子化（q8）で動く端末では、日本語の精度がモデルの大きさで決まる。
            iPhone は必ずこの経路になる（runtime.ts が Safari を WASM ＋ q8 に固定）。
            速さだけで小さいモデルを選ぶと「合っているのに読めない」文字起こしになるため、
            そのことを選ぶ前に伝える。
          */}
          {backend.precision === 'q8' && recommendation.modelId !== 'whisper-small' ? (
            <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
              {'この端末は重みを int8 に圧縮して実行します。処理は速くなりますが、' +
                '日本語は英語より精度が落ちやすく、短い言葉や固有名詞を取り違えます。' +
                '容量と待ち時間に余裕があれば'}
              <strong>「small（精度重視）」</strong>
              {'を選ぶと、はっきり読める水準になります。'}
            </p>
          ) : null}

          {!recommendation.fromBenchmark ? (
            <>
              <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
                {'これは端末の機能から推定した目安です。端末診断で性能を実測すると、' +
                  'この端末に合った推奨に切り替わります。'}
              </p>
              <Button
                size="sm"
                icon="activity"
                block
                style={{ marginTop: 8 }}
                onClick={() => navigate({ name: 'diagnostics' })}
              >
                端末診断で性能を測る
              </Button>
            </>
          ) : null}
        </Card>
      </div>

      {/* 進行中の準備 */}
      {running && prepare.progress ? (
        <Card variant="accent">
          <div className="row row--between">
            <div className="card__title">準備中</div>
            <span className="text-xs mono">
              {Math.round(prepare.progress.ratio * 100)}%
            </span>
          </div>
          <Progress value={prepare.progress.ratio} />
          <p className="text-xs text-muted" style={{ marginTop: 6 }}>
            {prepare.progress.label}（{prepare.progress.fileIndex}/{prepare.progress.fileCount}）
            ／ {formatBytes(prepare.progress.loadedBytes)} / {formatBytes(prepare.progress.totalBytes)}
          </p>
          <p className="text-xs text-subtle" style={{ marginTop: 4 }}>
            他の画面へ移っても続きます。中断しても、次回は続きから始まります。
          </p>
          <Button
            size="sm"
            variant="ghost"
            block
            style={{ marginTop: 8 }}
            onClick={() => cancelPreparation()}
          >
            中断する
          </Button>
        </Card>
      ) : null}

      {prepare.status === 'error' && prepare.error ? (
        <Card variant="danger">
          <div className="card__title">準備に失敗しました</div>
          <p className="text-sm">{prepare.error}</p>
          {/*
            「通信を確認して再試行」と決め打ちで書かない。
            見つからない・容量不足など、やり直しでは直らない失敗もあり、
            その場合は誤った案内になる。上の本文が原因を述べているので、
            ここは共通して言えることだけにする。
          */}
          <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
            途中まで取得したぶんは残っています。原因を取り除いてからやり直すと、続きから始まります。
          </p>
        </Card>
      ) : null}

      {prepare.status === 'aborted' ? (
        <Card variant="warn">
          <div className="card__title">準備を中断しました</div>
          {prepare.note ? <p className="text-sm">{prepare.note}</p> : null}
          <p className="text-sm">途中まで取得したぶんは残っています。次回は続きから始まります。</p>
        </Card>
      ) : null}

      {/* モデル一覧 */}
      <div className="stack stack--tight">
        <SectionTitle>モデル</SectionTitle>
        {MODELS.map((spec) => {
          const state = readiness[spec.id]
          const selected = spec.id === explicitId
          const isBusy = busyId === spec.id
          const preparingThis = running && prepare.modelId === spec.id

          return (
            <Card key={spec.id} variant={selected ? 'accent' : undefined}>
              <div className="row row--between" style={{ gap: 10 }}>
                <div style={{ minWidth: 0 }}>
                  <div className="card__title" style={{ marginBottom: 2 }}>
                    {spec.label}
                    {selected ? (
                      <span className="text-xs" style={{ color: 'var(--accent)' }}>
                        {' '}
                        使用中
                      </span>
                    ) : null}
                  </div>
                  <p className="text-xs text-muted">
                    {spec.params} ／ {formatBytes(bytesFor(spec, backend.precision))}
                    {spec.id === recommendation.modelId ? ' ／ 推奨' : ''}
                  </p>
                </div>
                {state?.ready ? (
                  <Badge variant="ok">準備済み</Badge>
                ) : state?.partiallyDownloaded ? (
                  <Badge variant="warn">途中まで</Badge>
                ) : (
                  <Badge>未取得</Badge>
                )}
              </div>

              <p className="text-sm text-muted" style={{ marginTop: 6 }}>
                {spec.note}
              </p>

              {state && !state.ready && state.presentBytes > 0 ? (
                <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                  {formatBytes(state.presentBytes)} / {formatBytes(state.totalBytes)} まで取得済み
                </p>
              ) : null}

              <div className="row" style={{ gap: 8, marginTop: 10 }}>
                {state?.ready ? (
                  <>
                    {!selected ? (
                      <Button
                        size="sm"
                        variant="primary"
                        icon="check"
                        style={{ flex: 1 }}
                        onClick={() => void handleSelect(spec)}
                      >
                        使う
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="trash"
                      busy={isBusy}
                      disabled={transcribing}
                      style={{ flex: selected ? 1 : 'none' }}
                      onClick={() => setConfirmRemove(spec)}
                    >
                      削除
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="primary"
                      icon="download"
                      style={{ flex: 1 }}
                      busy={preparingThis}
                      disabled={running || isRecording || isBusy}
                      onClick={() => handlePrepare(spec)}
                    >
                      {state?.partiallyDownloaded ? '続きから取得' : 'ダウンロード'}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="import"
                      busy={isBusy}
                      disabled={running}
                      onClick={() => void openImport(spec)}
                    >
                      ファイルから
                    </Button>
                  </>
                )}
              </div>

              {isRecording && !state?.ready ? (
                <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                  録音中はダウンロードできません。録音を落とさないためです。
                </p>
              ) : null}
            </Card>
          )
        })}
      </div>

      {/* 話者モデル */}
      <div className="stack stack--tight">
        <SectionTitle>話者の聞き分け</SectionTitle>
        <Card>
          <div className="row row--between" style={{ gap: 10 }}>
            <div style={{ minWidth: 0 }}>
              <div className="card__title" style={{ marginBottom: 2 }}>
                {SPEAKER_LABEL}
              </div>
              <p className="text-xs text-muted">{formatBytes(speakerBytes())}</p>
            </div>
            {speaker?.ready ? (
              <Badge variant="ok">準備済み</Badge>
            ) : speaker && speaker.presentBytes > 0 ? (
              <Badge variant="warn">途中まで</Badge>
            ) : (
              <Badge>未取得</Badge>
            )}
          </div>

          <p className="text-sm text-muted" style={{ marginTop: 6 }}>
            {'「誰が話したか」を声から判断します。文字起こしとは別のモデルで、' +
              '入れなくても文字起こしは使えます。'}
          </p>
          {/*
            表示義務のあるライセンス（CC-BY-4.0）なので、配布元を画面にも出す。
            third-party-notices.txt にも記載している。
          */}
          <p className="text-xs text-subtle mono truncate" style={{ marginTop: 4 }}>
            {SPEAKER_REPO}（CC-BY-4.0）
          </p>

          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            {speaker?.ready ? (
              <Button
                size="sm"
                variant="ghost"
                icon="trash"
                block
                busy={speakerBusy}
                disabled={diarizing}
                onClick={() => setConfirmRemoveSpeaker(true)}
              >
                削除
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                icon="download"
                block
                busy={running && prepare.kind === 'speaker'}
                disabled={running || isRecording || speakerBusy}
                onClick={() => void startSpeakerPreparation()}
              >
                {speaker && speaker.presentBytes > 0 ? '続きから取得' : 'ダウンロード'}
              </Button>
            )}
          </div>

          {diarizing ? (
            <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
              話者識別の実行中は削除できません。
            </p>
          ) : isRecording && !speaker?.ready ? (
            <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
              録音中はダウンロードできません。録音を落とさないためです。
            </p>
          ) : null}
        </Card>
      </div>

      {/* 使用容量 */}
      <div className="stack stack--tight">
        <SectionTitle>使用容量</SectionTitle>
        <Card>
          <SettingRow
            title="保管しているモデル"
            description={
              usage
                ? `${usage.files} ファイル ／ ${formatBytes(usage.bytes)}${
                    usage.partial > 0 ? `（取得途中 ${formatBytes(usage.partial)}）` : ''
                  }`
                : '確認中…'
            }
          />
          {/*
            話者識別中も止める。ここは保管庫を丸ごと空にするので、
            **話者モデルも一緒に消える**。すぐ上の話者モデル専用の削除は
            diarizing で守っているのに、こちらだけ抜けていた。
          */}
          <Button
            size="sm"
            variant="ghost"
            icon="trash"
            block
            /*
              **取得途中のデータだけが残っている状態でも押せるようにする。**
              usage.files === 0 だけを見ていたので、ダウンロードを途中で止めると
              画面には「（取得途中 16 MB）」と出るのに削除は灰色、という状態に
              なっていた。PARTIAL_CACHE を消すのは clearAllModels だけで、
              設定の「すべてのデータを削除」はモデルを触らない（すぐ下にそう書いてある）。
              ダウンロードを完走させるかブラウザのサイトデータを消すまで、
              表示されている容量を手放せなかった。
            */
            disabled={
              running ||
              transcribing ||
              diarizing ||
              !usage ||
              (usage.files === 0 && usage.partial === 0)
            }
            style={{ marginTop: 8 }}
            onClick={() => setConfirmWipe(true)}
          >
            モデルをすべて削除
          </Button>
          {transcribing || diarizing ? (
            <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
              {transcribing ? '文字起こし' : '話者識別'}の実行中はモデルを削除できません。
            </p>
          ) : null}
          <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
            {'設定の「すべてのデータを削除」では、モデルは消えません' +
              '（もう一度ダウンロードする手間を避けるためです）。'}
          </p>
        </Card>
      </div>

      {/* ファイルからの取り込み用。画面には出さない */}
      <input
        ref={inputRef}
        type="file"
        multiple
        accept=".onnx,.json,.wasm,.js,.txt"
        hidden
        onChange={(ev) => {
          const files = Array.from(ev.target.files ?? [])
          // 同じファイルを選び直せるように値を消す
          ev.target.value = ''
          void handleImportFiles(files)
        }}
      />

      <Sheet
        open={importTarget !== null}
        title="ファイルから取り込む"
        onClose={() => {
          setImportTarget(null)
          setFileNames([])
        }}
      >
        <div className="stack stack--tight">
          <p className="text-sm text-muted">
            {'端末を一度も通信させずに用意する経路です。PC で下記のファイルを' +
              'ダウンロードして端末へ転送し、ここから選んでください。'}
          </p>
          <p className="text-xs text-subtle">
            配布元:{' '}
            <span className="mono">
              huggingface.co/{importTarget?.repo}
            </span>{' '}
            の「Files」から。推論エンジンは onnxruntime-web の配布物に含まれます。
          </p>

          <div className="stack stack--tight" style={{ marginTop: 4 }}>
            <div className="text-xs text-muted">必要なファイル</div>
            {fileNames.map((name) => (
              <div key={name} className="mono text-xs">
                {name}
              </div>
            ))}
          </div>

          <p className="text-xs text-subtle">
            {'ファイル名とサイズが一致しないものは受け付けません' +
              '（途中で切れた転送や別モデルの混入を防ぐため）。'}
          </p>

          <Button
            variant="primary"
            icon="import"
            block
            style={{ marginTop: 4 }}
            onClick={() => inputRef.current?.click()}
          >
            ファイルを選ぶ
          </Button>
        </div>
      </Sheet>

      <ConfirmSheet
        open={confirmRemove !== null}
        title={`${confirmRemove?.label ?? ''}を削除しますか？`}
        message="このモデルのファイルを端末から削除します。もう一度使うには、またダウンロードが必要です。文字起こし済みの結果は消えません。"
        confirmLabel="削除する"
        danger
        busy={busyId !== null}
        onConfirm={() => {
          if (confirmRemove) void handleRemove(confirmRemove)
        }}
        onCancel={() => setConfirmRemove(null)}
      />

      <ConfirmSheet
        open={confirmRemoveSpeaker}
        title={`${SPEAKER_LABEL}を削除しますか？`}
        message="声を聞き分けるためのファイルを端末から削除します。もう一度使うには、またダウンロードが必要です。すでに割り当てた話者は消えません。"
        confirmLabel="削除する"
        danger
        busy={speakerBusy}
        onConfirm={() => void handleRemoveSpeaker()}
        onCancel={() => setConfirmRemoveSpeaker(false)}
      />

      <ConfirmSheet
        open={confirmWipe}
        title="モデルをすべて削除しますか？"
        message="保管しているすべてのモデルと推論エンジンを削除します。文字起こしを使うには、またダウンロードが必要です。"
        confirmLabel="すべて削除する"
        danger
        busy={wiping}
        onConfirm={() => void handleWipe()}
        onCancel={() => setConfirmWipe(false)}
      />
    </div>
  )
}
