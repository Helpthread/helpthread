/** Reply-mode formatting is honestly reported only when the Agent actually
 *  used it — checked by tag presence, not by diffing markup. */
export function hasRichFormatting(el: HTMLElement): boolean {
  return el.querySelector('b, strong, i, em, ul, ol, a') !== null
}

/** contenteditable's `innerText` reports a trailing newline for the last
 *  (empty) line — trim only trailing whitespace, keep interior formatting. */
export function normalizedInnerText(el: HTMLElement): string {
  return el.innerText.replace(/\s+$/, '')
}
