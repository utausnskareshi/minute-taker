/**
 * ハッシュによる画面遷移。
 *
 * GitHub Pages は SPA 用のリライトを設定できないので、
 * 履歴 API ではなくハッシュを使う。こうすると URL を直接開いても
 * サーバー側の設定なしで正しい画面に入れる。
 */

import { useCallback, useEffect, useState } from 'react'

export type Route =
  | { name: 'home' }
  | { name: 'record' }
  | { name: 'meetings' }
  | { name: 'meeting'; id: string }
  | { name: 'import' }
  | { name: 'settings' }
  | { name: 'diagnostics' }
  | { name: 'log' }
  | { name: 'models' }
  | { name: 'glossary' }
  | { name: 'people' }

export function parseHash(hash: string): Route {
  const path = hash.replace(/^#\/?/, '').split('?')[0] ?? ''
  const [head, ...rest] = path.split('/')

  switch (head) {
    case '':
      return { name: 'home' }
    case 'record':
      return { name: 'record' }
    case 'meetings':
      return { name: 'meetings' }
    case 'meeting': {
      const id = rest.join('/')
      return id ? { name: 'meeting', id } : { name: 'meetings' }
    }
    case 'import':
      return { name: 'import' }
    case 'settings':
      return { name: 'settings' }
    case 'diagnostics':
      return { name: 'diagnostics' }
    case 'log':
      return { name: 'log' }
    case 'models':
      return { name: 'models' }
    case 'glossary':
      return { name: 'glossary' }
    case 'people':
      return { name: 'people' }
    default:
      return { name: 'home' }
  }
}

export function routeToHash(route: Route): string {
  switch (route.name) {
    case 'home':
      return '#/'
    case 'meeting':
      return `#/meeting/${route.id}`
    default:
      return `#/${route.name}`
  }
}

export function navigate(route: Route | string): void {
  const hash = typeof route === 'string' ? route : routeToHash(route)
  if (location.hash === hash) return
  location.hash = hash
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseHash(location.hash))

  useEffect(() => {
    const onChange = () => setRoute(parseHash(location.hash))
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])

  return route
}

/** 端末の戻る操作を扱いたい画面用。 */
export function useGoBack(): () => void {
  return useCallback(() => {
    if (history.length > 1) history.back()
    else navigate({ name: 'home' })
  }, [])
}
