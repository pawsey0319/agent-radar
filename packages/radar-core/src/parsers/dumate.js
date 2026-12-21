import { redactSecrets, stripControl, uslice } from '../text.js'

/** Only call on the explicit session title field, never on a message or action. */
export function sessionTitle(value, ids) {
  if (typeof value !== 'string' || value.length > 4096) return
  const clean = stripControl(value.replace(/[\p{Bidi_Control}\p{Surrogate}\u200b\ufeff]/gu, '')).replace(/\s+/gu, ' ').trim()
  if (!clean || ids.some(id => typeof id === 'string' && (id === clean || (id.length >= 8 && clean.includes(id))))) return
  if (/[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}/iu.test(clean) || /^(?:local|ses|session|task)[_:-][\w.:-]+$/iu.test(clean) ||
      /^(?:[a-f\d]{16,}|\d+)$/iu.test(clean)) return
  if (/(?:^|\s)(?:\.{0,2}\/|~\/|[a-z]:\\|[a-z]+:\/\/)|[\w.-]+[\\/][\w.-]+/iu.test(clean) ||
      /^(?:[$#>]\s|(?:bash|sh|zsh|git|node|npm|pnpm|python\d*|curl|sudo|rm|ls|cat|cd|echo|osascript)\s)|[`|;&]|(?:^|\s)--[\w-]+/iu.test(clean)) return
  return uslice(redactSecrets(clean), 80)
}
