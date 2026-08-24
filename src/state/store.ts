/**
 * 最小限の外部ストア。
 *
 * 状態管理ライブラリを入れない代わりに useSyncExternalStore と組む。
 * getSnapshot は「変化していなければ同一参照」を返す必要があるため、
 * set のときだけ新しいオブジェクトを作る。
 */

import { useSyncExternalStore } from 'react'

export interface Store<T> {
  get(): T
  set(next: T | ((prev: T) => T)): void
  /** 部分更新。値が変わらなければ通知しない。 */
  patch(partial: Partial<T>): void
  subscribe(listener: () => void): () => void
}

export function createStore<T extends object>(initial: T): Store<T> {
  let value = initial
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const fn of listeners) {
      try {
        fn()
      } catch {
        /* リスナの失敗で他のリスナを止めない */
      }
    }
  }

  return {
    get: () => value,

    set(next) {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(value) : next
      if (resolved === value) return
      value = resolved
      notify()
    },

    patch(partial) {
      let changed = false
      for (const key of Object.keys(partial) as (keyof T)[]) {
        if (!Object.is(value[key], partial[key])) {
          changed = true
          break
        }
      }
      if (!changed) return
      value = { ...value, ...partial }
      notify()
    },

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** ストア全体を購読する。 */
export function useStore<T extends object>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get)
}

/**
 * ストアの一部だけを購読する。
 * selector の結果が変わらない限り再レンダリングされない。
 */
export function useStoreSelector<T extends object, S>(
  store: Store<T>,
  selector: (state: T) => S,
): S {
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.get()),
    () => selector(store.get()),
  )
}
