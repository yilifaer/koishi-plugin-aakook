// Small helpers unrelated to business rules: id normalisation, masking, time formatting, abortable sleep.
// Copied from koishi-plugin-aaqqbot (same author, MIT) and trimmed to what this plugin needs.

/** Full-width digits/letters to half-width, trimmed. */
export function toHalfWidth(value: string): string {
  return value.replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, ' ').trim()
}

const QQ_PATTERN = /^[1-9]\d{4,10}$/

/**
 * Normalise a QQ number or QQ group number to a 5-11 digit ASCII string; null when invalid.
 * Accepts numbers (unquoted in YAML), full-width digits and surrounding whitespace.
 */
export function normalizeId(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return null
    value = String(value)
  }
  if (typeof value !== 'string') return null
  const text = toHalfWidth(value)
  return QQ_PATTERN.test(text) ? text : null
}

/**
 * KOOK ids (user, guild, channel, role) are decimal strings in the API but numbers in some adapter
 * payloads (`roles`, `role_id`). Always compare as strings. Returns null when not a plain digit string.
 */
export function normalizeKookId(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) return null
    value = String(value)
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  return /^\d{1,32}$/.test(text) ? text : null
}

export function normalizeIdList(values: readonly unknown[] | undefined): string[] {
  const result = new Set<string>()
  for (const value of values ?? []) {
    const id = normalizeId(value)
    if (id) result.add(id)
  }
  return [...result]
}

/** `12345678` -> `12****78` (used for QQ numbers in every user-visible text and log). */
export function maskId(id: string): string {
  if (id.length <= 4) return '****'
  return `${id.slice(0, 2)}****${id.slice(-2)}`
}

/** Fill `{name}` placeholders; unknown placeholders are kept as is. */
export function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? values[key] : whole))
}

// Written as \u escapes on purpose: invisible characters pasted literally get lost in review.
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u3164\u115F\u1160\uFFA0\u180E\u034F]/g

/** Strip zero-width and filler characters and surrounding whitespace (including full-width space). */
export function cleanName(text: string): string {
  return (text ?? '').replace(INVISIBLE, '').trim()
}

/** `name#1234` as shown to people; falls back to the id. */
export function kookTag(user: { username?: string; identify_num?: string; id?: string } | null | undefined): string {
  if (!user) return '?'
  const name = cleanName(user.username ?? '')
  if (!name) return user.id ?? '?'
  return user.identify_num ? `${name}#${user.identify_num}` : name
}

const BEIJING = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Shanghai', hour12: false,
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})

/** `9月27日 19:30` in Beijing time, independent of the machine's time zone. */
export function formatBeijing(time: number): string {
  const parts = Object.fromEntries(BEIJING.formatToParts(new Date(time)).map((p) => [p.type, p.value]))
  const hour = parts.hour === '24' ? '00' : parts.hour
  return `${Number(parts.month)}月${Number(parts.day)}日 ${hour}:${parts.minute}`
}

export class AbortedError extends Error {
  constructor() {
    super('aborted')
    this.name = 'AbortedError'
  }
}

/** Wait `ms`; rejects with AbortedError as soon as `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new AbortedError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new AbortedError()
}

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = []
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size))
  return result
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Length in characters (an emoji counts as 1). */
export function charLength(text: string): number {
  return Array.from(text).length
}

/** Split a long text into messages of at most `max` characters, preferring blank lines, then newlines. */
export function splitMessage(text: string, max = 1500): string[] {
  if (charLength(text) <= max) return [text]
  const parts: string[] = []
  let current = ''
  const push = (piece: string, sep: string) => {
    if (current && charLength(current) + charLength(sep) + charLength(piece) <= max) {
      current += sep + piece
      return
    }
    if (current) parts.push(current)
    current = piece
  }
  for (const [blockIndex, block] of text.split(/\n{2,}/).entries()) {
    const blockSep = blockIndex === 0 ? '' : '\n\n'
    if (charLength(block) <= max) {
      push(block, blockSep)
      continue
    }
    for (const [lineIndex, line] of block.split('\n').entries()) {
      const sep = lineIndex === 0 ? blockSep : '\n'
      if (charLength(line) <= max) {
        push(line, sep)
        continue
      }
      const chars = Array.from(line)
      for (let i = 0; i < chars.length; i += max) push(chars.slice(i, i + max).join(''), i === 0 ? sep : '')
    }
  }
  if (current) parts.push(current)
  return parts
}

/** A target written as `kook:<id>` / `qq:<number>`; null when it has no prefix or the id is bad. */
export function parseTarget(text: string): { kind: 'kook' | 'qq'; id: string } | null {
  const match = /^(kook|qq):(\d{1,32})$/i.exec((text ?? '').trim())
  if (!match) return null
  return { kind: match[1].toLowerCase() as 'kook' | 'qq', id: match[2] }
}
