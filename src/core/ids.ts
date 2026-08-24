/** ID 生成。 */

/**
 * UUID v4 を返す。
 * crypto.randomUUID は HTTPS/localhost の secure context でのみ使えるため、
 * 念のため getRandomValues へのフォールバックを持つ。
 */
export function uuid(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()

  if (c && typeof c.getRandomValues === 'function') {
    const b = c.getRandomValues(new Uint8Array(16))
    b[6] = (b[6]! & 0x0f) | 0x40 // version 4
    b[8] = (b[8]! & 0x3f) | 0x80 // variant 10
    const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
  }

  // 最後の手段（secure context ではないため録音自体も動かないが、クラッシュは避ける）
  return `fallback-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 会議 ID。日時が先頭に来るので IndexedDB のキー順＝時系列順になり、
 * ログを見たときも人が読める。
 */
export function meetingId(at: number = Date.now()): string {
  const d = new Date(at)
  const p = (n: number, w = 2) => String(n).padStart(w, '0')
  const stamp =
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  return `mtg-${stamp}-${Math.random().toString(36).slice(2, 8)}`
}

/** 短いランダム ID（マーカーやセグメントなど、会議内で一意で十分なもの）。 */
export function shortId(prefix = ''): string {
  const c = globalThis.crypto
  let rand: string
  if (c && typeof c.getRandomValues === 'function') {
    rand = Array.from(c.getRandomValues(new Uint8Array(6)), (x) =>
      x.toString(36).padStart(2, '0'),
    ).join('')
  } else {
    rand = Math.random().toString(36).slice(2, 14)
  }
  return prefix ? `${prefix}-${rand}` : rand
}
