'use server'

/**
 * Saved-reply authoring. Every call goes through the acting-Agent path in
 * `api.ts`, which verifies the session itself, and the engine enforces the
 * admin role, so there is no separate check here (same as `agent-actions.ts`).
 */

import { revalidatePath } from 'next/cache'
import { ApiError, createSavedReply, deleteSavedReply, patchSavedReply } from './api'

export interface SavedReplyActionResult {
  ok: boolean
  code?: string
  message?: string
}

async function run(
  mailboxId: string,
  call: () => Promise<unknown>,
): Promise<SavedReplyActionResult> {
  try {
    await call()
    revalidatePath(`/mailbox/${mailboxId}/settings/saved-replies`)
    return { ok: true }
  } catch (error) {
    if (error instanceof ApiError) {
      return { ok: false, code: error.code, message: error.message }
    }
    return { ok: false, code: 'network', message: 'Could not reach the server.' }
  }
}

export async function createSavedReplyAction(
  mailboxId: string,
  input: { name: string; bodyText: string },
): Promise<SavedReplyActionResult> {
  return run(mailboxId, () => createSavedReply(mailboxId, input))
}

export async function patchSavedReplyAction(
  mailboxId: string,
  replyId: string,
  input: { name?: string; bodyText?: string; bodyHtml?: null },
): Promise<SavedReplyActionResult> {
  return run(mailboxId, () => patchSavedReply(mailboxId, replyId, input))
}

export async function deleteSavedReplyAction(
  mailboxId: string,
  replyId: string,
): Promise<SavedReplyActionResult> {
  return run(mailboxId, () => deleteSavedReply(mailboxId, replyId))
}
