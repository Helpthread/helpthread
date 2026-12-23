'use client'

/**
 * The ONE place inbound email HTML is rendered (spec §5: `bodyHtml` is
 * untrusted, unsanitized, attacker-controlled — a stored-XSS vector against
 * the Agent). Every byte passes through DOMPurify in the browser before it
 * touches the DOM, inside a container that constrains layout blowouts.
 * Remote images are stripped for now (a click-to-load affordance is a later
 * increment) — an inbound `<img>` is also a tracking pixel aimed at the
 * Agent.
 */

import DOMPurify from 'dompurify'
import { useMemo } from 'react'

/** The one sanitizer config. Exported for the draft editor, which seeds a contenteditable. */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    // Every element or attribute that makes the browser fetch a remote
    // resource or overlay the app is stripped, not just <img>: table
    // `background`, media `poster`/`src`, and `<dialog open>` all survive
    // the html profile otherwise.
    FORBID_TAGS: [
      'img',
      'style',
      'form',
      'input',
      'button',
      'video',
      'audio',
      'source',
      'track',
      'picture',
      'dialog',
    ],
    FORBID_ATTR: ['style', 'background', 'poster', 'srcset', 'popover'],
  })
}

/** Whether {@link sanitizeHtml} drops anything from `html`, so what is shown is less than what is stored. */
export function hidesContent(html: string): boolean {
  sanitizeHtml(html)
  if (DOMPurify.removed.length > 0) return true
  // DOMPurify only walks the body, so a stylesheet in <head> isn't in `removed`.
  return parseInert(html).head.querySelector('style, link') !== null
}

/** The words {@link SanitizedHtml} shows for `html`, with each block or `<br>` starting a new line. */
export function visibleText(html: string): string {
  const { body } = parseInert(sanitizeHtml(html))
  for (const el of body.querySelectorAll('br, p, div, li, tr, blockquote, pre, h1, h2, h3, h4')) {
    el.before('\n')
    el.after('\n')
  }
  return body.textContent ?? ''
}

/** Parses without running scripts or fetching anything. */
function parseInert(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
}

export function SanitizedHtml({ html }: { html: string }) {
  const clean = useMemo(() => sanitizeHtml(html), [html])

  return (
    <div
      style={{ maxWidth: '72ch', overflowWrap: 'break-word' }}
      // Sanitized by `sanitizeHtml` above — this is the sanctioned sink.
      // biome-ignore lint/security/noDangerouslySetInnerHtml: DOMPurify-sanitized by sanitizeHtml above; spec §5's required pattern
      dangerouslySetInnerHTML={{ __html: clean }}
    />
  )
}
