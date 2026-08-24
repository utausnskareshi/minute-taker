/** 汎用の小さな UI 部品。スタイルは styles/global.css 側に置いている。 */

import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { Icon, type IconName } from './Icon'

// ---------------------------------------------------------------------------
// ボタン
// ---------------------------------------------------------------------------

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'danger' | 'ghost'
  size?: 'sm' | 'md' | 'lg'
  block?: boolean
  icon?: IconName
  /** 処理中の表示。true の間は自動で disabled になる。 */
  busy?: boolean
}

export function Button({
  variant = 'default',
  size = 'md',
  block,
  icon,
  busy,
  children,
  className,
  disabled,
  type = 'button',
  ...rest
}: ButtonProps) {
  const classes = [
    'btn',
    variant !== 'default' ? `btn--${variant}` : '',
    size !== 'md' ? `btn--${size}` : '',
    block ? 'btn--block' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <button type={type} className={classes} disabled={disabled || busy} {...rest}>
      {busy ? <span className="spinner" /> : icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  )
}

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: IconName
  /** スクリーンリーダー向けの説明。必須。 */
  label: string
}

export function IconButton({ icon, label, className, type = 'button', ...rest }: IconButtonProps) {
  return (
    <button
      type={type}
      className={`icon-btn ${className ?? ''}`}
      aria-label={label}
      title={label}
      {...rest}
    >
      <Icon name={icon} />
    </button>
  )
}

// ---------------------------------------------------------------------------
// 表示要素
// ---------------------------------------------------------------------------

export function Card({
  children,
  variant,
  className,
}: {
  children: ReactNode
  variant?: 'accent' | 'warn' | 'danger'
  className?: string
}) {
  return (
    <div className={`card ${variant ? `card--${variant}` : ''} ${className ?? ''}`}>{children}</div>
  )
}

export function Badge({
  children,
  variant,
}: {
  children: ReactNode
  variant?: 'accent' | 'warn' | 'danger' | 'ok'
}) {
  return <span className={`badge ${variant ? `badge--${variant}` : ''}`}>{children}</span>
}

export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <h2 className="section-title">
      <span>{children}</span>
      {aside}
    </h2>
  )
}

export function EmptyState({
  icon = 'file',
  title,
  description,
  action,
}: {
  icon?: IconName
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="empty">
      <Icon name={icon} />
      <p style={{ fontWeight: 600, color: 'var(--fg-muted)' }}>{title}</p>
      {description ? <p className="text-sm">{description}</p> : null}
      {action}
    </div>
  )
}

export function Progress({ value }: { value: number }) {
  // NaN が来ると width: NaN% になって表示が壊れるため 0 に丸める
  const safe = Number.isFinite(value) ? value : 0
  const pct = Math.round(Math.max(0, Math.min(1, safe)) * 100)
  return (
    <div className="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className="progress__fill" style={{ width: `${pct}%` }} />
    </div>
  )
}

// ---------------------------------------------------------------------------
// 入力
// ---------------------------------------------------------------------------

/**
 * 見出し付きの入力欄。
 *
 * ## ボタンの集まりを包むときは group を立てる
 *
 * 既定では `<label>` で包む。入力欄ひとつなら、見出しをタップすると
 * そこへ入力を移せて都合がよい。
 *
 * **ただし `<button>` もラベルの対象になる。** ボタンの集まり（Segmented など）を
 * 包んだまま見出しをタップすると、ブラウザが **先頭のボタンを押す**。
 * 録音画面の「主な言語」で実際に起きていた——English を選んだあとに見出しを
 * タップすると黙って日本語に戻り、その録音は違う言語で文字起こしされる。
 * 利用者からは原因が分からない。
 *
 * Segmented は自分で `role="group" aria-label` を持っているので、
 * 包む必要そのものが無い。group を立てて `<div>` にすること。
 */
export function Field({
  label,
  hint,
  children,
  group = false,
}: {
  label: string
  hint?: string
  children: ReactNode
  /** 子が入力欄ひとつではなく、ボタンの集まりのとき true。 */
  group?: boolean
}) {
  const body = (
    <>
      <span className="field__label">{label}</span>
      {children}
      {hint ? <span className="field__hint">{hint}</span> : null}
    </>
  )
  // label にすると見出しのタップが先頭のボタンを押してしまう
  if (group) return <div className="field">{body}</div>
  return <label className="field">{body}</label>
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  )
}

/**
 * 設定 1 行。トグルや選択肢を右側に置く。
 * children を渡さなければ説明だけの行になる。
 */
export function SettingRow({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children?: ReactNode
}) {
  return (
    <div className="setting">
      <div className="setting__body">
        <div className="setting__title">{title}</div>
        {description ? <div className="setting__desc">{description}</div> : null}
      </div>
      {children}
    </div>
  )
}

/**
 * 排他の選択肢を横に並べる。
 *
 * **`<label>` の中に置かないこと。** 中身は `<button>` で、ボタンはラベルの
 * 対象になるため、見出しをタップすると先頭の選択肢が押される。
 * この部品は自分で `role="group" aria-label` を持つので包む必要は無い。
 * Field と組むときは `group` を立てる。
 */
export function Segmented<T extends string | number>({
  value,
  options,
  onChange,
  label,
  disabled = false,
}: {
  value: T
  options: { value: T; label: string }[]
  onChange: (next: T) => void
  label: string
  /** 押せなくする。取り返しのつかない操作を伴う設定で使う。 */
  disabled?: boolean
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          className="segmented__option"
          aria-pressed={option.value === value}
          disabled={disabled}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 一覧項目
// ---------------------------------------------------------------------------

export function ListItem({
  onClick,
  children,
  trailing,
}: {
  onClick?: () => void
  children: ReactNode
  trailing?: ReactNode
}) {
  const content = (
    <>
      <div className="list__body">{children}</div>
      {trailing ?? (onClick ? <span className="list__chevron"><Icon name="chevronRight" /></span> : null)}
    </>
  )

  if (!onClick) return <div className="list__item">{content}</div>
  return (
    <button type="button" className="list__item" onClick={onClick}>
      {content}
    </button>
  )
}
