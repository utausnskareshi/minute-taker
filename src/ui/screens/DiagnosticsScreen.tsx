/**
 * 端末診断。
 *
 * Phase 0 の主目的の画面。実機での事実を集めて、
 * Phase 2（文字起こし）と Phase 3（話者分離）の設計判断に使う。
 *
 * 診断結果は JSON でコピー・共有できる。
 * スクリーンショットより正確に開発側へ渡せる。
 */

import { useEffect, useState } from 'react'
import { formatBytes, formatDateTime } from '../../core/format'
import { collectCapabilities, type Capabilities } from '../../capabilities/detect'
import { pickRecordingFormat } from '../../audio/formats'
import {
  loadLastBenchmark,
  runBenchmark,
  saveBenchmark,
  type BenchmarkResult,
} from '../../capabilities/benchmark'
import { copyText, shareFiles } from '../../export/share'
import { requestPersistence } from '../../storage/quota'
import { refreshStorageInfo } from '../../state/app'
import { swStore } from '../../pwa/register'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { isTranscribingStatus, transcribeStore } from '../../transcribe/TranscribeController'
import { diarizeStore, isDiarizingStatus } from '../../diarize/DiarizeController'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import { Badge, Button, Card, SectionTitle } from '../components/common'
import { Icon } from '../components/Icon'

function yesNo(value: boolean | null | undefined): React.ReactNode {
  if (value === null || value === undefined) return <span className="text-subtle">不明</span>
  return value ? (
    <span style={{ color: 'var(--ok)' }}>対応</span>
  ) : (
    <span style={{ color: 'var(--danger)' }}>非対応</span>
  )
}

function Rows({ rows }: { rows: [string, React.ReactNode][] }) {
  return (
    <table className="diag-table">
      <tbody>
        {rows.map(([label, value]) => (
          <tr key={label}>
            <th scope="row">{label}</th>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function DiagnosticsScreen() {
  const [caps, setCaps] = useState<Capabilities | null>(null)
  const [bench, setBench] = useState<BenchmarkResult | null>(null)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sw = useStore(swStore)

  /*
   * 購読は 3 つとも **無条件に** 行う。
   *
   * 三項演算子の中で useStore を呼ぶと、条件によって呼ばれる数が変わり
   * Hooks の順序が壊れて画面ごと落ちる（実際に落とした）。
   */
  const recording = useStore(recordingStore)
  const transcribe = useStore(transcribeStore)
  const diarize = useStore(diarizeStore)

  /**
   * 計測を止める理由。無ければ null。
   *
   * 計測は数秒間 CPU と GPU を全力で回すうえ、結果が保存されて以後の
   * モデル推奨に使われる。走っている処理があるときに測ってはいけない。
   */
  const busyReason = isActiveRecorderState(recording.state)
    ? '録音中'
    : isTranscribingStatus(transcribe.status)
      ? '文字起こしの実行中'
      : isDiarizingStatus(diarize.status)
        ? '話者識別の実行中'
        : null

  useEffect(() => {
    // この画面は「いまの状態」を見せる場所なので、使い回しをせず必ず測り直す
    collectCapabilities({ fresh: true })
      .then(setCaps)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)))
  }, [])

  // 前回の計測結果があれば見せる。測り直さずに済むし、
  // モデルの推奨がこれを使っていることが分かる。
  useEffect(() => {
    void loadLastBenchmark().then((saved) => {
      if (saved) setBench((current) => current ?? saved)
    })
  }, [])

  const handleBenchmark = async () => {
    if (!caps) return

    /*
     * 録音中・文字起こし中・話者識別中は測らない。
     *
     * 理由が 2 つある。
     *
     *  1. **数秒間 CPU と GPU を全力で回す。** 録音中にそれをやると
     *     チャンクの書き込みが遅れる。モデルの取得・バックアップ・
     *     音声の自動削除はすべて録音中に禁じているのに、
     *     いちばん重いこの処理だけ素通りしていた
     *  2. **測った値が残り、以後のモデル推奨がそれに従う**
     *     （saveBenchmark → models/recommend.ts）。既に負荷がかかった状態で
     *     測ると実力より低い値が保存され、必要以上に小さいモデルを
     *     勧め続けることになる。しかも本人は理由に気付けない
     */
    if (busyReason) {
      showToast(`${busyReason}は計測できません。終わってからお試しください。`, 'warn')
      return
    }

    setRunning(true)
    try {
      const result = await runBenchmark(caps.compute.wasm.simd)
      setBench(result)
      // モデルの推奨がこの値を使う（src/models/recommend.ts）
      await saveBenchmark(result)
    } catch (err) {
      showError(err, 'ベンチマークに失敗しました')
    } finally {
      setRunning(false)
    }
  }

  const report = () =>
    JSON.stringify(
      {
        format: 'minute-taker/diagnostics',
        formatVersion: 1,
        capabilities: caps,
        benchmark: bench,
        serviceWorker: sw,
      },
      null,
      2,
    )

  const handleCopy = async () => {
    const ok = await copyText(report())
    showToast(ok ? '診断結果をコピーしました' : 'コピーできませんでした', ok ? 'success' : 'error')
  }

  const handleShare = async () => {
    const blob = new Blob([report()], { type: 'application/json;charset=utf-8' })
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')
    const result = await shareFiles([{ blob, fileName: `minute-taker-diagnostics-${stamp}.json` }], {
      title: 'Minute Taker 端末診断',
    })
    if (result.outcome === 'downloaded') showToast('端末に保存しました', 'success')
  }

  const handlePersist = async () => {
    const granted = await requestPersistence()
    await refreshStorageInfo()
    // 永続化の結果を反映させるため、使い回しではなく測り直す
    const updated = await collectCapabilities({ fresh: true })
    setCaps(updated)
    showToast(
      granted
        ? 'データの永続化が有効になりました'
        : '永続化は許可されませんでした。ホーム画面に追加すると通りやすくなります。',
      granted ? 'success' : 'warn',
    )
  }

  if (error) {
    return (
      <Card variant="danger">
        <div className="card__title">診断に失敗しました</div>
        <p className="text-sm">{error}</p>
      </Card>
    )
  }

  if (!caps) {
    return (
      <Card>
        <div className="row">
          <span className="spinner" />
          <span className="text-sm text-muted">端末の情報を調べています…</span>
        </div>
      </Card>
    )
  }

  const blockers: string[] = []
  if (!caps.context.secureContext) blockers.push('HTTPS でないためマイクが使えません')
  if (!caps.recording.mediaDevices) blockers.push('マイクの取得に対応していません')
  if (!caps.recording.mediaRecorder) blockers.push('録音（MediaRecorder）に対応していません')
  if (!caps.storage.indexedDB) blockers.push('IndexedDB が使えません（プライベートブラウズの可能性）')

  return (
    <div className="stack stack--loose">
      {/* 録音できるかどうかの結論を最初に出す */}
      {blockers.length > 0 ? (
        <Card variant="danger">
          <div className="card__title">この環境では録音できません</div>
          <ul className="stack stack--tight text-sm" style={{ marginTop: 4 }}>
            {blockers.map((b) => (
              <li key={b}>・{b}</li>
            ))}
          </ul>
        </Card>
      ) : (
        <Card variant="accent">
          <div className="row">
            <Icon name="check" style={{ width: 20, height: 20, color: 'var(--accent)', flex: 'none' }} />
            <div>
              <div className="card__title" style={{ marginBottom: 2 }}>
                録音に必要な機能はそろっています
              </div>
              {/*
                対応形式の先頭ではなく「実際に使う形式」を出す。
                録音できても再生できない形式は避けるため、両者は一致しない
                ことがある（iPhone は webm を録音できるが再生が安定しない）。
                ここが実態とずれていると、実機の調査で誤った前提を持つ。
              */}
              <p className="text-sm text-muted">
                形式: {pickRecordingFormat()?.mimeType || 'ブラウザ既定'}
              </p>
            </div>
          </div>
        </Card>
      )}

      {/* 性能 */}
      <div className="stack stack--tight">
        <SectionTitle>文字起こしの性能見込み</SectionTitle>

        {bench ? (
          <Card>
            <div className="tier" style={{ marginBottom: 12 }}>
              <div className={`tier__grade tier__grade--${bench.estimate.tier}`}>
                {bench.estimate.tier}
              </div>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700 }}>{bench.estimate.summary}</div>
                <div className="text-sm text-muted">
                  60 分の会議で約 {bench.estimate.minutesFor60minLow}〜
                  {bench.estimate.minutesFor60minHigh} 分
                </div>
              </div>
            </div>

            <Rows
              rows={[
                // いつ測った値かを出す。無いと「測り直すべきか」を判断できない
                ['計測日時', formatDateTime(bench.ranAt)],
                [
                  '想定バックエンド',
                  bench.estimate.backend === 'webgpu'
                    ? 'WebGPU（GPU 実行）'
                    : bench.estimate.backend === 'wasm-simd'
                      ? 'WASM SIMD（CPU 実行）'
                      : 'WASM（SIMD なし・低速）',
                ],
                [
                  'CPU 実測（JavaScript）',
                  bench.cpu ? `${bench.cpu.jsGflops.toFixed(2)} GFLOP/s` : '測定できませんでした',
                ],
                [
                  'CPU 推定（WASM SIMD 換算）',
                  bench.cpu ? `約 ${bench.cpu.estimatedWasmGflops.toFixed(1)} GFLOP/s` : '—',
                ],
                [
                  'GPU 実測（WebGPU）',
                  bench.gpu.gflops
                    ? `${bench.gpu.gflops.toFixed(1)} GFLOP/s`
                    : (bench.gpu.error ?? '利用できません'),
                ],
              ]}
            />

            <p className="text-sm text-muted" style={{ marginTop: 10 }}>
              {bench.estimate.advice}
            </p>
            <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
              これは行列積の実測値から外挿した<strong>概算</strong>
              {'です。実際の文字起こしにかかる時間は、会議の長さや話している割合でも変わります。' +
                '端末が熱いときや他のアプリが動いているときに測ると実力より低く出るので、' +
                '気になるときは測り直してください。'}
            </p>
            {/*
              測り直せるようにする。結果が出ると計測カードごと消えるため、
              **一度測ると二度と測り直せなかった**。悪条件で出た値がそのまま
              保存され、以後のモデル推奨をずっと支配する（本人は理由に気付けない）。
            */}
            <Button
              variant="ghost"
              icon="activity"
              block
              style={{ marginTop: 12 }}
              busy={running}
              disabled={busyReason !== null}
              onClick={() => void handleBenchmark()}
            >
              {running ? '計測中…' : '測り直す'}
            </Button>
            {busyReason ? (
              <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                {busyReason}
                は計測できません。端末の力を使い切るため、走っている処理の邪魔になり、
                結果も実力より低く出ます。
              </p>
            ) : null}
          </Card>
        ) : (
          <Card>
            <p className="text-sm text-muted" style={{ marginBottom: 10 }}>
              {'この端末で文字起こしがどのくらいの時間で終わるかを概算します。' +
                '数秒間 CPU と GPU を全力で回すので、端末が温かくなります。'}
            </p>
            <Button
              variant="primary"
              icon="activity"
              block
              busy={running}
              disabled={busyReason !== null}
              onClick={() => void handleBenchmark()}
            >
              {running ? '計測中…' : '性能を計測する'}
            </Button>
            {busyReason ? (
              <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                {busyReason}は計測できません。端末の力を使い切るため、
                走っている処理の邪魔になり、結果も実力より低く出ます。
              </p>
            ) : null}
          </Card>
        )}
      </div>

      {/* 実行環境 */}
      <div className="stack stack--tight">
        <SectionTitle>実行環境</SectionTitle>
        <Card>
          <Rows
            rows={[
              ['アプリ版', `v${caps.app.version}`],
              [
                '起動方法',
                caps.app.standalone ? (
                  <Badge variant="ok">ホーム画面から（推奨）</Badge>
                ) : (
                  <Badge variant="warn">ブラウザのタブ</Badge>
                ),
              ],
              ['表示モード', caps.app.displayMode],
              ['OS（推定）', caps.device.osGuess],
              ['エンジン（推定）', caps.device.engineGuess],
              ['CPU コア数', caps.device.hardwareConcurrency ?? '不明'],
              [
                '搭載メモリ',
                caps.device.deviceMemoryGB ? `${caps.device.deviceMemoryGB} GB 以上` : '取得不可',
              ],
              [
                '画面',
                `${caps.device.screen.width}×${caps.device.screen.height} @${caps.device.screen.dpr}x`,
              ],
              ['セキュアコンテキスト', yesNo(caps.context.secureContext)],
            ]}
          />
        </Card>
      </div>

      {/* 録音 */}
      <div className="stack stack--tight">
        <SectionTitle>録音</SectionTitle>
        <Card>
          <Rows
            rows={[
              ['マイク取得', yesNo(caps.recording.mediaDevices)],
              ['MediaRecorder', yesNo(caps.recording.mediaRecorder)],
              [
                '対応形式',
                caps.recording.supportedMimeTypes.length > 0 ? (
                  <span style={{ whiteSpace: 'pre-line' }}>
                    {caps.recording.supportedMimeTypes.join('\n')}
                  </span>
                ) : (
                  'ブラウザ既定に依存'
                ),
              ],
              [
                'サンプリングレート',
                caps.recording.sampleRate ? `${caps.recording.sampleRate} Hz` : '不明',
              ],
              ['AudioWorklet', yesNo(caps.recording.audioWorklet)],
              ['画面ロック抑止', yesNo(caps.pwa.wakeLock)],
              ['WebCodecs 音声デコード', yesNo(caps.recording.audioDecoder)],
              ['　└ Opus', yesNo(caps.recording.audioDecoderOpus)],
              ['　└ AAC', yesNo(caps.recording.audioDecoderAac)],
            ]}
          />
          {/*
            以前ここは「対応していると文字起こしでメモリを節約できます」と書いていた。
            アプリは AudioDecoder を使っていないので、対応が「いいえ」の人に
            「だから重いのか」と誤解させる。使っていないことをそのまま書く。
          */}
          <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
            {'WebCodecs 音声デコードは、いまのアプリでは使っていません。' +
              '録音を 20 分ごとにパートへ区切ることで、一度にデコードする長さを抑えています。' +
              '対応の有無は参考として表示しています。'}
          </p>
        </Card>
      </div>

      {/* 演算 */}
      <div className="stack stack--tight">
        <SectionTitle>推論に使える機能</SectionTitle>
        <Card>
          <Rows
            rows={[
              ['WebAssembly', yesNo(caps.compute.wasm.supported)],
              ['　└ SIMD', yesNo(caps.compute.wasm.simd)],
              ['　└ bulk memory', yesNo(caps.compute.wasm.bulkMemory)],
              ['　└ マルチスレッド', yesNo(caps.compute.wasm.threads)],
              ['クロスオリジン分離', yesNo(caps.context.crossOriginIsolated)],
              ['WebGPU', yesNo(caps.compute.webgpu.supported)],
              ...(caps.compute.webgpu.supported
                ? ([
                    ['　└ GPU', caps.compute.webgpu.adapterDescription || caps.compute.webgpu.adapterVendor || '不明'],
                    ['　└ アーキテクチャ', caps.compute.webgpu.adapterArchitecture ?? '不明'],
                    ['　└ f16 演算', yesNo(caps.compute.webgpu.shaderF16)],
                    [
                      '　└ 最大バッファ',
                      caps.compute.webgpu.maxBufferMB ? `${caps.compute.webgpu.maxBufferMB} MB` : '不明',
                    ],
                  ] as [string, React.ReactNode][])
                : ([['　└ 理由', caps.compute.webgpu.error ?? '未対応']] as [string, React.ReactNode][])),
              ['WebGL2', yesNo(caps.compute.webgl2)],
            ]}
          />
          {!caps.compute.wasm.threads ? (
            <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
              {'マルチスレッド WASM には「クロスオリジン分離」が必要です。' +
                'GitHub Pages は HTTP ヘッダを設定できないため、' +
                '設定画面から Service Worker 経由で有効化できます（実験的）。'}
            </p>
          ) : null}
        </Card>
      </div>

      {/* ストレージ */}
      <div className="stack stack--tight">
        <SectionTitle>ストレージ</SectionTitle>
        <Card>
          <Rows
            rows={[
              ['IndexedDB', yesNo(caps.storage.indexedDB)],
              ['Cache Storage', yesNo(caps.storage.cacheStorage)],
              ['OPFS', yesNo(caps.storage.opfs)],
              ['使用量', caps.storage.usageBytes != null ? formatBytes(caps.storage.usageBytes) : '不明'],
              ['割当上限', caps.storage.quotaBytes != null ? formatBytes(caps.storage.quotaBytes) : '不明'],
              [
                '永続化',
                caps.storage.persisted ? (
                  <Badge variant="ok">有効</Badge>
                ) : (
                  <Badge variant="warn">未設定</Badge>
                ),
              ],
            ]}
          />
          {!caps.storage.persisted ? (
            <Button size="sm" block style={{ marginTop: 10 }} onClick={() => void handlePersist()}>
              データの永続化を要求する
            </Button>
          ) : null}
          <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
            {'永続化が有効だと、端末の空き容量が減ったときにも' +
              '録音データがブラウザに自動削除されません。'}
          </p>
        </Card>
      </div>

      {/* 転送 */}
      <div className="stack stack--tight">
        <SectionTitle>書き出し・転送</SectionTitle>
        <Card>
          <Rows
            rows={[
              ['Service Worker', yesNo(caps.pwa.serviceWorker)],
              ['共有（テキスト）', yesNo(caps.pwa.webShare)],
              ['共有（ファイル）', yesNo(caps.pwa.webShareFiles)],
            ]}
          />
          {!caps.pwa.webShareFiles ? (
            <p className="text-xs text-subtle" style={{ marginTop: 8 }}>
              ファイル共有に未対応のため、書き出しはダウンロードになります。
            </p>
          ) : null}
        </Card>
      </div>

      <div className="stack stack--tight">
        <SectionTitle>診断結果の書き出し</SectionTitle>
        <div className="row" style={{ gap: 8 }}>
          <Button icon="file" onClick={() => void handleCopy()} style={{ flex: 1 }}>
            コピー
          </Button>
          <Button icon="share" onClick={() => void handleShare()} style={{ flex: 1 }}>
            共有
          </Button>
        </div>
        <p className="text-xs text-subtle">
          収集日時: {formatDateTime(caps.collectedAt)}
          <br />
          この JSON には端末の機能一覧と性能値だけが入ります。録音や個人情報は含まれません。
        </p>
      </div>
    </div>
  )
}
