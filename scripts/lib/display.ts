import { requireSafe, panelRow, TTL_LABELS, supported } from './model.ts'
import type { Row } from './model.ts'

// Xorek uses quoted DNS presentation in both the TXT editor and the list.
export function parseTxt(text: string): string {
  let at = 0,
    chunks = 0
  const octets: number[] = []
  while (at < text.length) {
    if (/\s/.test(text[at])) {
      at++
      continue
    }
    requireSafe(text[at++] === '"', 'UNQUOTED_PANEL_TXT')
    chunks++
    let closed = false
    while (at < text.length) {
      let ch = text[at++]
      if (ch === '"') {
        closed = true
        break
      }
      if (ch === '\\') {
        if (/^\d{3}/.test(text.slice(at, at + 3))) {
          const n = Number(text.slice(at, at + 3))
          requireSafe(n < 256, 'BAD_TXT_ESCAPE')
          octets.push(n)
          at += 3
          continue
        }
        requireSafe(at < text.length, 'BAD_TXT_ESCAPE')
        ch = text[at++]
      }
      if (/[\uD800-\uDBFF]/.test(ch)) ch += text[at++]
      requireSafe(ch.isWellFormed(), 'INVALID_TXT_ENCODING')
      octets.push(...Buffer.from(ch))
    }
    requireSafe(closed, 'UNCLOSED_PANEL_TXT')
  }
  requireSafe(chunks, 'EMPTY_PANEL_TXT')
  const parsed = Buffer.from(octets).toString('utf8')
  requireSafe(Buffer.from(parsed).equals(Buffer.from(octets)), 'INVALID_TXT_ENCODING')
  return parsed
}
export function displayValue(r: Row) {
  if (r.type === 'CNAME') return r.value.replace(/\.$/, '')
  return r.type === 'TXT' ? '"' + r.value.replace(/["\\]/g, '\\$&') + '"' : r.value
}
export type RawRow = {
  name: string
  type: string
  value: string
  ttl: number
  priority?: string
  truncated?: boolean
}
export function decodeRow(r: RawRow, zone: string) {
  const type = r.type.toUpperCase()
  requireSafe(!r.truncated, 'TRUNCATED_ROW')
  return panelRow(
    {
      name: r.name,
      type,
      ttl: r.ttl,
      priority: r.priority,
      value: type === 'TXT' ? parseTxt(r.value) : r.value,
    },
    zone
  )
}
export function formRow(name: string, type: string, value: string, ttlLabel: string, zone: string) {
  const ttl = Array.from(TTL_LABELS).find(([, label]) => label === ttlLabel)?.[0]
  requireSafe(ttl && supported.some((t) => t === type), 'UNKNOWN_EDITOR_FIELDS')
  return decodeRow({ name: name || '@', type, value, ttl }, zone)
}
