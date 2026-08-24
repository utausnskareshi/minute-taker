/** 画面の外枠とルーティング。 */

import { useEffect } from 'react'
import { formatDuration } from './core/format'
import { applyUpdate, swStore } from './pwa/register'
import { isActiveRecorderState, recordingStore } from './session/RecordingController'
import { useStore } from './state/store'
import { Button, Card, IconButton } from './ui/components/common'
import { Icon, type IconName } from './ui/components/Icon'
import { Toasts } from './ui/components/Toasts'
import { navigate, useGoBack, useRoute, type Route } from './ui/hooks/useRoute'
import { DiagnosticsScreen } from './ui/screens/DiagnosticsScreen'
import { HomeScreen } from './ui/screens/HomeScreen'
import { ImportScreen } from './ui/screens/ImportScreen'
import { LogScreen } from './ui/screens/LogScreen'
import { MeetingDetailScreen } from './ui/screens/MeetingDetailScreen'
import { MeetingsScreen } from './ui/screens/MeetingsScreen'
import { GlossaryScreen } from './ui/screens/GlossaryScreen'
import { PeopleScreen } from './ui/screens/PeopleScreen'
import { ModelsScreen } from './ui/screens/ModelsScreen'
import { RecordScreen } from './ui/screens/RecordScreen'
import { SettingsScreen } from './ui/screens/SettingsScreen'

const TITLES: Record<Route['name'], string> = {
  home: 'Minute Taker',
  record: '録音',
  meetings: '会議一覧',
  meeting: '会議の詳細',
  import: '音声の取り込み',
  settings: '設定',
  diagnostics: '端末診断',
  log: '動作ログ',
  models: '文字起こしモデル',
  glossary: '用語集',
  people: 'メンバーと声',
}

/** 戻るボタンを出す画面。 */
const WITH_BACK = new Set<Route['name']>([
  'meeting',
  'import',
  'diagnostics',
  'log',
  'settings',
  'models',
  'glossary',
  'people',
])

/** 下部ナビゲーションを出す画面。 */
const WITH_NAV = new Set<Route['name']>(['home', 'record', 'meetings'])

const NAV_ITEMS: { route: Route; label: string; icon: IconName }[] = [
  { route: { name: 'home' }, label: 'ホーム', icon: 'home' },
  { route: { name: 'record' }, label: '録音', icon: 'mic' },
  { route: { name: 'meetings' }, label: '一覧', icon: 'list' },
]

export function App() {
  const route = useRoute()
  const goBack = useGoBack()
  const sw = useStore(swStore)
  const snap = useStore(recordingStore)

  // 判定は RecordingController に集約（書き写すと必ずずれる）
  const isRecording = isActiveRecorderState(snap.state)
  const showNav = WITH_NAV.has(route.name)

  // 録音中はタイトルバーに経過時間を出す（他の画面にいても状況が分かる）
  useEffect(() => {
    const base = 'Minute Taker'
    document.title = isRecording
      ? `● ${formatDuration(snap.elapsedMs)} — ${base}`
      : route.name === 'home'
        ? base
        : `${TITLES[route.name]} — ${base}`
  }, [isRecording, snap.elapsedMs, route.name])

  return (
    <div className="app">
      <header className="app__header">
        {WITH_BACK.has(route.name) ? (
          <IconButton icon="chevronLeft" label="戻る" onClick={goBack} />
        ) : null}

        <h1 className="app__title">{TITLES[route.name]}</h1>

        {isRecording && route.name !== 'record' ? (
          <button
            type="button"
            className="badge badge--danger"
            onClick={() => navigate({ name: 'record' })}
          >
            <span className="rec__dot" style={{ width: 8, height: 8 }} />
            <span className="mono">{formatDuration(snap.elapsedMs)}</span>
          </button>
        ) : null}

        {route.name !== 'settings' ? (
          <IconButton
            icon="settings"
            label="設定"
            onClick={() => navigate({ name: 'settings' })}
          />
        ) : null}
      </header>

      <main className={`app__main ${showNav ? 'app__main--with-nav' : ''}`}>
        {/* 更新の案内。録音中は勝手にリロードしないよう案内だけ出す */}
        {sw.updateReady ? (
          <Card variant="accent" className="stack stack--tight">
            <div className="row row--between" style={{ gap: 10 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontWeight: 700 }}>新しいバージョンがあります</div>
                <div className="text-xs text-muted">
                  {isRecording
                    ? '録音が終わってから更新してください。'
                    : '更新すると再読み込みされます。'}
                </div>
              </div>
              <Button
                size="sm"
                variant="primary"
                disabled={isRecording}
                onClick={() => void applyUpdate()}
              >
                更新
              </Button>
            </div>
          </Card>
        ) : null}

        <div style={{ marginTop: sw.updateReady ? 16 : 0 }}>
          <Screen route={route} />
        </div>
      </main>

      {showNav ? (
        <nav className="nav" aria-label="メインナビゲーション">
          {NAV_ITEMS.map((item) => {
            const current = item.route.name === route.name
            return (
              <button
                key={item.route.name}
                type="button"
                className="nav__item"
                aria-current={current ? 'page' : undefined}
                onClick={() => navigate(item.route)}
              >
                <Icon name={item.icon} />
                <span>{item.label}</span>
                {item.route.name === 'record' && isRecording ? (
                  <span className="rec__dot nav__badge" aria-hidden="true" />
                ) : null}
              </button>
            )
          })}
        </nav>
      ) : null}

      <Toasts />
    </div>
  )
}

function Screen({ route }: { route: Route }) {
  switch (route.name) {
    case 'home':
      return <HomeScreen />
    case 'record':
      return <RecordScreen />
    case 'meetings':
      return <MeetingsScreen />
    case 'meeting':
      return <MeetingDetailScreen id={route.id} />
    case 'import':
      return <ImportScreen />
    case 'settings':
      return <SettingsScreen />
    case 'diagnostics':
      return <DiagnosticsScreen />
    case 'log':
      return <LogScreen />
    case 'models':
      return <ModelsScreen />
    case 'glossary':
      return <GlossaryScreen />
    case 'people':
      return <PeopleScreen />
  }
}
