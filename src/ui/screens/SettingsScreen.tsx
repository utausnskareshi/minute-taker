/** 設定画面。 */

import { useEffect, useRef, useState } from 'react'
import { formatBytes, formatDateTime, formatDurationJa } from '../../core/format'
import {
  createBackup,
  inspectBackup,
  NeedsPasscodeError,
  openBackupFile,
  restoreBackup,
  type RestoreMode,
  type RestorePreview,
} from '../../storage/backup'
import { PasscodeError, validatePasscode } from '../../storage/crypto'
import { canShareFiles, downloadBlob, shareFiles } from '../../export/share'
import { countExpiredAudio, sweepExpiredAudio } from '../../storage/retention'
import { bytesPerHour, estimateRecordableMs, requestPersistence } from '../../storage/quota'
import { deleteDatabase } from '../../storage/db'
import { purgeStoredLog } from '../../core/logger'
import {
  applyUpdate,
  checkForUpdate,
  discardSharedAudio,
  setCrossOriginIsolation,
  swStore,
} from '../../pwa/register'
import {
  initSettings,
  invalidateMeetings,
  refreshStorageInfo,
  resetSettingsState,
  settingsStore,
  storageStore,
  updateSettings,
} from '../../state/app'
import { isActiveRecorderState, recordingStore } from '../../session/RecordingController'
import { isTranscribingStatus, transcribeStore } from '../../transcribe/TranscribeController'
import { diarizeStore, isDiarizingStatus } from '../../diarize/DiarizeController'
import { useStore } from '../../state/store'
import { showError, showToast } from '../../state/toast'
import {
  Badge,
  Button,
  Card,
  Progress,
  SectionTitle,
  Segmented,
  SettingRow,
  Switch,
} from '../components/common'
import { ConfirmSheet, Sheet } from '../components/Sheet'
import { navigate } from '../hooks/useRoute'

export function SettingsScreen() {
  const { settings } = useStore(settingsStore)
  const { info } = useStore(storageStore)
  const sw = useStore(swStore)
  // 判定は TranscribeController に集約したものを使う（書き写さない）
  const isTranscribingNow = isTranscribingStatus(useStore(transcribeStore).status)
  /**
   * 話者識別の実行中か。
   *
   * 文字起こしと同じ扱いにする。バックアップの復元や「すべて削除」は
   * 会議レコードを置き換える／消す操作で、走っている処理は止まらないまま
   * 書き戻し先だけが変わる。文字起こしだけを見ていたので片方が漏れていた。
   */
  const isDiarizingNow = isDiarizingStatus(useStore(diarizeStore).status)
  /** 重い処理が動いているか。破壊的な操作はこれで止める。 */
  const isBusyJob = isTranscribingNow || isDiarizingNow
  /** 止まっている処理の名前。文言に使う。 */
  const busyJobName = isTranscribingNow ? '文字起こし' : '話者識別'
  // 録音中の案内はストアを購読して出す。
  // recording.isActive() を直接呼ぶと購読されないため、
  // 設定画面を開いたまま録音が終わっても表示が残ってしまう。
  const recordingSnapshot = useStore(recordingStore)
  const recordingState = recordingSnapshot.state
  const busy = recordingSnapshot.busy

  const [confirmWipe, setConfirmWipe] = useState(false)
  const [wiping, setWiping] = useState(false)
  const [confirmCoi, setConfirmCoi] = useState(false)

  /** 自動削除の確認内容。null なら確認していない。 */
  const [retentionAsk, setRetentionAsk] = useState<{
    days: number
    count: number
    bytes: number
  } | null>(null)

  /*
   * バックアップの状態。
   *
   * 「作る」と「戻す」で進捗の意味が違う（数える対象が別）ので、
   * 1 つの変数にまとめずに分ける。まとめると、どちらの進捗か分からない表示になる。
   */
  const [backupBusy, setBackupBusy] = useState(false)
  const [backupProgress, setBackupProgress] = useState<number | null>(null)
  const [restorePreview, setRestorePreview] = useState<RestorePreview | null>(null)
  /** 復元に使う「中を読める ZIP」。暗号化されていれば復号済みのもの。 */
  const [restoreZip, setRestoreZip] = useState<Blob | null>(null)
  const [restoreProgress, setRestoreProgress] = useState<number | null>(null)
  const restoreInputRef = useRef<HTMLInputElement>(null)

  /** バックアップにパスコードを付けるときの入力。 */
  const [askBackupPasscode, setAskBackupPasscode] = useState(false)
  const [passcode, setPasscode] = useState('')
  const [passcodeAgain, setPasscodeAgain] = useState('')
  /** パスコードで保護されたファイルを開くときの入力。 */
  const [lockedFile, setLockedFile] = useState<File | null>(null)
  const [unlockPasscode, setUnlockPasscode] = useState('')

  const closePasscodeSheets = () => {
    setAskBackupPasscode(false)
    setLockedFile(null)
    setPasscode('')
    setPasscodeAgain('')
    setUnlockPasscode('')
  }

  useEffect(() => {
    void refreshStorageInfo()
  }, [])

  // 判定は RecordingController に集約している。
  // ここで書き写すと 'stopping' の抜けなどでずれ、破壊的操作の防御が外れる。
  const isRecording = isActiveRecorderState(recordingState) || busy

  const set = async (patch: Parameters<typeof updateSettings>[0]) => {
    try {
      await updateSettings(patch)
    } catch (err) {
      showError(err, '設定を保存できませんでした')
    }
  }

  /**
   * 音声の自動削除の期間を変える。
   *
   * **設定を保存する前に、いま何件が消えるかを見せる。** 数を見せずに
   * 有効化させると、押した瞬間に音声が消えて驚かせることになる
   * （しかも元に戻せない）。無効にするときと、対象が無いときは確認しない。
   */
  const handleRetentionChange = async (days: number) => {
    if (days === settings.deleteAudioAfterDays) return

    /*
     * 録音中は変更しない。
     *
     * 設定を変えるだけに見えるが、実際には全会議のレコードを走査し
     * （countExpiredAudio）、確認のあとで断片の削除まで行う。バックアップを
     * 録音中に禁じているのと同じ理由——ストレージを占有してチャンクの
     * 書き込みを遅らせる——がそのまま当てはまるうえ、**こちらは取り消せない**。
     *
     * 切る側も止めてよい。削除が走るのは起動時と、ここで有効にした瞬間だけで、
     * 録音中に勝手に消えることはない。急いで切る理由が無い。
     *
     * ボタン側でも押せなくしているが、経路が増えても安全なようにここでも止める。
     */
    if (isRecording) {
      showToast('録音中は音声の自動削除の設定を変えられません', 'warn')
      return
    }

    /*
     * 話者識別・文字起こしの最中も止める。
     *
     * 削除の条件は「文字起こしが完了している（transcript.status === 'done'）」。
     * 話者識別はまさにその状態の会議を対象にするので、**いま処理している会議の
     * 音声を消しうる**。処理側は開始時に音声の参照を取り終えているので
     * その回は完走するが、参照だけになった Blob が読めるかは端末次第で、
     * 確かめる手立てが無い。他の取り返しのつかない操作と同じ扱いにする。
     */
    if (isBusyJob) {
      showToast(`${busyJobName}の実行中は音声の自動削除の設定を変えられません`, 'warn')
      return
    }

    // 無効にするだけなら何も消えないので、確認せずに保存してよい
    if (days <= 0) {
      await set({ deleteAudioAfterDays: 0 })
      return
    }
    try {
      const found = await countExpiredAudio(days)
      if (found.count === 0) {
        await set({ deleteAudioAfterDays: days })
        showToast('設定しました。いま削除の対象になる会議はありません。', 'success')
        return
      }
      setRetentionAsk({ days, count: found.count, bytes: found.bytes })
    } catch (err) {
      showError(err, '対象を数えられませんでした')
    }
  }

  /** 確認のうえで、設定を保存してすぐ削除する。 */
  const applyRetention = async () => {
    const ask = retentionAsk
    setRetentionAsk(null)
    if (!ask) return
    /*
     * **例外を飲む set() を使わない。**
     *
     * set() は失敗しても「設定を保存できませんでした」を出すだけで先へ進む。
     * その次の行が音声を削除するので、「設定は保存されていないのに音声だけ
     * 消えた」という状態が作れた。次に画面を開くと自動削除は「しない」と
     * 出るのに、音声は既に無い。取り消せない操作の手前で必ず降りる。
     */
    try {
      await updateSettings({ deleteAudioAfterDays: ask.days })
    } catch (err) {
      showError(err, '設定を保存できなかったため、音声は削除していません')
      return
    }

    try {
      const swept = await sweepExpiredAudio(ask.days)
      if (swept.deleted.length > 0) {
        invalidateMeetings()
        void refreshStorageInfo()
        showToast(
          `${swept.deleted.length} 件の音声を削除しました（${formatBytes(swept.freedBytes)}）`,
          'success',
        )
      }
    } catch (err) {
      showError(err, '削除できませんでした')
    }
  }

  /**
   * バックアップを作る。
   *
   * 録音中は行わない。数百MBの読み出しと ZIP の組み立てはストレージを
   * 占有し、録音のチャンク書き込みを遅らせる。
   */
  const handleBackup = async (withPasscode?: string) => {
    if (isRecording) {
      showToast('録音中はバックアップを作れません', 'warn')
      return
    }
    setBackupBusy(true)
    setBackupProgress(0)
    try {
      const result = await createBackup(
        (done, total) => setBackupProgress(total > 0 ? done / total : 0),
        withPasscode,
      )
      if (result.meetingCount === 0) {
        showToast('保存されている会議がありません', 'warn')
        return
      }

      const file = {
        fileName: result.fileName,
        blob: result.blob,
        // 暗号化したものは ZIP として開けないので、そう名乗らない
        mimeType: result.encrypted ? 'application/octet-stream' : 'application/zip',
      }
      /*
       * 共有できる端末では共有を先に出す。iPhone では「ファイル」アプリや
       * クラウドへ直に送れるが、ダウンロードは扱いにくい。
       */
      if (canShareFiles()) {
        const outcome = await shareFiles([file], { title: 'Minute Taker のバックアップ' })
        if (outcome.outcome === 'failed') showToast(outcome.error ?? '共有できませんでした', 'error')
        else showToast(`バックアップを書き出しました（${formatBytes(result.blob.size)}）`, 'success')
      } else {
        downloadBlob(result.blob, result.fileName)
        showToast(`バックアップを保存しました（${formatBytes(result.blob.size)}）`, 'success')
      }
    } catch (err) {
      showError(err, 'バックアップを作れませんでした')
    } finally {
      setBackupBusy(false)
      setBackupProgress(null)
    }
  }

  /**
   * 選ばれたファイルの中身を確かめる。ここでは書き込まない。
   *
   * 暗号化されていればパスコードを尋ねる（復号は 1 回だけ行い、
   * 結果を持ち回る。確認と復元で 2 回復号すると鍵の引き伸ばしも二重になる）。
   */
  const handlePickRestore = async (file: File, withPasscode?: string) => {
    setBackupBusy(true)
    try {
      const opened = await openBackupFile(file, withPasscode)
      const preview = await inspectBackup(opened.zip)
      closePasscodeSheets()
      setRestoreZip(opened.zip)
      setRestorePreview(preview)
    } catch (err) {
      if (err instanceof NeedsPasscodeError) {
        setLockedFile(file)
        setUnlockPasscode('')
        return
      }
      if (err instanceof PasscodeError) {
        showToast(err.message, 'error')
        return
      }
      closePasscodeSheets()
      showError(err, 'バックアップを読めませんでした')
    } finally {
      setBackupBusy(false)
    }
  }

  const handleRestore = async (mode: RestoreMode) => {
    if (!restoreZip) return
    if (isRecording) {
      showToast('録音中は復元できません', 'warn')
      return
    }
    /*
     * 文字起こし・話者識別の最中も復元しない。
     *
     * 復元は会議レコードを置き換え、上書きなら音声の断片も入れ替える。
     * その裏で走っている処理は止まらず、あとから自分の結果を書き戻すので、
     * 復元した内容と混ざったレコードができる。どちらが正しいのかは
     * 誰にも分からなくなる。
     */
    if (isBusyJob) {
      showToast(`${busyJobName}の実行中は復元できません。先に中断してください。`, 'warn')
      return
    }
    setBackupBusy(true)
    setRestoreProgress(0)
    try {
      const result = await restoreBackup(restoreZip, mode, (done, total) =>
        setRestoreProgress(total > 0 ? done / total : 0),
      )
      invalidateMeetings()
      void refreshStorageInfo()
      setRestorePreview(null)
      setRestoreZip(null)

      /*
       * **設定を読み直す。**
       *
       * 復元は storage 層の saveSettings を直接呼ぶので settingsStore を通らない。
       * 読み直さないと画面は古い値を描き続け、しかも handleRetentionChange の
       * 入口 `days === settings.deleteAudioAfterDays` が古い値と比べて即 return
       * するので、**「しない」を押しても何も保存されない**。
       * その状態で次に起動すると、main.tsx の sweepLater が保存値（例: 30 日）を
       * 読み、復元したばかりの音声を確認なしで削除する。
       * 画面から行う経路は必ず件数の確認シートを通すのに、この経路だけが
       * 取り消せない削除を無言で仕掛ける形になっていた。
       *
       * テーマと詳細ログも initSettings がまとめて当て直す。
       */
      let restoredRetention = 0
      if (result.settingsRestored) {
        try {
          restoredRetention = (await initSettings()).deleteAudioAfterDays
        } catch (err) {
          // 会議の復元自体は成功しているので、ここの失敗で全体を失敗にしない
          showError(err, '設定の読み直しに失敗しました。アプリを再読み込みしてください')
        }
      }

      const parts = [`${result.restored} 件を復元しました`]
      if (result.skipped > 0) parts.push(`${result.skipped} 件は既にあるため残しました`)
      if (result.failed.length > 0) parts.push(`${result.failed.length} 件は読めませんでした`)
      if (result.settingsRestored) {
        parts.push(
          restoredRetention > 0
            ? `設定も復元しました（古い音声を ${restoredRetention} 日で自動削除する設定です）`
            : '設定も復元しました',
        )
      }
      showToast(parts.join('。'), result.failed.length > 0 ? 'warn' : 'success')
    } catch (err) {
      showError(err, '復元できませんでした')
    } finally {
      setBackupBusy(false)
      setRestoreProgress(null)
    }
  }

  const handleWipe = async () => {
    /*
     * 文字起こしの最中は消さない。
     *
     * 消してもワーカーは走り続け、書き戻し先だけが消える。新しい
     * データベースへ結果が書かれることはないが、削除したはずの会議が
     * 一瞬だけ作り直されるなど、説明のつかない状態になりうる。
     */
    if (isBusyJob) {
      showToast(`${busyJobName}の実行中は削除できません。先に中断してください。`, 'warn')
      setConfirmWipe(false)
      return
    }

    setWiping(true)
    try {
      await deleteDatabase()
      // 設定のキャッシュも捨てる。捨てないと次の設定変更で
      // 旧設定が新しいデータベースへ書き戻ってしまう。
      resetSettingsState()

      /*
       * 「すべて削除」なので IndexedDB 以外も消す。
       *
       * 残していると
       *  ・共有キャッシュ … 次に取り込み画面を開いたとき、削除したはずの音声が
       *    候補として復活する
       *  ・動作ログ … 会議名を含む行が残る
       * となり、画面の説明（この端末のものはすべて消える）と食い違う。
       */
      await discardSharedAudio()
      // キーは logger が持つ。ここで書き写すと、名前を変えたときに取り残す
      purgeStoredLog()

      invalidateMeetings()
      await refreshStorageInfo()
      showToast('すべてのデータを削除しました', 'success')
      setConfirmWipe(false)
      navigate({ name: 'home' })
    } catch (err) {
      showError(err, '削除に失敗しました')
    } finally {
      setWiping(false)
    }
  }

  const handleCoi = async () => {
    setConfirmCoi(false)
    try {
      // 状態の持ち主は Service Worker 側だけ。ここで設定にも書くと
      // 片方だけ成功したときに UI と実態がずれて元に戻せなくなる。
      await setCrossOriginIsolation(!sw.coiEnabled)
      showToast('反映するために再読み込みします', 'info')
      setTimeout(() => location.reload(), 900)
    } catch (err) {
      showError(err, '設定を変更できませんでした')
    }
  }

  const recordableMs =
    info?.available != null ? estimateRecordableMs(info.available, settings.audioBitsPerSecond) : null

  return (
    <div className="stack stack--loose">
      {isRecording ? (
        <Card variant="warn">
          <p className="text-sm">
            録音中です。録音に関する設定の変更は、次回の録音から反映されます。
          </p>
        </Card>
      ) : null}

      {/* 録音 */}
      <div className="stack stack--tight">
        <SectionTitle>録音</SectionTitle>

        <SettingRow
          title="保存の間隔"
          description={
            `録音した音声をこの間隔でストレージに書き込みます。` +
            `アプリが強制終了しても、失われるのは最大でこの長さだけです。`
          }
        >
          <div style={{ width: 150 }}>
            <Segmented
              label="保存の間隔"
              value={settings.chunkMs}
              onChange={(value) => void set({ chunkMs: value })}
              options={[
                { value: 3000, label: '3秒' },
                { value: 5000, label: '5秒' },
                { value: 10000, label: '10秒' },
              ]}
            />
          </div>
        </SettingRow>

        <SettingRow
          title="音質"
          description={`1 時間あたり約 ${formatBytes(bytesPerHour(settings.audioBitsPerSecond))}。会議の記録なら 64 kbps で十分です。`}
        >
          <div style={{ width: 170 }}>
            <Segmented
              label="音質"
              value={settings.audioBitsPerSecond}
              onChange={(value) => void set({ audioBitsPerSecond: value })}
              options={[
                { value: 32000, label: '低' },
                { value: 64000, label: '標準' },
                { value: 128000, label: '高' },
              ]}
            />
          </div>
        </SettingRow>

        <SettingRow
          title="画面ロックを抑止する"
          description="録音中に画面が消えないようにします。画面がロックされると録音が止まる端末があるため、有効を推奨します。"
        >
          <Switch
            label="画面ロックを抑止する"
            checked={settings.keepScreenAwake}
            onChange={(value) => void set({ keepScreenAwake: value })}
          />
        </SettingRow>

        <SettingRow
          title="中断時に自動で再開する"
          description="着信や他のアプリにマイクを取られたとき、自動で録音を再開します。音声はパートに分かれて保存されます。"
        >
          <Switch
            label="中断時に自動で再開する"
            checked={settings.autoRestartOnInterruption}
            onChange={(value) => void set({ autoRestartOnInterruption: value })}
          />
        </SettingRow>
      </div>

      {/* マイク処理 */}
      <div className="stack stack--tight">
        <SectionTitle>マイクの音声処理</SectionTitle>

        <SettingRow
          title="自動ゲイン調整"
          description="離れた席の小さな声を持ち上げます。テーブルに置いて複数人を録る場合は有効を推奨します。"
        >
          <Switch
            label="自動ゲイン調整"
            checked={settings.autoGainControl}
            onChange={(value) => void set({ autoGainControl: value })}
          />
        </SettingRow>

        <SettingRow
          title="ノイズ抑制"
          description="空調などの定常ノイズが減りますが、小さな声も削られて文字起こしの精度が落ちることがあります。既定は無効です。"
        >
          <Switch
            label="ノイズ抑制"
            checked={settings.noiseSuppression}
            onChange={(value) => void set({ noiseSuppression: value })}
          />
        </SettingRow>

        <SettingRow
          title="エコーキャンセル"
          description="端末から相手の声を鳴らすオンライン会議では有効に。対面の会議では遠くの声を消すことがあるため無効を推奨します。"
        >
          <Switch
            label="エコーキャンセル"
            checked={settings.echoCancellation}
            onChange={(value) => void set({ echoCancellation: value })}
          />
        </SettingRow>
      </div>

      {/* 表示 */}
      <div className="stack stack--tight">
        <SectionTitle>表示と言語</SectionTitle>

        <SettingRow title="テーマ">
          <div style={{ width: 190 }}>
            <Segmented
              label="テーマ"
              value={settings.theme}
              onChange={(value) => void set({ theme: value })}
              options={[
                { value: 'dark', label: 'ダーク' },
                { value: 'light', label: 'ライト' },
                { value: 'system', label: '端末に合わせる' },
              ]}
            />
          </div>
        </SettingRow>

        <SettingRow title="既定の言語" description="新しい録音の言語の初期値です。">
          <div style={{ width: 150 }}>
            <Segmented
              label="既定の言語"
              value={settings.defaultLang}
              onChange={(value) => void set({ defaultLang: value })}
              options={[
                { value: 'ja', label: '日本語' },
                { value: 'en', label: 'English' },
              ]}
            />
          </div>
        </SettingRow>
      </div>

      {/* ストレージ */}
      <div className="stack stack--tight">
        <SectionTitle>ストレージ</SectionTitle>
        <Card>
          <div className="stack stack--tight text-sm">
            <div className="row row--between">
              <span className="text-muted">使用量</span>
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
              <span className="text-muted">永続化</span>
              {info?.persisted ? <Badge variant="ok">有効</Badge> : <Badge variant="warn">未設定</Badge>}
            </div>
          </div>

          {!info?.persisted ? (
            <Button
              size="sm"
              block
              style={{ marginTop: 10 }}
              onClick={async () => {
                const granted = await requestPersistence()
                await refreshStorageInfo()
                showToast(
                  granted ? '永続化が有効になりました' : '許可されませんでした',
                  granted ? 'success' : 'warn',
                )
              }}
            >
              データの永続化を要求する
            </Button>
          ) : null}
        </Card>
      </div>

      {/* 詳細設定 */}
      <div className="stack stack--tight">
        <SectionTitle>詳細設定</SectionTitle>

        <SettingRow
          title="文字起こしで無音を飛ばす"
          description={
            '話している区間だけを認識します。会議は話していない時間の方が長いため、' +
            '大幅に速くなり、無音から出る誤認識も防げます。' +
            '小さな声が拾えていないと感じたときは切ってください（全区間を認識します）。'
          }
        >
          <Switch
            label="文字起こしで無音を飛ばす"
            checked={settings.skipSilence}
            onChange={(value) => void set({ skipSilence: value })}
          />
        </SettingRow>

        {/*
          ここに「文字起こしの精度」（速さ優先 / 標準 / 精度優先）があった。消した。
          3 つとも同じ結果を返していたため（理由は transcribe.worker.ts に書いた）。
          認識を良くしたい人が触るべきなのは、この下の「文字起こしモデル」と用語集。
        */}

        <SettingRow
          title="古い音声を自動で削除する"
          description={
            '文字起こしが終わった会議の音声を、一定期間の後に削除して容量を空けます。' +
            '文字起こし・打刻・まとめは残ります。音声は元に戻せないため、' +
            '必要なものは先にバックアップしてください。' +
            (isRecording
              ? '録音中は変更できません。'
              : isBusyJob
                ? `${busyJobName}の実行中は変更できません。`
                : '')
          }
        >
          {/*
            録音中は押せなくする。有効にすると全会議の走査と断片の削除が走り、
            チャンクの書き込みと競合する（バックアップを止めているのと同じ理由）。
            しかもこちらは取り消せない。
          */}
          <Segmented<number>
            label="音声を自動で削除する期間"
            value={settings.deleteAudioAfterDays}
            disabled={isRecording || isBusyJob}
            options={[
              { value: 0, label: 'しない' },
              { value: 30, label: '30日' },
              { value: 90, label: '90日' },
            ]}
            onChange={(value) => void handleRetentionChange(value)}
          />
        </SettingRow>

        <SettingRow
          title="詳細ログを残す"
          description="不具合の調査に使います。動作が少し重くなります。すぐに反映されます。"
        >
          <Switch
            label="詳細ログを残す"
            checked={settings.verboseLogging}
            onChange={(value) => void set({ verboseLogging: value })}
          />
        </SettingRow>

        <SettingRow
          title="クロスオリジン分離（実験的）"
          description={
            'WASM のマルチスレッドを有効にして、文字起こしを速くします。' +
            '副作用で一部の外部リソースが読めなくなる可能性があります。' +
            '切り替えるとアプリが再読み込みされるため、録音中は変更できません。' +
            `現在: ${sw.crossOriginIsolated ? '分離済み' : '未分離'}`
          }
        >
          <Switch
            label="クロスオリジン分離"
            checked={sw.coiEnabled}
            disabled={!sw.registered || isRecording}
            onChange={() => setConfirmCoi(true)}
          />
        </SettingRow>

        <Button icon="download" block onClick={() => navigate({ name: 'models' })}>
          文字起こしモデル
        </Button>
        <Button icon="mic" block onClick={() => navigate({ name: 'people' })}>
          メンバーと声（話者の識別）
        </Button>
        <Button icon="edit" block onClick={() => navigate({ name: 'glossary' })}>
          用語集
        </Button>
        <Button icon="terminal" block onClick={() => navigate({ name: 'log' })}>
          動作ログを見る
        </Button>
        <Button icon="cpu" block onClick={() => navigate({ name: 'diagnostics' })}>
          端末診断
        </Button>
      </div>

      {/* アプリ情報 */}
      <div className="stack stack--tight">
        <SectionTitle>アプリ情報</SectionTitle>
        <Card>
          <div className="stack stack--tight text-sm">
            <div className="row row--between">
              <span className="text-muted">バージョン</span>
              <span className="mono">v{__APP_VERSION__}</span>
            </div>
            <div className="row row--between">
              <span className="text-muted">ビルド</span>
              <span className="mono text-xs">{__BUILD_TIME__.slice(0, 16).replace('T', ' ')}</span>
            </div>
            <div className="row row--between">
              <span className="text-muted">オフライン対応</span>
              {sw.registered ? (
                <Badge variant="ok">準備完了</Badge>
              ) : sw.supported ? (
                <Badge variant="warn">未登録</Badge>
              ) : (
                <Badge variant="danger">非対応</Badge>
              )}
            </div>
          </div>

          {sw.updateReady ? (
            <>
              {/* 更新はページのリロードを伴うため、録音中は実行させない。
                  App.tsx の更新バナー側と同じ扱いにする。 */}
              <Button
                variant="primary"
                icon="refresh"
                block
                disabled={isRecording}
                style={{ marginTop: 10 }}
                onClick={() => void applyUpdate()}
              >
                新しいバージョンに更新する
              </Button>
              {isRecording ? (
                <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
                  録音が終わってから更新してください。
                </p>
              ) : null}
            </>
          ) : (
            <Button
              size="sm"
              icon="refresh"
              block
              style={{ marginTop: 10 }}
              onClick={async () => {
                await checkForUpdate()
                showToast(
                  swStore.get().updateReady ? '更新があります' : '最新版です',
                  'info',
                )
              }}
            >
              更新を確認する
            </Button>
          )}
        </Card>

        <Card>
          <div className="card__title">プライバシー</div>
          <p className="text-sm text-muted">
            {'録音した音声と議事録は、この端末の中だけに保存されます。' +
              '外部のサーバーへ送信する処理は実装されていません。' +
              '文字起こしも端末内で行う設計です。'}
          </p>
        </Card>
      </div>

      {/* バックアップ */}
      <div className="stack stack--tight">
        <SectionTitle>バックアップ</SectionTitle>
        <Card>
          <p className="text-sm text-muted">
            {'会議・録音・打刻・文字起こし・用語集・設定を 1 つの ZIP にまとめます。' +
              'このアプリは端末の中だけにデータを持つため、'}
            <strong>端末を換えるとき・壊れたときに戻せるのはこれだけ</strong>です。
          </p>
          <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
            文字起こしモデルは含みません（数百 MB あり、あとで取り直せます）。
          </p>

          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <Button
              variant="primary"
              icon="download"
              style={{ flex: 1 }}
              busy={backupBusy && backupProgress !== null}
              disabled={backupBusy || isRecording || isBusyJob}
              onClick={() => void handleBackup()}
            >
              バックアップを作る
            </Button>
            <Button
              icon="import"
              style={{ flex: 1 }}
              disabled={backupBusy || isRecording || isBusyJob}
              onClick={() => restoreInputRef.current?.click()}
            >
              復元する
            </Button>
          </div>

          {/*
            パスコード付きは別のボタンにする。
            既定の操作を増やさず、必要な人だけが選べるようにする。
          */}
          <Button
            size="sm"
            variant="ghost"
            block
            style={{ marginTop: 8 }}
            disabled={backupBusy || isRecording || isBusyJob}
            onClick={() => {
              setPasscode('')
              setPasscodeAgain('')
              setAskBackupPasscode(true)
            }}
          >
            パスコードを付けて作る
          </Button>
          <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
            {'クラウドや共有フォルダに置くなら、パスコードを付けてください。' +
              '端末の中は OS が守りますが、書き出したファイルは守られません。'}
          </p>

          {backupProgress !== null ? (
            <div className="stack stack--tight" style={{ marginTop: 8 }}>
              <Progress value={backupProgress} />
              <p className="text-xs text-subtle">
                まとめています… 画面を閉じないでください（音声が多いと時間がかかります）
              </p>
            </div>
          ) : null}

          {isRecording ? (
            <p className="text-xs text-subtle" style={{ marginTop: 6 }}>
              録音中はバックアップを作れません。録音を落とさないためです。
            </p>
          ) : null}

          {/* 画面には出さない。復元するファイルを選ぶためだけの入力 */}
          <input
            ref={restoreInputRef}
            type="file"
            accept=".zip,.mtbak,application/zip,application/octet-stream"
            style={{ display: 'none' }}
            onChange={(ev) => {
              const file = ev.target.files?.[0]
              // 同じファイルを続けて選べるように値を空にする
              ev.target.value = ''
              if (file) void handlePickRestore(file)
            }}
          />
        </Card>
      </div>

      {/* 危険な操作 */}
      <div className="stack stack--tight">
        <SectionTitle>データの削除</SectionTitle>
        <Button
          variant="danger"
          icon="trash"
          block
          disabled={isRecording || isBusyJob}
          onClick={() => setConfirmWipe(true)}
        >
          すべてのデータを削除
        </Button>
        <p className="text-xs text-subtle">
          {/* JSX の改行は半角スペースになる。日本語の文中に入れないため連結で書く */}
          {'録音・打刻・文字起こし・声紋・用語集・設定のすべてが消えます。' +
            '書き出していないデータは復元できません。'}
          {isRecording ? '録音中は実行できません。' : ''}
          {!isRecording && isBusyJob ? `${busyJobName}の実行中は実行できません。` : ''}
        </p>
      </div>

      {/* パスコードを決める（バックアップを作るとき） */}
      <Sheet
        open={askBackupPasscode}
        title="パスコードを付けて作る"
        onClose={() => {
          if (!backupBusy) closePasscodeSheets()
        }}
      >
        <div className="stack">
          <Card variant="warn">
            <p className="text-sm">
              <strong>パスコードを忘れると、このバックアップは二度と開けません。</strong>
              {'復旧の手段はありません（そういう仕組みだから守られています）。' +
                '安全な場所に控えてください。'}
            </p>
          </Card>

          <label className="field">
            <span className="field__label">パスコード（6 文字以上）</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              value={passcode}
              maxLength={128}
              onChange={(ev) => setPasscode(ev.target.value)}
            />
          </label>
          <label className="field">
            <span className="field__label">もう一度</span>
            <input
              className="input"
              type="password"
              autoComplete="new-password"
              value={passcodeAgain}
              maxLength={128}
              onChange={(ev) => setPasscodeAgain(ev.target.value)}
            />
          </label>

          {/* 打ち間違いをその場で伝える。作り終えてから気付くと取り返しがつかない */}
          {passcode && validatePasscode(passcode) ? (
            <p className="text-sm" style={{ color: 'var(--warn)' }}>
              {validatePasscode(passcode)}
            </p>
          ) : passcodeAgain && passcode !== passcodeAgain ? (
            <p className="text-sm" style={{ color: 'var(--warn)' }}>
              2 つのパスコードが一致していません
            </p>
          ) : null}

          {/*
            ここに進捗表示があったが、**一度も描かれない**。下のボタンは
            closePasscodeSheets() を先に呼ぶので、同じコミットでシートが閉じる。
            進捗は外側のカードに出るので実害は無いが、残しておくと
            「シート内でも進捗が出る」と読ませてしまう。busy も同じ理由で外した。
          */}
          <Button
            variant="primary"
            icon="download"
            block
            disabled={validatePasscode(passcode) !== null || passcode !== passcodeAgain}
            onClick={() => {
              const value = passcode
              closePasscodeSheets()
              void handleBackup(value)
            }}
          >
            このパスコードで作る
          </Button>
        </div>
      </Sheet>

      {/* パスコードを尋ねる（保護されたファイルを開くとき） */}
      <Sheet
        open={lockedFile !== null}
        title="パスコードを入力"
        onClose={() => {
          if (!backupBusy) closePasscodeSheets()
        }}
      >
        <div className="stack">
          <p className="text-sm text-muted">
            {'このバックアップはパスコードで保護されています。作成したときに' +
              '決めたパスコードを入力してください。'}
          </p>
          <label className="field">
            <span className="field__label">パスコード</span>
            <input
              className="input"
              type="password"
              autoComplete="current-password"
              autoFocus
              value={unlockPasscode}
              maxLength={128}
              enterKeyHint="done"
              onChange={(ev) => setUnlockPasscode(ev.target.value)}
              onKeyDown={(ev) => {
                /*
                 * **backupBusy を見る。** 下の「開く」ボタンには付いているのに
                 * ここに無かった。openBackupFile は PBKDF2 を 60 万回まわす
                 * （スマートフォンで 1 秒前後）ので、Enter を押しっぱなしにすると
                 * キーリピート（約 30ms）で数十件が並走し、端末が数十秒固まる。
                 * さらに先に終わった回の finally が backupBusy を落とすため、
                 * まだ走っている最中にシートを閉じられるようにもなる。
                 */
                if (ev.key === 'Enter' && !backupBusy && lockedFile && unlockPasscode) {
                  void handlePickRestore(lockedFile, unlockPasscode)
                }
              }}
            />
          </label>
          <Button
            variant="primary"
            icon="check"
            block
            busy={backupBusy}
            disabled={backupBusy || unlockPasscode.length === 0}
            onClick={() => {
              if (lockedFile) void handlePickRestore(lockedFile, unlockPasscode)
            }}
          >
            開く
          </Button>
        </div>
      </Sheet>

      {/*
        復元の確認。
        「残す」と「置き換える」を並べて出し、既定を作らない。
        置き換えは元に戻せないので、押し間違いで消えないようにする。
      */}
      <Sheet
        open={restorePreview !== null}
        title="バックアップから復元"
        onClose={() => {
          if (backupBusy) return
          setRestorePreview(null)
          setRestoreZip(null)
        }}
      >
        {restorePreview ? (
          <div className="stack">
            <Card variant="accent">
              <div className="card__title">このバックアップの中身</div>
              <div className="text-sm text-muted">
                <div>作成: {formatDateTime(restorePreview.createdAt)}</div>
                <div>会議: {restorePreview.meetingCount} 件</div>
                <div>音声: {formatBytes(restorePreview.audioBytes)}</div>
                {restorePreview.hasGlossary ? <div>用語集: あり</div> : null}
                {restorePreview.hasSettings ? <div>設定: あり</div> : null}
              </div>
            </Card>

            {restorePreview.existing > 0 ? (
              <Card variant="warn">
                <p className="text-sm">
                  このうち {restorePreview.existing}
                  {' 件は、同じ会議がすでにこの端末にあります。どちらを残すか選んでください。'}
                </p>
              </Card>
            ) : null}

            {restoreProgress !== null ? (
              <div className="stack stack--tight">
                <Progress value={restoreProgress} />
                <p className="text-xs text-subtle">復元しています… 画面を閉じないでください</p>
              </div>
            ) : null}

            <Button
              variant="primary"
              icon="check"
              block
              busy={backupBusy && restoreProgress !== null}
              disabled={backupBusy}
              onClick={() => void handleRestore('keep')}
            >
              いまのデータを残して追加する
            </Button>
            <Button
              variant="danger"
              icon="refresh"
              block
              disabled={backupBusy}
              onClick={() => void handleRestore('overwrite')}
            >
              同じ会議はバックアップで置き換える
            </Button>
            <p className="text-xs text-subtle">
              {'置き換えると、その会議に対してこの端末で行った修正（文字起こしの手直し・' +
                '話者の付け替え・メモ）は失われます。'}
            </p>
          </div>
        ) : null}
      </Sheet>

      <ConfirmSheet
        open={retentionAsk !== null}
        title={`${retentionAsk?.days ?? 0} 日より古い音声を削除しますか？`}
        message={
          retentionAsk
            ? `いま対象になるのは ${retentionAsk.count} 件（${formatBytes(retentionAsk.bytes)}）です。` +
              'これらの音声はすぐに削除され、元に戻せません。' +
              '文字起こし・打刻・まとめは残ります。' +
              '必要な音声は、先にバックアップを作ってください。'
            : ''
        }
        confirmLabel="設定して削除する"
        danger
        onConfirm={() => void applyRetention()}
        onCancel={() => setRetentionAsk(null)}
      />

      <ConfirmSheet
        open={confirmWipe}
        title="すべてのデータを削除しますか？"
        message="この端末に保存されている録音・打刻・文字起こし・話者と声紋・用語集・まとめ・設定のすべてが削除されます。この操作は取り消せません。必要なデータは先に書き出してください。なお、ダウンロード済みのモデルは残ります（消すには「文字起こしモデル」画面から削除してください）。"
        confirmLabel="すべて削除する"
        danger
        busy={wiping}
        onConfirm={() => void handleWipe()}
        onCancel={() => setConfirmWipe(false)}
      />

      <ConfirmSheet
        open={confirmCoi}
        title={
          sw.coiEnabled ? 'クロスオリジン分離を無効にしますか？' : 'クロスオリジン分離を有効にしますか？'
        }
        message="設定を変更するとアプリが再読み込みされます。録音中は行わないでください。問題が起きた場合はこの設定を戻してください。"
        confirmLabel="変更して再読み込み"
        onConfirm={() => void handleCoi()}
        onCancel={() => setConfirmCoi(false)}
      />
    </div>
  )
}
