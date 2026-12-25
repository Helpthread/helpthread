/**
 * `/api/v1/conversations/{id}/merge`: join two of a customer's conversations
 * (specs/api/agent-inbox-v1.md §4k).
 *
 * The acting Agent needs access to both conversations' mailboxes. One they
 * can't see answers exactly like one that doesn't exist.
 */

import type { AgentRecord, AgentStore } from '../store/agents.js'
import type { ConversationStore } from '../store/conversations.js'
import { parseJsonBody, toConversationSummaryJson } from './conversations.js'
import { apiError, json } from './responses.js'
import { isUuid } from './uuid.js'

export interface MergeDeps {
  store: ConversationStore
  agentStore: AgentStore
  supportAddress: string
}

const noIdentity = () => apiError(401, 'unauthorized', 'Missing or invalid Agent identity.')
const notFound = () => apiError(404, 'not_found', 'No conversation with that id.')

/** The mailboxes `agent` can see; `null` means all of them. */
async function mailboxIdsOf(agent: AgentRecord, deps: MergeDeps): Promise<string[] | null> {
  if (agent.role === 'admin') return null
  return (await deps.agentStore.listAgentMailboxIds(agent.id)) ?? []
}

/** Whether the Agent can see it and it isn't spam, which can't be merged either way. */
async function canMerge(
  id: string,
  mailboxIds: string[] | null,
  deps: MergeDeps,
): Promise<boolean> {
  if (!isUuid(id)) return false
  const conversation = await deps.store.getConversation(id, { includeDeleted: false })
  if (conversation === null || conversation.status === 'spam') return false
  return (
    mailboxIds === null ||
    conversation.mailboxId === null ||
    mailboxIds.includes(conversation.mailboxId)
  )
}

/** `GET`: the conversations that can be merged into this one. */
export async function handleListMergeCandidates(
  id: string,
  actingAgent: AgentRecord | null,
  deps: MergeDeps,
): Promise<Response> {
  if (actingAgent === null) return noIdentity()
  const mailboxIds = await mailboxIdsOf(actingAgent, deps)
  if (!(await canMerge(id, mailboxIds, deps))) return notFound()
  const conversations = await deps.store.listMergeCandidates(id, mailboxIds)
  return json(200, { conversations: conversations.map(toConversationSummaryJson) })
}

/** `POST`: move the messages of the conversation named in the body into this one. */
export async function handleMergeConversation(
  id: string,
  actingAgent: AgentRecord | null,
  request: Request,
  deps: MergeDeps,
): Promise<Response> {
  if (actingAgent === null) return noIdentity()
  const mailboxIds = await mailboxIdsOf(actingAgent, deps)
  if (!(await canMerge(id, mailboxIds, deps))) return notFound()

  const body = await parseJsonBody(request)
  const sourceId = body.ok
    ? (body.value as { conversationId?: unknown } | null)?.conversationId
    : undefined
  if (typeof sourceId !== 'string' || !isUuid(sourceId)) {
    return apiError(400, 'validation_failed', 'conversationId must be the id of a conversation.')
  }
  if (sourceId.toLowerCase() === id.toLowerCase()) {
    return apiError(400, 'validation_failed', "A conversation can't be merged into itself.")
  }
  if (!(await canMerge(sourceId, mailboxIds, deps))) return notFound()

  const merged = await deps.store.mergeConversation({
    targetId: id.toLowerCase(),
    sourceId: sourceId.toLowerCase(),
    agentId: actingAgent.id,
    supportAddress: deps.supportAddress,
  })
  if (merged === null) return notFound()
  if (merged === 'different-customer') {
    return apiError(
      400,
      'validation_failed',
      'Only conversations with the same customer can be merged.',
    )
  }
  if (merged === 'undelivered-reply') {
    return apiError(
      409,
      'conflict',
      "That conversation belongs to another mailbox, and has a reply that hasn't been delivered or a draft waiting for review. Finish that first, or open it and merge this one into it instead.",
    )
  }
  return json(200, toConversationSummaryJson(merged))
}
