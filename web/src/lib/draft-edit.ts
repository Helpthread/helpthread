import type { DraftEdit } from './api-types.js'

/**
 * What to send with an approval, given the editor's current content.
 *
 * Returns `undefined` when nothing changed, so an unedited approval sends the
 * Assistant's exact stored body and is recorded as unedited.
 *
 * When the draft has an HTML body the edit MUST carry HTML too: the engine
 * keeps the stored value of any field left out, so a text-only edit would
 * still email the customer the old HTML, without the Agent's changes.
 */
export function buildDraftEdit(
  draft: { bodyHtml: string | null },
  original: { text: string; html: string },
  current: { text: string; html: string; hasFormatting: boolean },
): DraftEdit | undefined {
  if (current.text === original.text && current.html === original.html) return undefined
  if (draft.bodyHtml !== null || current.hasFormatting) {
    return { bodyText: current.text, bodyHtml: current.html }
  }
  return { bodyText: current.text }
}
