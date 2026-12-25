/**
 * `ConversationStore` — persistence for conversations and their threads.
 *
 * A conversation has many threads; a thread is exactly ONE message (inbound
 * customer mail, or outbound agent/assistant mail). This is the layer the
 * inbound threading decision (`src/mail/thread.ts`, `decideThreading`) lands
 * on: `{ kind: 'new' }` becomes a {@link createConversation} call,
 * `{ kind: 'append', conversationId, threadId }` becomes an {@link
 * appendThread} call. The `conversationId`/`threadId` pair minted here for a
 * new conversation's first outbound reply is exactly what later gets signed
 * into that reply's `Message-ID` via `mintReplyMessageId`
 * (`src/mail/reply-token.ts`) — this module is the source of the ids that
 * token embeds, not the other way around.
 *
 * **Threading decisions still live in `src/mail/thread.ts`.** This module does
 * not decide *which* conversation a message belongs to — it persists the
 * decision it is handed and enforces what happens at the storage layer when
 * that target is closed, deleted, or missing. `decideThreading` is a pure
 * function with no I/O (specs/mail/threading.md §3) precisely so it stays
 * fixture-testable in isolation; this module is where the I/O and the
 * storage-side policy happen.
 *
 * ## Resolving specs/mail/threading.md §5's open questions
 *
 * - **A valid token to a CLOSED (or SPAM) conversation** → {@link
 *   appendThread} inserts the thread AND reopens the conversation (`status`
 *   to `'active'`; spec §4a). Per CHARTER.md §1, a customer replying to a
 *   resolved ticket must not fall on the floor or spawn a duplicate. A
 *   `pending` conversation deliberately STAYS `pending`: `pending` is an
 *   Agent statement (spec §2 — "nothing sets it automatically in v1"), and
 *   flipping it on new mail would be exactly such an automatic set.
 * - **A valid token to a DELETED conversation** → inserts NOTHING and returns
 *   `{ ok: false, reason: 'deleted' }`. Unlike the closed case there is no
 *   live target to reopen; the ingest pipeline falls back to a fresh
 *   conversation, so the mail is never dropped (CHARTER.md invariant #1) but
 *   also never written into a conversation an operator intentionally removed.
 * - **A valid token whose conversation doesn't exist at all** — never observed
 *   in practice, since a token only exists if `createConversation` minted the
 *   ids it carries, but not assumable away, since inputs here are only as
 *   trustworthy as the caller → returns `{ ok: false, reason: 'not-found' }`,
 *   the same "don't crash, don't silently drop, tell the caller" shape.
 *
 * All three are enforced inside a single transaction per {@link appendThread}
 * call — see its doc comment for the concurrency reasoning.
 *
 * ## Send idempotency + delivery leasing
 *
 * Migration 003 adds three outbound-only columns this module exposes:
 * `idempotency_key`, `send_envelope`, and `claimed_until` (see that
 * migration's doc comment in `src/db/migrate.ts` for the schema rationale).
 * {@link appendThread} implements the atomic get-or-insert a caller-supplied
 * idempotency key needs: `INSERT ... ON CONFLICT (conversation_id,
 * idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`,
 * falling back to a `SELECT` when the insert is skipped — both inside the SAME
 * transaction that already holds the conversation row's `FOR UPDATE` lock, so
 * a concurrent retry with the same key is serialized rather than racing.
 *
 * {@link AppendResult}'s `created` flag tells the caller (`src/mail/send.ts`)
 * which case happened: `true` for a fresh insert (no key, or a key never seen
 * before), `false` when an existing row was found — at which point `thread`
 * carries that row's ALREADY-PERSISTED `messageId` and `sendEnvelope`, which a
 * retry must reuse verbatim rather than re-minting or recomputing.
 *
 * {@link ConversationStore.claimThreadForDelivery} and {@link
 * ConversationStore.releaseThreadLease} are the lease pair a keyed retry or
 * the delivery worker (`src/mail/delivery-worker.ts`) uses so at most one
 * in-flight attempt is ever sending a given outbound thread.
 *
 * ## Transaction-scoped cores
 *
 * {@link createConversationInTx} and {@link appendThreadInTx} are the bodies
 * of the corresponding `ConversationStore` methods, factored out to accept an
 * externally-supplied `tx: Queryable` instead of opening their own
 * `db.transaction(...)`. The public methods are thin wrappers, so behavior is
 * unchanged. They are exported so a caller that must commit this write
 * atomically alongside a DIFFERENT store's write — the ingest pipeline's
 * store-write + delivery-ledger `received → stored` transition
 * (inbound-ingestion.md §4) — can run both inside ONE transaction it opens
 * itself (`src/mail/ingest.ts`). A transaction opened by one `db.transaction`
 * call cannot be joined by a second, separate call, which is why this
 * composition is otherwise impossible.
 *
 * ## The actor model + draft lifecycle
 *
 * (specs/modules/substrate-v1.md §2, migration 021. "Module" here means an
 * out-of-process Helpthread extension, never the legal "plugin exception"
 * phrase CHARTER.md §7 uses.)
 *
 * Every thread carries `author_kind` (`'customer'|'agent'|'assistant'`) plus
 * nullable author identity. {@link insertThread} DERIVES it from `direction`
 * when the caller supplies none — `inbound` → `'customer'`, `outbound`/`note`
 * → `'agent'` — the same "coerce a sensible default, let an explicit value
 * override" shape `deliveryStatus` already used. This is why every existing
 * caller (`src/mail/ingest.ts`, `src/mail/send.ts`, `src/api/conversations.ts`'s
 * notes handler) works with zero edits: none author assistant rows. Only
 * {@link ConversationStore.appendDraft} passes `authorKind: 'assistant'`
 * explicitly.
 *
 * A draft is an outbound thread with `draft_status = 'awaiting_review'` — no
 * `send_envelope`, no `message_id`, and critically `delivery_status = NULL`
 * (spec §2's CHECK: an unapproved draft must be structurally invisible to the
 * delivery worker). {@link insertThread}'s `deliveryStatus ?? 'pending'`
 * outbound coercion is draft-aware: an insert carrying `draftStatus:
 * 'awaiting_review'` — the only draft-status value ever INSERTed fresh, since
 * `'approved'`/`'discarded'` arrive only via {@link
 * ConversationStore.resolveDraft}'s UPDATE — skips the coercion and leaves
 * `delivery_status NULL`, so a draft is never silently armed for delivery.
 *
 * {@link ConversationStore.appendDraft} reuses {@link appendThreadInTx} — same
 * not-found/deleted policy, same `FOR UPDATE` lock, same idempotency-key
 * get-or-insert — with one explicit carve-out: a draft insert
 * (`thread.draftStatus !== undefined`) causes NO reopen and NO `updated_at`
 * bump, stronger than even a note (spec §6: "an assistant call can never
 * directly cause outbound mail"; posting a draft is not activity the way a
 * note or a real reply is — approval is). Every other row's reopen/bump
 * behavior is byte-identical to before.
 */

import type { Db, Queryable, SqlValue } from '../db/client.js'
import { insertThreadAttachmentsInTx, type NewThreadAttachment } from './attachments.js'
import { appendOutboxEventInTx } from './event-outbox.js'

/**
 * A snapshot of the mail headers an outbound reply was sent with:
 * recipients, subject, and the `References` chain. Persisted VERBATIM into
 * `threads.send_envelope` at insert and read back unchanged on every retry —
 * never recomputed from the conversation's current state (migration 003's
 * doc comment explains why: recomputing `references` could silently absorb
 * inbound mail that arrived between the original attempt and the retry).
 */
export interface SendEnvelope {
  to: string[]
  cc?: string[]
  subject: string
  references?: string[]
}

/** The actor kind that authored a thread (HT-68; specs/plugins/substrate-v1.md §2). `'customer'` for inbound mail, `'agent'` for human-authored outbound/notes, `'assistant'` for an AI-authored draft. */
export type ThreadAuthorKind = 'customer' | 'agent' | 'assistant'

/** A draft's lifecycle state (HT-68; spec §2) — `null` on every non-draft thread. */
export type DraftStatus = 'awaiting_review' | 'approved' | 'discarded'

/** One message to be persisted as a new thread — inbound customer mail, or outbound agent/assistant mail. */
export interface NewThread {
  /**
   * Caller-supplied thread id (a v4 UUID), for outbound threads whose id
   * must be known BEFORE the row is inserted — the outbound `Message-ID`
   * embeds a signed token over `{conversationId, threadId}`
   * (specs/mail/sending.md §2's "id/token knot"), so `mintReplyMessageId`
   * must run before this insert, not after it. When omitted, the database's
   * `gen_random_uuid()` default generates the id (the inbound path, which
   * has no such circularity).
   */
  id?: string
  /** `'note'` (v1.1, HT-28) is Agent-only context — never emailed, no delivery concept; see spec §4c. */
  direction: 'inbound' | 'outbound' | 'note'
  /**
   * The RFC `Message-ID` of this message, verbatim. For an inbound
   * message this is whatever the sending client wrote (or `null` if
   * absent). For an outbound message this is the reply token minted by
   * `mintReplyMessageId` (`src/mail/reply-token.ts`) — the value that,
   * signed, is what makes a future reply to this thread threadable at
   * all.
   */
  messageId: string | null
  /** The `In-Reply-To` header of this message, verbatim, if present. */
  inReplyTo?: string | null
  fromAddress: string
  bodyText?: string | null
  bodyHtml?: string | null
  /**
   * Outbox status for an OUTBOUND thread: `'pending'` immediately after
   * mint-and-persist, `'sent'`/`'failed'` once the send attempt resolves
   * (specs/mail/sending.md §3). Inbound threads leave this `null` (or
   * omitted) — delivery status is not a meaningful concept for mail we
   * received, and the column stays `NULL` for those rows.
   */
  deliveryStatus?: 'pending' | 'sent' | 'failed' | null
  /**
   * Caller-supplied dedup key for an OUTBOUND thread (HT-16;
   * `SendReplyInput.idempotencyKey`, `src/mail/send.ts`). Omitted (or
   * `undefined`) means "no dedup protection for this send" — see
   * {@link ConversationStore.appendThread}'s doc comment for what that
   * means at the storage layer. Never set for an inbound thread — migration
   * 003's CHECK constraint rejects that.
   */
  idempotencyKey?: string
  /**
   * A snapshot of this OUTBOUND thread's mail envelope, written once at
   * insert (see {@link SendEnvelope}'s doc comment for why it is a snapshot,
   * not a live derivation). Never set for an inbound thread.
   */
  sendEnvelope?: SendEnvelope
  /**
   * The actor kind that authored this thread (HT-68; spec §2). Omitted
   * (the common case — every pre-substrate caller) is DERIVED from
   * `direction` by {@link insertThread}: `inbound` → `'customer'`,
   * `outbound`/`note` → `'agent'`. Pass `'assistant'` explicitly only for
   * an assistant-authored row (a draft — see {@link
   * ConversationStore.appendDraft}); nothing in this codebase authors an
   * assistant note yet (spec §6, wave 2/3).
   */
  authorKind?: ThreadAuthorKind
  /** The acting Agent's id, when known (spec §3's acting-agent header). `null`/omitted is legal for an `'agent'`-authored row (the pre-HT-54 posture) — never set for `'customer'`/`'assistant'` rows, per {@link StoredThread.authorAgentId}'s CHECK. */
  authorAgentId?: string | null
  /** The authoring Assistant's id — REQUIRED (non-null) exactly when `authorKind: 'assistant'`, per the schema's `threads_author_identity_check`. */
  authorAssistantId?: string | null
  /**
   * Draft lifecycle (HT-68; spec §2) — legal only on `direction: 'outbound'`.
   * Omitted means "not a draft" (an ordinary send or note, the pre-substrate
   * shape). `'awaiting_review'` is the only value {@link insertThread} ever
   * INSERTs fresh; `'approved'`/`'discarded'` are UPDATE-only transitions
   * applied by {@link ConversationStore.resolveDraft}, never passed here.
   * Setting this makes {@link insertThread} leave `delivery_status NULL`
   * (see the module doc's "actor model + draft lifecycle" section) and
   * makes {@link appendThreadInTx} skip its reopen/`updated_at`-bump branch
   * entirely.
   */
  draftStatus?: DraftStatus
}

/** Input to {@link ConversationStore.createConversation}: a new conversation plus its first thread. */
export interface NewConversation {
  subject: string
  customerEmail: string
  firstMessage: NewThread
  /**
   * The mailbox this conversation's first inbound message arrived at (HT-101
   * Stage 2b-i) — `null`/omitted persists as `NULL` (migration 029), which
   * Stage 2b-ii's send path reads as "fall back to the deployment's default
   * sender." Stamped by `src/mail/ingest.ts` ONLY on a genuinely new
   * conversation; never re-supplied for a reply appended to an existing one
   * (see {@link StoredConversation.mailboxId}).
   */
  mailboxId?: string

  /**
   * The status this conversation is CREATED at — `'active'` when omitted,
   * which is what every caller but one wants and what the column already
   * defaults to.
   *
   * The one caller that supplies it is `src/mail/ingest.ts`, passing
   * `'spam'` when the transport's own classifier already called the message
   * junk (`RawInboundMessage.providerSpamVerdict`, specs/mail/spam-
   * classification.md §4). Deliberately narrowed to those two values: a
   * conversation is never BORN `closed` (nothing has been resolved),
   * `pending` (nobody has snoozed it), or `deleted` (it would be
   * unreachable) — those are states an Actor moves a conversation into
   * later, via `ConversationStore.setStatus`.
   */
  status?: 'active' | 'spam'
}

/** A thread as read back from storage — camelCase, timestamps as `Date`. */
export interface StoredThread {
  id: string
  conversationId: string
  direction: 'inbound' | 'outbound' | 'note'
  messageId: string | null
  inReplyTo: string | null
  fromAddress: string
  bodyText: string | null
  bodyHtml: string | null
  /** Outbox status — `null` for inbound threads, `'pending'|'sent'|'failed'` for outbound ones. See {@link NewThread.deliveryStatus}. */
  deliveryStatus: 'pending' | 'sent' | 'failed' | null
  /** Dedup key this OUTBOUND thread was sent with, or `null` if it was sent (or received) without one. See {@link NewThread.idempotencyKey}. */
  idempotencyKey: string | null
  /** This OUTBOUND thread's persisted envelope snapshot, or `null` for an inbound thread. See {@link SendEnvelope}. */
  sendEnvelope: SendEnvelope | null
  /**
   * The delivery lease: non-`null` while a `sendReply` retry or the
   * delivery worker is actively attempting this OUTBOUND thread, `null`
   * otherwise (never attempted, or the last attempt already released it).
   * See {@link ConversationStore.claimThreadForDelivery}.
   */
  claimedUntil: Date | null
  /**
   * Open tracking (v1.1, HT-32; spec §4g): the FIRST time the customer's
   * mail client fetched this OUTBOUND reply's tracking pixel — `null` until
   * then, and always `null` when the feature is off or for inbound/note
   * threads (schema-enforced, migration 008). Recorded idempotently by
   * {@link ConversationStore.recordThreadView}.
   */
  customerViewedAt: Date | null
  createdAt: Date
  /** The actor kind that authored this thread (HT-68; spec §2) — see {@link ThreadAuthorKind}. */
  authorKind: ThreadAuthorKind
  /** The acting Agent's id, or `null` — legal only alongside `authorKind: 'agent'`. See {@link NewThread.authorAgentId}. */
  authorAgentId: string | null
  /** The authoring Assistant's id, or `null` — non-null exactly when `authorKind: 'assistant'`. See {@link NewThread.authorAssistantId}. */
  authorAssistantId: string | null
  /** Draft lifecycle state, or `null` for a non-draft thread. See {@link NewThread.draftStatus}. */
  draftStatus: DraftStatus | null
  /** The Agent who approved or discarded this draft, or `null`. Set only alongside a resolved (`'approved'`/`'discarded'`) `draftStatus`. */
  approvedByAgentId: string | null
  /** When this draft was approved or discarded, or `null` while `'awaiting_review'` (or for a non-draft thread). */
  draftResolvedAt: Date | null
  /** Did the approving Agent change the body before sending (spec §2)? Always `false` for a non-draft thread. */
  draftEdited: boolean
}

/**
 * The four surfaceable conversation states (HT-26; specs/api/agent-inbox-v1.md
 * §2, v1.1). `active` is the working state — inbound mail creates
 * conversations `active` (the schema default, migration 004). `pending` and
 * `spam` are Agent statements; nothing sets either automatically. `deleted`
 * is deliberately NOT a member: it is a storage-internal state that is never
 * surfaced and never settable through {@link ConversationStore.setConversationStatus}.
 */
export type ConversationStatus = 'active' | 'pending' | 'closed' | 'spam'

/**
 * An inbox folder — the reading grain of
 * {@link ConversationStore.listConversations} (spec §3a's folder semantics):
 * `open` is the working folder and returns `active` + `pending` rows;
 * `closed` and `spam` return exactly that status. Individual statuses
 * (`active`/`pending`) are deliberately not folders.
 */
export type ConversationFolder = 'open' | 'closed' | 'spam'

/** A conversation as read back from storage — camelCase, timestamps as `Date`. */
export interface StoredConversation {
  id: string
  /**
   * Sequential per-deployment human-facing id (v1.1, HT-27; spec §2),
   * assigned by `conversation_number_seq` at insert (migration 005). Display
   * only — the uuid `id` remains the canonical key, and `number` is never
   * accepted as an identifier anywhere.
   */
  number: number
  subject: string
  customerEmail: string
  status: ConversationStatus | 'deleted'
  /** Short lowercase labels, replace-set via {@link ConversationStore.setConversationTags} (v1.1, HT-29). `[]` default. */
  tags: string[]
  /**
   * The assigned Agent's id, or `null` for Anyone (v1.1, HT-31; HT-54:
   * graduated from the single-operator `'me'` flag to a real Agent identity
   * — specs/auth/agents-and-auth.md §3.3, a coordinated breaking change with
   * `PUT /api/v1/conversations/{id}/assignee`'s new body shape).
   */
  assigneeAgentId: string | null
  /**
   * A timed `pending` (HT-77; specs/api/agent-inbox-v1.md's snooze
   * amendment): when set, the wake pass (`src/mail/snooze-wake.ts`) flips
   * this conversation `pending` → `active` and clears this field once
   * `now() >= snoozedUntil`. Legal only alongside `status: 'pending'`
   * (migration 025's CHECK) — always `null` for every other status. `null`
   * is also the correct state for "plain pending" (an Agent statement with
   * no timer, spec §2's original semantics, unchanged).
   */
  snoozedUntil: Date | null
  createdAt: Date
  updatedAt: Date
  /**
   * The mailbox that took inbound delivery of this conversation's FIRST
   * message (HT-101 Stage 2b-i; migration 029). Set once, at creation, by
   * {@link NewConversation.mailboxId}; never changed by a later reply, even
   * one that arrives at a different connected mailbox.
   *
   * `null` has exactly ONE meaning: no mailbox was recorded at ingest —
   * a conversation created before this column existed. It never means "the
   * mailbox was deleted": migration 029's FK is `ON DELETE RESTRICT`, so a
   * mailbox that still owns conversations cannot be deleted at all. That is
   * deliberate — `SET NULL` would have overloaded this one value with a
   * second, indistinguishable meaning, and `../mail/sender-resolver.ts`
   * treats `null` as "send from the deployment default", which would have
   * silently changed the `From:` address on an existing thread.
   */
  mailboxId: string | null
}

/**
 * The outcome of {@link ConversationStore.appendThread}. Modeled as an
 * explicit discriminated result rather than throw/catch — a reply landing
 * on a deleted or nonexistent conversation is an expected, not exceptional,
 * outcome of running arbitrary inbound mail through the threading decision
 * (see the module doc's resolution of specs/mail/threading.md §5), and
 * callers should handle it as ordinary control flow.
 *
 * `reopened` (HT-69; specs/modules/substrate-v1.md §4's `conversation.
 * message_received` event, `reopened` field) is `true` exactly when THIS
 * call's `created && thread.draftStatus === undefined` reopen branch fired
 * (module doc: a genuinely new, non-draft, non-note thread landing on a
 * `closed`/`spam` conversation) — `false` for every other case, including a
 * replay (`created: false`) and a note/draft insert, which never reopen by
 * construction. Exposed so a caller that fires `conversation.message_
 * received` (the inbound ingest pipeline, `src/mail/ingest.ts`) can report
 * the spec's `reopened` fact without re-deriving it from a second read of
 * the conversation's pre-append status.
 */
export type AppendResult =
  | { ok: true; threadId: string; created: boolean; thread: StoredThread; reopened: boolean }
  | { ok: false; reason: 'not-found' | 'deleted' }

/**
 * Input to {@link ConversationStore.appendDraft} (HT-68; spec §6). Mirrors
 * `POST /api/v1/conversations/{id}/drafts`'s body — `bodyText`/`bodyHtml` —
 * plus the identity/idempotency fields the wave-2 API handler supplies.
 */
export interface NewDraft {
  /** The authoring Assistant's id — becomes `author_assistant_id` on the inserted row. */
  assistantId: string
  bodyText: string
  bodyHtml?: string | null
  /**
   * `From` address for the eventual outbound mail. Not yet meaningful at
   * draft time (the real envelope is derived at approval, spec §6 step 2) —
   * defaults to `''` when omitted; the caller is free to supply the
   * mailbox's address if known.
   */
  fromAddress?: string
  /**
   * Caller-supplied dedup key, UNPREFIXED — {@link
   * createConversationStore}'s `appendDraft` stores it as `` `draft:${key}` ``
   * (spec §6), sharing the `(conversation_id, idempotency_key)` uniqueness
   * namespace with replies. The prefix alone does not make the two
   * sub-namespaces disjoint — a reply's key is stored RAW, so a
   * caller-supplied reply key literally spelled `draft:abc` could otherwise
   * collide with an engine-minted draft key of the same name. The actual
   * guarantee is this prefix PLUS `handleReply`
   * (`src/api/conversations.ts`) rejecting any caller-supplied reply
   * `Idempotency-Key` that itself starts with `draft:` — see that
   * rejection's own comment for why reply keys are refused rather than
   * retro-prefixed (a stored-raw key in production would lose idempotency
   * continuity). Required — spec §6 states `Idempotency-Key` is required on
   * this endpoint.
   */
  idempotencyKey: string
}

/**
 * A keyset pagination cursor for {@link ConversationStore.listAwaitingDrafts}
 * — the `(createdAt, id)` of the last row a previous page returned. Same
 * shape/reasoning as {@link ConversationListCursor}, scoped to `threads.
 * created_at` (a draft's own creation moment) instead of a conversation's
 * `updated_at`.
 */
export interface ListAwaitingDraftsCursor {
  createdAt: Date
  id: string
}

/**
 * Input to {@link ConversationStore.resolveDraft} (HT-68/HT-70; spec §6):
 * either branch of `POST /api/v1/drafts/{threadId}/approve` or
 * `.../discard`. `resolvedByAgentId` is written to
 * `threads.approved_by_agent_id` on both branches (spec §2: that column is
 * the resolution audit field generally, not "approval" specifically).
 *
 * The `approve` branch takes `messageId`/`sendEnvelope` as OPAQUE inputs —
 * this store does NOT mint a reply token or derive an envelope (spec §6
 * steps 1-3 are the caller's job; `sendReply` cannot be reused for an
 * existing row, see spec §6's "what approval actually does").
 *
 * `edit` and `edited` are DELIBERATELY separate (HT-70 — the wave-1 shape
 * fused them into one `edit !== undefined` check, revised during the
 * approval-orchestration build): `edit`, when present, replaces the
 * draft's stored `body_text`/`body_html` (omitted fields left unchanged via
 * `COALESCE`) — but the caller (`src/mail/approve-draft.ts`) also uses it
 * to persist an HT-32 pixel-injected `bodyHtml` even when the approving
 * Agent submitted no edit at all. `edited` is therefore the ONLY signal for
 * spec §2's `draft_edited` audit column ("did the approving Agent change
 * the body before sending") — the caller computes it from whether an Agent
 * override was actually submitted, never from whether `edit` happens to be
 * present.
 */
export type ResolveDraftInput =
  | {
      action: 'approve'
      threadId: string
      resolvedByAgentId: string
      messageId: string
      sendEnvelope: SendEnvelope
      /**
       * The `In-Reply-To` header for the eventual outbound mail (HT-70) —
       * derived by the caller (`src/mail/approve-draft.ts`, the same
       * `deriveReplyHeaders` derivation `handleReply` uses) at APPROVAL
       * time, exactly like `sendEnvelope`. A draft's own `in_reply_to`
       * column is never set at draft-creation time (spec §6 scopes envelope
       * derivation to approval, not draft creation) — this is what makes
       * {@link StoredThread.inReplyTo} correct on the approved row, which
       * `attemptDeliveryOfClaimedThread` (`src/mail/send.ts`) reads
       * directly (never from `sendEnvelope`) when rebuilding the
       * `OutboundEmail` to send.
       */
      inReplyTo: string | null
      edit?: { bodyText?: string; bodyHtml?: string }
      /** Did the APPROVING AGENT explicitly change the body before sending — spec §2's `draft_edited` audit column. See this type's doc comment for why it is decoupled from `edit`'s presence. */
      edited: boolean
    }
  | {
      action: 'discard'
      threadId: string
      resolvedByAgentId: string
    }

/** Persistence operations for conversations and their threads. See the module doc for the storage-layer policy this implements. */
export interface ConversationStore {
  /**
   * Insert a new conversation and its first thread in ONE transaction:
   * atomic, so if the thread insert fails (e.g. a constraint violation) NO
   * conversation row survives — there is no such thing as a conversation
   * with zero threads as a persisted state.
   */
  createConversation(input: NewConversation): Promise<{ conversationId: string; threadId: string }>

  /**
   * Insert a conversation opened through the customer API
   * (specs/api/customer-conversations-v1.md §6a) — its row, its first
   * inbound thread, any attachment references, and the
   * `conversation.message_received` outbox event, all in ONE transaction.
   *
   * Distinct from {@link createConversation} rather than an option on it:
   * that method is the plain two-row insert every other caller wants, and
   * widening it would give existing callers attachment and event behavior
   * they never asked for. The difference that matters is atomicity of the
   * whole set — §6a makes attachments all-or-nothing, so a failed
   * attachment row must leave no conversation behind.
   *
   * `attachments` carries blob references whose bytes the caller has
   * ALREADY written (mirroring `src/mail/ingest.ts`, which writes blobs
   * before opening its transaction). A blob write that fails must abort
   * before this is called; this method's failure mode is a rolled-back
   * transaction, which cannot unwrite a blob.
   */
  createCustomerConversation(
    input: NewConversation & { attachments?: readonly Omit<NewThreadAttachment, 'threadId'>[] },
  ): Promise<{ conversationId: string; threadId: string; number: number; createdAt: Date }>

  /**
   * The customer's own conversations, newest VISIBLE activity first
   * (customer-conversations-v1 §6b). Scoped to `customerEmail` under §3b
   * normalization; `spam` and `deleted` rows are never returned (§3c).
   */
  listCustomerConversations(options: {
    customerEmail: string
    folder: 'open' | 'closed'
    limit: number
    cursor?: { updatedAt: Date; id: string }
  }): Promise<CustomerConversationSummary[]>

  /**
   * One conversation with only its customer-visible threads (§6c). `null`
   * when the id is unknown, belongs to another customer, or is `spam`/
   * `deleted` — the caller renders all four as the same generic 404 (§5's
   * no-existence-leak rule), so this method deliberately cannot distinguish
   * them for it.
   */
  getCustomerConversation(
    conversationId: string,
    customerEmail: string,
  ): Promise<(CustomerConversationSummary & { threads: StoredThread[] }) | null>

  /**
   * Append a customer's reply (§6d), applying that section's transition
   * table. Returns `null` for the same four unreachable cases
   * {@link getCustomerConversation} collapses, having written nothing —
   * notably a `spam` conversation, which must NOT reach `appendThread`,
   * since that reopens `closed` OR `spam` and the reopen would leak the
   * spam verdict by side-effect.
   */
  appendCustomerReply(
    conversationId: string,
    customerEmail: string,
    bodyText: string,
  ): Promise<{ thread: StoredThread; reopened: boolean } | null>

  /**
   * Append `thread` to the conversation `conversationId`, applying the
   * closed/deleted/missing policy documented at the top of this module.
   * See that doc for the full behavior; summarized: missing → `not-found`,
   * deleted → `deleted` (nothing inserted), closed or spam → inserted AND
   * reopened to `active`, active/pending → inserted (pending stays pending
   * — see the module doc). A genuinely NEW row (`created: true`) also
   * bumps the conversation's `updated_at` (and reopens a closed/spam one,
   * per the above); a REPLAY that found an existing row instead (`created:
   * false`) touches the conversation row not at all — nothing new
   * happened, so nothing about the conversation should look like it did.
   *
   * ## The `idempotencyKey` case: atomic get-or-insert
   *
   * When `thread.idempotencyKey` is set, this is NOT a plain insert: it is
   * `INSERT ... ON CONFLICT (conversation_id, idempotency_key) WHERE
   * idempotency_key IS NOT NULL DO NOTHING RETURNING *`, and on a conflict
   * (0 rows — this exact key already exists on this conversation) a
   * `SELECT` of that pre-existing row, all inside the same transaction that
   * takes the `FOR UPDATE` lock on the conversation row above. That lock is
   * what makes this safe under concurrency: two callers racing with the
   * SAME key on the SAME conversation are serialized by it, so the second
   * one's `INSERT ... ON CONFLICT` always sees the first one's already-committed
   * row rather than racing its own insert against it. `created` tells the
   * caller which happened; `thread` is the row either way — for a replay,
   * `thread.messageId` and `thread.sendEnvelope` are the ORIGINAL attempt's,
   * never regenerated (see the module doc and migration 003's doc comment).
   *
   * When `thread.idempotencyKey` is omitted, this behaves exactly as before
   * HT-16: a plain insert, `created` is always `true`. This is the "no key ⇒
   * no dedup protection" contract `src/mail/send.ts`'s module doc names
   * explicitly — deliberate, and covered by a permanent regression test.
   *
   * ## `options.thenSetStatus` (HT-78 — "Send & Close")
   *
   * When present, and ONLY when this call's insert was genuinely NEW
   * (`created: true` — never on an idempotency-key replay, matching every
   * other "replay touches the conversation not at all" rule in this
   * module), the conversation's status is ALSO set to `options.thenSetStatus`
   * — in the SAME transaction as the thread insert, applied AFTER it (so it
   * runs after, and can override, the ordinary reopen-on-closed/spam policy
   * above). This never touches the thread row itself (no mail content, no
   * envelope) — it is purely the conversation-status side effect a
   * `POST .../replies` caller can request via its own `thenSetStatus` field
   * (specs/api/agent-inbox-v1.md's send-and-close amendment). Fires
   * `conversation.status_changed` (spec §4) transactionally, exactly like
   * {@link ConversationStore.setConversationStatus} — reusing the SAME
   * status-transition code path, not a second copy. `snoozed_until` is
   * always cleared to `NULL` by this path (this endpoint never accepts a
   * `snoozedUntil` — only `PATCH .../status`, §4b, does).
   */
  appendThread(
    conversationId: string,
    thread: NewThread,
    options?: { thenSetStatus?: ConversationStatus },
  ): Promise<AppendResult>

  /**
   * Claim `threadId` for delivery: an atomic `UPDATE ... SET claimed_until =
   * now() + leaseMs WHERE id = $1 AND (claimed_until IS NULL OR
   * claimed_until < now()) AND delivery_status IN ('pending', 'failed')
   * RETURNING *`, scoped to outbound rows. Ordinary Postgres row-level
   * locking on the `UPDATE` is what makes "at most one claimant wins" hold
   * even under true concurrency (two overlapping calls for the same
   * `threadId`, from two processes or two `Promise.all`-ed calls in one) —
   * no advisory lock or explicit transaction is needed here, a single
   * `UPDATE` is already atomic with respect to itself.
   *
   * The `delivery_status` re-check is not redundant with the lease check: it
   * closes a TOCTOU where a row reaches `'sent'` (via `releaseThreadLease`,
   * which clears `claimed_until` in the SAME write that records the
   * outcome) between whenever a caller last observed it as `'pending'`/
   * `'failed'` and this claim call. Without it, that now-`'sent'` row still
   * has a free lease and would be claimed again, and the caller (a keyed
   * `sendReply` replay, or `src/mail/delivery-worker.ts`'s sweep) would
   * re-send an already-delivered message. Because both checks ride the same
   * row-locked `UPDATE`, a row can never be claimed once it is `'sent'` —
   * there is no window where the lease is free but the status check hasn't
   * "caught up" yet.
   *
   * Returns the freshly-claimed {@link StoredThread} (with the new
   * `claimedUntil`) on success, or `null` if the row is missing, not
   * outbound, already `'sent'`, or already claimed by someone else whose
   * lease hasn't expired — the caller (`src/mail/send.ts`'s retry path, or
   * `src/mail/delivery-worker.ts`'s sweep) must treat `null` as "don't send
   * this row right now" and, if it needs to distinguish "already delivered"
   * from "genuinely in flight," re-read the row's `delivery_status` itself
   * (see `sendReply`'s honest-409 handling).
   */
  claimThreadForDelivery(threadId: string, leaseMs: number): Promise<StoredThread | null>

  /**
   * Release `threadId`'s delivery lease and record the outcome in one
   * write: `UPDATE ... SET delivery_status = status, claimed_until = NULL
   * WHERE id = $1 AND direction = 'outbound' RETURNING id`, scoped and
   * throwing-on-zero-rows exactly like {@link setThreadDeliveryStatus} (see
   * its doc comment for why a silent no-op would be worse than a throw).
   * Kept as a SEPARATE method from `setThreadDeliveryStatus` — not a
   * parameter that also clears the lease — so the ORIGINAL (pre-HT-16,
   * no-idempotency-key) `sendReply` flow keeps calling
   * `setThreadDeliveryStatus` completely unchanged, byte-identical to
   * before this feature existed.
   */
  releaseThreadLease(threadId: string, status: 'sent' | 'failed'): Promise<void>

  /**
   * List OUTBOUND threads eligible for a delivery-worker retry sweep
   * (`src/mail/delivery-worker.ts`): `delivery_status = 'failed'`, OR
   * `delivery_status = 'pending'` AND `created_at` older than
   * `options.staleAfterMs` (a `'pending'` row younger than that may simply
   * be a normal send still in flight — not yet a candidate); AND the lease
   * is free (`claimed_until IS NULL OR claimed_until < now()`); AND
   * `send_envelope IS NOT NULL` — a row with no stored envelope (only
   * possible for a `threads` row written before migration 003 shipped)
   * cannot be safely retried: rebuilding its `to`/`subject`/`references`
   * from the conversation's CURRENT state would be exactly the silent
   * mail-semantics drift migration 003's envelope snapshot exists to
   * prevent, so such a row is left for manual/administrative handling
   * instead of a worker guessing at it. Ordered oldest-`created_at`-first,
   * capped at `options.batchSize` — the worker's own batch limit, not an
   * over-fetch-by-one pagination trick (there is no pagination here; a
   * skipped row is simply picked up on the NEXT sweep).
   */
  listDeliverableThreads(options: {
    staleAfterMs: number
    batchSize: number
  }): Promise<StoredThread[]>

  /**
   * Read one conversation with all of its threads, ordered oldest-first
   * (`created_at, id` — the `id` tiebreak makes ordering stable even for
   * threads inserted within the same timestamp tick). Returns `null` if no
   * conversation exists with that id.
   *
   * `options.includeDeleted` defaults to `true` (the row is returned whatever
   * its status). Pass `false` on a public read path (the Agent Inbox API):
   * a `deleted` conversation then returns `null` — decided by the
   * conversation lookup itself, BEFORE any threads are loaded — so a deleted
   * id is indistinguishable from a nonexistent one not just in the response
   * body but in the work done (no thread-count-dependent latency signal;
   * specs/api/agent-inbox-v1.md §5 "no existence leak").
   */
  getConversation(
    conversationId: string,
    options?: { includeDeleted?: boolean },
  ): Promise<(StoredConversation & { threads: StoredThread[] }) | null>

  /**
   * Update an outbound thread's outbox status in place (specs/mail/sending.md
   * §3's persist→send→mark ordering — this is the "mark" step). Callers
   * (`src/mail/send.ts`) invoke this AFTER the send attempt resolves, moving
   * a thread from `'pending'` to `'sent'` or `'failed'`. Not transactional
   * with anything else — this is a single-row status flip by primary key,
   * and the row was already durably persisted before the send was attempted.
   */
  setThreadDeliveryStatus(threadId: string, status: 'pending' | 'sent' | 'failed'): Promise<void>

  /**
   * List conversation summaries for the agent inbox — the read path behind
   * `GET /api/v1/conversations` (specs/api/agent-inbox-v1.md §3a). Ordered
   * `updated_at DESC, id DESC` (most-recently-active first, `id` as a
   * stable tiebreak for rows updated in the same instant — the same
   * stable-tiebreak pattern {@link getConversation} uses for threads). A
   * `deleted` conversation is NEVER returned, regardless of
   * `options.status` — see {@link ListConversationsOptions.status}.
   *
   * Returns exactly `options.limit` rows (or fewer, at the end of the
   * result set) — this method does no over-fetching of its own. Detecting
   * "is there a next page" by asking for `limit + 1` is the HTTP layer's
   * job (`src/api/conversations.ts`), which knows about `nextCursor`; this
   * store method only knows how to fetch a page.
   */
  listConversations(options: ListConversationsOptions): Promise<ConversationSummary[]>

  /**
   * Set a conversation's `status` to any {@link ConversationStatus} — the
   * write path behind `PATCH /api/v1/conversations/{id}`
   * (specs/api/agent-inbox-v1.md §4b, v1.1: all four values are settable
   * here). A single `UPDATE ... RETURNING` statement, scoped to `status <>
   * 'deleted'` so a deleted conversation is NOT reachable through this
   * method — the spec's explicit carve-out (§4b), and `'deleted'` itself is
   * not a {@link ConversationStatus}, so it is unsettable by type. Returns
   * the updated {@link ConversationSummary} on success, or `null` when no
   * row matched (the id doesn't exist, or names a `deleted` conversation) —
   * the same "missing or deleted, indistinguishable" shape
   * {@link getConversation}'s `includeDeleted: false` uses, so the HTTP
   * layer can map both to a single generic `404` without an extra existence
   * check.
   *
   * ## `options.snoozedUntil` (HT-77)
   *
   * Legal (and meaningful) only alongside `status: 'pending'` — the HTTP
   * layer (`src/api/conversations.ts`'s PATCH handler) refuses a body that
   * carries `snoozedUntil` with any other status before this method is ever
   * called (spec: "snoozedUntil legal ONLY with pending"). When
   * `status === 'pending'`: `options.snoozedUntil` (a `Date`, or `null`/
   * omitted to clear/leave "plain pending" — no timer) becomes the new
   * `snoozed_until`. For every OTHER status, `snoozed_until` is
   * UNCONDITIONALLY forced to `NULL` regardless of what `options.snoozedUntil`
   * holds — migration 025's CHECK requires it, and this method enforces the
   * invariant itself rather than trusting every caller to pass `undefined`.
   *
   * ## `options.requireStatus` (HT-77's wake pass)
   *
   * When present, the write is refused (returns `null`, same shape as a
   * missing/deleted conversation) unless the conversation's CURRENT status
   * — re-read under this method's own `FOR UPDATE` lock, never a caller's
   * stale snapshot — equals `options.requireStatus`. This is what makes it
   * safe for the snooze wake pass (`src/mail/snooze-wake.ts`) to call
   * `setConversationStatus(id, 'active', { requireStatus: 'pending' })` for
   * a batch of ids it read moments earlier: if an Agent has, in that
   * window, manually moved the conversation OFF `pending` (closed it, for
   * instance), the wake pass's write is a no-op rather than forcibly
   * reopening a conversation an Agent just acted on. Omitted (every other
   * caller — the PATCH endpoint), the write proceeds unconditionally, exactly
   * as before this option existed.
   */
  setConversationStatus(
    conversationId: string,
    status: ConversationStatus,
    options?: { snoozedUntil?: Date | null; requireStatus?: ConversationStatus },
  ): Promise<ConversationSummary | null>

  /**
   * List ids of `pending` conversations whose timed snooze is due —
   * `snoozed_until IS NOT NULL AND snoozed_until <= now()` — oldest-due
   * first, capped at `options.limit` (HT-77's wake pass,
   * `src/mail/snooze-wake.ts`). Returns bare ids, not full records: the
   * caller's very next step for each id is a `setConversationStatus(id,
   * 'active', { requireStatus: 'pending' })` call, which re-reads and
   * re-locks the row itself — fetching more here would be a stale snapshot
   * the wake pass cannot safely use anyway (see that option's own doc
   * comment).
   */
  listDueSnoozed(options: { limit: number }): Promise<string[]>

  /**
   * Soft-delete a conversation — the write path behind `DELETE
   * /api/v1/conversations/{id}` (specs/api/agent-inbox-v1.md §4d, v1.1). A
   * single `UPDATE ... SET status = 'deleted' ... RETURNING`, scoped to
   * `status <> 'deleted'` so deleting twice reports the second call as a
   * miss. Returns `true` when a live conversation was deleted, `false` when
   * no row matched (never existed, or already deleted — indistinguishable,
   * per the API's no-existence-leak rule, §5).
   *
   * Soft, permanently: the row and its threads stay in storage (charter
   * invariant #1 — never lose customer mail) but nothing surfaces them
   * again. Every read/write path already treats `'deleted'` as nonexistent
   * — `getConversation({includeDeleted: false})`, `listConversations` (any
   * folder), `appendThread` (returns `{reason: 'deleted'}`; a reply token
   * minted against it starts a fresh conversation, threading.md §5), and
   * `setConversationStatus` (not reachable) — so this method only has to
   * flip the flag, not chase down consumers.
   */
  deleteConversation(conversationId: string): Promise<boolean>

  /**
   * The conversations that can be merged into `conversationId`: the same
   * customer's others, newest activity first, without spam or deleted ones.
   * `mailboxIds` limits them to an Agent's mailboxes (plus those with no
   * mailbox on record); `null` means every mailbox.
   */
  listMergeCandidates(
    conversationId: string,
    mailboxIds: string[] | null,
  ): Promise<ConversationSummary[]>

  /**
   * Move every message of `sourceId` into `targetId`, then retire the source
   * (specs/api/agent-inbox-v1.md §4k). There is no way back. Mail that later
   * answers one of the moved messages lands in the target.
   *
   * `null` when either is missing, deleted or spam. `'different-customer'`
   * because a customer can read everything sent in their own conversation.
   * `'undelivered-reply'` when the source has a reply that isn't recorded as
   * sent, or a draft awaiting review, and the target belongs to another mailbox: a retry looks up the
   * mailbox through the conversation, so it could no longer go out from the
   * address it was written for.
   */
  mergeConversation(input: {
    targetId: string
    sourceId: string
    agentId: string
    /** From address recorded on the note left in the target. */
    supportAddress: string
  }): Promise<ConversationSummary | null | 'different-customer' | 'undelivered-reply'>

  /**
   * Replace a conversation's whole tag set — the write path behind `PUT
   * /api/v1/conversations/{id}/tags` (specs/api/agent-inbox-v1.md §4e,
   * v1.1). Persists `tags` VERBATIM — normalization (trim, lowercase,
   * dedupe) is the HTTP layer's job, done before this call; the store does
   * not second-guess it. Does NOT bump `updated_at` (tagging is metadata,
   * not activity — spec §4e). Returns the updated summary, or `null` for a
   * missing/deleted conversation (same shape as
   * {@link ConversationStore.setConversationStatus}).
   */
  setConversationTags(conversationId: string, tags: string[]): Promise<ConversationSummary | null>

  /**
   * Assign a conversation to `assigneeAgentId`, or release it (`null`) —
   * the write path behind `PUT /api/v1/conversations/{id}/assignee`
   * (spec §4f, v1.1; graduated to a real Agent id by HT-54,
   * specs/auth/agents-and-auth.md §3.3/§10 — the new body shape is
   * `{ assigneeAgentId: uuid | null }`, breaking). The caller
   * (`src/api/conversations.ts`) is what validates `assigneeAgentId`
   * names an existing Agent before calling this — but that check-then-act
   * pair is not atomic (the Agent can be hard-deleted between the two), so
   * the `assignee_agent_id` FK (migration 018) is the real guard and its
   * violation is translated here to `'invalid_agent'` rather than escaping
   * as an uncontrolled error. Does NOT bump `updated_at` (spec §4f).
   * Returns the updated summary, `null` for a missing/deleted conversation,
   * or `'invalid_agent'` when the id no longer names an Agent.
   */
  setConversationAssignee(
    conversationId: string,
    assigneeAgentId: string | null,
  ): Promise<ConversationSummary | null | 'invalid_agent'>

  /**
   * Record that the customer viewed an outbound thread (open tracking, spec
   * §4g, v1.1) — FIRST view wins: a single `UPDATE ... SET customer_viewed_at
   * = now() WHERE id = $1 AND direction = 'outbound' AND customer_viewed_at
   * IS NULL`. Idempotent and deliberately SILENT on every miss (already
   * viewed, not outbound, no such thread): the pixel endpoint must respond
   * identically whatever happened (spec §4g's no-validity-leak), so there is
   * nothing useful for this method to report — and a throw would be worse.
   */
  recordThreadView(threadId: string): Promise<void>

  /**
   * Append an assistant-authored draft to `conversationId` (HT-68; spec §6):
   * `direction: 'outbound'`, `author_kind: 'assistant'`, `draft_status:
   * 'awaiting_review'`, `delivery_status NULL`. Reuses {@link
   * appendThreadInTx}'s not-found/deleted policy and idempotency-key
   * get-or-insert (the caller's key is stored `` `draft:${key}` `` — see
   * {@link NewDraft.idempotencyKey} for the full disjointness guarantee,
   * which requires the reply-side rejection too, not this prefix alone),
   * but causes NO reopen and NO
   * `updated_at` bump on the conversation, even if it is closed or spam
   * (see the module doc's "actor model + draft lifecycle" section) —
   * approval, not draft creation, is what later follows the normal
   * reply-reopen rule (spec §6).
   */
  appendDraft(conversationId: string, draft: NewDraft): Promise<AppendResult>

  /**
   * Cross-conversation review queue (HT-68; spec §6): every thread with
   * `direction = 'outbound' AND draft_status = 'awaiting_review'`, newest
   * first (`created_at DESC, id DESC`, keyset-paginated — same tiebreak
   * shape as {@link listConversations}), EXCLUDING any draft whose
   * conversation is soft-deleted (spec §6: "such drafts are unreachable
   * everywhere and simply never surface").
   */
  listAwaitingDrafts(options: {
    limit: number
    cursor?: ListAwaitingDraftsCursor
  }): Promise<StoredThread[]>

  /**
   * Resolve an awaiting-review draft — approve or discard (HT-68; spec §6).
   * See {@link ResolveDraftInput}'s doc comment for the opaque-input
   * contract on approval. Scoped to `direction = 'outbound' AND draft_status
   * = 'awaiting_review'`: returns `null` when `threadId` names no thread,
   * a non-outbound thread, or a draft that was already resolved (or was
   * never a draft) — the same "no such row in the state this method
   * requires" shape {@link setConversationStatus} uses for a missing/deleted
   * conversation.
   *
   * **HT-70: the `action: 'approve'` branch IS the
   * authoritative conversation-status check, not the API layer.** The API's
   * own preflight read (`src/api/drafts.ts`'s `handleApproveDraft`, via
   * `getConversationByThreadId`) is a stale snapshot the instant a
   * concurrent delete or spam-mark lands between that read and this write —
   * a TOCTOU that would otherwise let mail be armed from a conversation an
   * Agent already pulled out of the deliverable set. So the approve branch
   * itself locks the PARENT conversation row (`FOR UPDATE OF`) inside the
   * same transaction as the thread UPDATE, and returns the sentinel string
   * `'conversation-deleted'` or `'conversation-spam'` — leaving the draft
   * row completely untouched — when the LOCKED, re-read status is `deleted`
   * or `spam` at write time, regardless of what the caller's own snapshot
   * said. A `'closed'` conversation reopens to `active` in this same locked
   * read-then-write (spec §6's reply-reopen invariant); every other status
   * proceeds unchanged. The `action: 'discard'` branch never returns either
   * sentinel — discard has no conversation-status restriction.
   */
  resolveDraft(
    input: ResolveDraftInput,
  ): Promise<StoredThread | null | 'conversation-deleted' | 'conversation-spam'>

  /**
   * Read one conversation (with all of its threads) by the id of ANY thread
   * within it (HT-70). The draft-approval path (`POST /api/v1/drafts/{threadId}/approve`
   * and `.../discard`) is handed only a `threadId` in the URL, never the
   * conversation id, so it needs this lookup to derive the reply envelope
   * (spec §6 step 2) and check the conversation's status (soft-deleted/spam)
   * before resolving. Same `includeDeleted` contract as {@link getConversation}
   * (default `true`; pass `false` on a public read path so a soft-deleted
   * conversation's thread is indistinguishable from a nonexistent one).
   * Returns `null` when `threadId` names no thread at all, or (with
   * `includeDeleted: false`) names a thread whose conversation is
   * soft-deleted.
   */
  getConversationByThreadId(
    threadId: string,
    options?: { includeDeleted?: boolean },
  ): Promise<(StoredConversation & { threads: StoredThread[] }) | null>
}

/**
 * Correlated subquery for a conversation's thread count, cast to `::int` so
 * PGlite/`pg` hand back a plain JS `number` rather than a `bigint`-shaped
 * string (Postgres's `count()` aggregate returns `bigint` by default,
 * which node-postgres-family drivers serialize as a string specifically to
 * avoid silently truncating a value bigger than `Number.MAX_SAFE_INTEGER`;
 * a per-conversation thread count will never approach that, so the `::int`
 * cast is safe and keeps the mapped {@link ConversationSummary} shape a
 * plain `number` like every other count in this codebase, e.g. the
 * `count(*)::int` precedent in `conversations.test.ts`).
 */
// HT-70 (spec §7): an unresolved or discarded draft is "not conversation
// content until sent" — both subqueries below exclude
// `draft_status IN ('awaiting_review','discarded')` rows. `IS DISTINCT FROM`
// (not `NOT IN`) on each value handles the three-valued-logic NULL trap
// correctly for every non-draft row (`draft_status IS NULL`) — the same
// guard this file's other draft-aware queries already use (e.g.
// `claimThreadForDelivery`), rather than a `NOT IN` that would silently
// exclude every non-draft row too (`NULL NOT IN (...)` is NULL, not TRUE).
/**
 * The normalized form specs/api/customer-conversations-v1.md §3b compares
 * on: trim → NFC → lowercase. Applied to the STORED column, because rows
 * written before that spec existed (and every mail-ingested row since) hold
 * the address verbatim. Migration 034 indexes exactly this expression.
 */
const NORMALIZED = (column: string) => `lower(normalize(btrim(${column}), NFC))`

/**
 * §4a's visibility predicate plus §4c's third-party rule, as SQL. `$1` is the
 * normalized customer address.
 *
 * Four conditions, each load-bearing:
 * 1. notes never leave the Agent surface (agent-inbox-v1 §5);
 * 2. an unapproved or discarded draft is unsent internal drafting;
 * 3. an outbound row is only visible once actually sent — the store persists
 *    outbound BEFORE the network send, and approval writes `approved` before
 *    delivery completes, so `approved` alone would disclose text that never
 *    left;
 * 4. an inbound row whose sender is not this customer arrived by forwarded
 *    reply token; routing authority is not disclosure consent (§4c).
 *
 * Condition 3 is spelled out per direction rather than as `inbound OR
 * sent`. The looser form admits an inbound row carrying ANY delivery_status,
 * including a state migration 002's direction↔status CHECK forbids — and
 * this predicate is a whitelist over rows this API does not exclusively
 * write (imports, repairs, future writers). Anything outside a known-good
 * combination is hidden, not surfaced.
 */
const CUSTOMER_VISIBLE_THREAD = `t.direction <> 'note'
     AND (t.draft_status IS NULL OR t.draft_status = 'approved')
     AND (
       (t.direction = 'inbound' AND t.delivery_status IS NULL)
       OR (t.direction = 'outbound' AND t.delivery_status = 'sent')
     )
     AND (t.direction = 'outbound' OR ${NORMALIZED('t.from_address')} = $1)`

/** A conversation as the customer API sees it — §2's summary, minus operator-only fields. */
export interface CustomerConversationSummary {
  id: string
  number: number
  subject: string
  status: 'active' | 'pending' | 'closed'
  threadCount: number
  preview: string
  /** Author kind of the thread `preview` came from — `null` when there is no visible thread with text. */
  previewAuthorKind: 'customer' | 'agent' | 'assistant' | null
  createdAt: Date
  /** §4b: the newest VISIBLE thread's createdAt, falling back to the conversation's. Never the stored `updated_at`, which an internal note bumps. */
  updatedAt: Date
}

/** Row shape backing {@link CustomerConversationSummary}. */
interface CustomerSummaryRow {
  id: string
  number: number
  subject: string
  status: string
  created_at: Date | string
  derived_updated_at: Date | string
  thread_count: number
  latest_body_text: string | null
  latest_author_kind: string | null
}

function toCustomerSummary(row: CustomerSummaryRow): CustomerConversationSummary {
  return {
    id: row.id,
    number: row.number,
    subject: row.subject,
    status: row.status as CustomerConversationSummary['status'],
    threadCount: row.thread_count,
    preview: derivePreview(row.latest_body_text),
    previewAuthorKind:
      row.latest_author_kind === null
        ? null
        : (row.latest_author_kind as 'customer' | 'agent' | 'assistant'),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.derived_updated_at),
  }
}

const THREAD_COUNT_SUBQUERY =
  "(SELECT count(*) FROM threads t WHERE t.conversation_id = c.id AND t.draft_status IS DISTINCT FROM 'awaiting_review' AND t.draft_status IS DISTINCT FROM 'discarded')::int AS thread_count"

/**
 * Correlated subquery for a conversation's most recent thread body that has
 * text — the raw input to {@link derivePreview} (spec §2's `preview`
 * derivation: "the most recent thread with a non-null `bodyText`", any
 * direction). The whitespace collapse and truncation happen in JS
 * ({@link derivePreview}), not SQL — string munging is clearer and cheaper
 * to test there; SQL's only job is picking the right row.
 *
 * HT-70 (spec §7): also excludes `draft_status IN ('awaiting_review',
 * 'discarded')` rows — see {@link THREAD_COUNT_SUBQUERY}'s comment above.
 */
const LATEST_BODY_TEXT_SUBQUERY =
  "(SELECT t.body_text FROM threads t WHERE t.conversation_id = c.id AND t.body_text IS NOT NULL AND t.draft_status IS DISTINCT FROM 'awaiting_review' AND t.draft_status IS DISTINCT FROM 'discarded' ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS latest_body_text"

/** Maximum length of a derived `preview`, per spec §2 (v1.1, HT-27). */
const PREVIEW_MAX_LENGTH = 120

/**
 * The RETURNING clause every summary-shaped single-row UPDATE shares
 * (`setConversationStatus`/`setConversationTags`/`setConversationAssignee`) —
 * the same columns + correlated subqueries `listConversations` selects, so
 * all four paths map through {@link toConversationSummary} identically.
 * `idParam` is the placeholder (e.g. `'$2'`) already bound to the
 * conversation id in the caller's own query — always our own literal, never
 * caller data.
 */
function summaryReturningSql(idParam: string): string {
  return `RETURNING id, number, subject, customer_email, status, tags, assignee_agent_id, snoozed_until, created_at, updated_at,
           (SELECT count(*)::int FROM threads WHERE conversation_id = ${idParam}) AS thread_count,
           (SELECT t.body_text FROM threads t WHERE t.conversation_id = ${idParam} AND t.body_text IS NOT NULL ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS latest_body_text`
}

/**
 * Is `err` the `conversations.assignee_agent_id` FK rejecting a
 * just-deleted Agent? Matched by SQLSTATE 23503 (foreign_key_violation)
 * when the driver surfaces it (`pg` and PGlite both set `code`), with the
 * constraint/message text as a fallback so a driver that doesn't is still
 * recognized. Total: any non-object input is simply "no".
 */
function isAssigneeFkViolation(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const { code, message } = err as { code?: unknown; message?: unknown }
  if (code === '23503') return true
  return typeof message === 'string' && message.includes('assignee_agent_id')
}

/**
 * Derive a `ConversationSummary.preview` from a thread body (spec §2, v1.1):
 * whitespace collapsed to single spaces, trimmed, first
 * {@link PREVIEW_MAX_LENGTH} characters; `''` when there is no text at all.
 * Exported because the API's conversation-detail handler applies the SAME
 * rule to the threads it already holds (`src/api/conversations.ts`) — one
 * definition, two call sites.
 */
export function derivePreview(bodyText: string | null): string {
  if (bodyText === null) return ''
  return bodyText.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_MAX_LENGTH)
}

/**
 * A conversation summary as read back for the inbox list — the same
 * conversation fields as {@link StoredConversation} minus the internal
 * `deleted` status (never surfaced, per spec §3a) plus `threadCount`, a
 * count that would otherwise cost every list consumer a second round trip.
 * This is the store-layer shape `src/api/conversations.ts`'s list handler
 * serializes to the wire `ConversationSummary` (specs/api/agent-inbox-v1.md
 * §2) with `Date` → ISO string.
 */
export interface ConversationSummary {
  id: string
  /** Sequential per-deployment display id — see {@link StoredConversation.number}. */
  number: number
  subject: string
  customerEmail: string
  status: ConversationStatus
  threadCount: number
  /** Derived excerpt of the latest thread with text — see {@link derivePreview}. */
  preview: string
  /** Short lowercase labels — see {@link StoredConversation.tags}. */
  tags: string[]
  /** The assigned Agent's id, or `null` for Anyone — see {@link StoredConversation.assigneeAgentId}. */
  assigneeAgentId: string | null
  /** A timed `pending`, or `null` — see {@link StoredConversation.snoozedUntil}. */
  snoozedUntil: Date | null
  createdAt: Date
  updatedAt: Date
}

/**
 * A keyset pagination cursor: the `(updatedAt, id)` of the last row a
 * previous page returned. Paired with {@link ListConversationsOptions.status}
 * and the ordering `listConversations` commits to (`updated_at DESC, id
 * DESC`), this lets the next page ask for rows strictly AFTER this position
 * without an OFFSET — correct even if conversations are inserted/updated
 * between page fetches, which an offset-based scheme would skip or
 * duplicate under (specs/api/agent-inbox-v1.md §3a).
 */
export interface ConversationListCursor {
  updatedAt: Date
  id: string
}

/** Input to {@link ConversationStore.listConversations}. */
export interface ListConversationsOptions {
  /**
   * When given, filter to this FOLDER (spec §3a's folder semantics —
   * {@link ConversationFolder}): `'open'` returns `active` + `pending`
   * rows; `'closed'` and `'spam'` return exactly that status. When omitted,
   * return every conversation EXCEPT `deleted` — there is no filter value
   * that returns deleted rows; they are never surfaced by this call.
   */
  folder?: ConversationFolder
  /** Exact row count to fetch — callers (the HTTP layer) decide over-fetch-by-one for pagination detection themselves. */
  limit: number
  /** Keyset cursor: return rows ordered strictly after this position. Omit for the first page. */
  cursor?: ConversationListCursor
}

/** Raw `conversations` row shape, before mapping to {@link StoredConversation}. */
interface ConversationRow {
  id: string
  number: number
  subject: string
  customer_email: string
  status: string
  /** jsonb — arrives already-decoded (same driver behavior as `send_envelope`); this codebase only ever writes string arrays. */
  tags: unknown
  assignee_agent_id: string | null
  snoozed_until: Date | string | null
  created_at: Date | string
  updated_at: Date | string
  /**
   * Optional, not required: only the queries that route through {@link
   * toStoredConversation} (`getConversation`, `getConversationByThreadId`)
   * select this column — `listConversations`/`summaryReturningSql`'s
   * {@link ConversationSummaryRow} rows (mapped by {@link
   * toConversationSummary}, which never reads it) don't. See {@link
   * StoredConversation.mailboxId}.
   */
  mailbox_id?: string | null
}

/**
 * Raw row shape for {@link createConversationStore}'s `listConversations`
 * query — a conversation row plus its correlated `thread_count`. Cast to
 * `::int` in the query itself (see `THREAD_COUNT_SUBQUERY`), and PGlite
 * (verified against the installed 0.5.4) returns Postgres `int4` as a plain
 * JS `number`, matching the existing `count(*)::int` precedent in
 * `conversations.test.ts`.
 */
interface ConversationSummaryRow extends ConversationRow {
  thread_count: number
  /** Raw latest thread body with text (see `LATEST_BODY_TEXT_SUBQUERY`) — `null` when no thread has text. */
  latest_body_text: string | null
}

/**
 * Raw `threads` row shape, before mapping to {@link StoredThread}. `send_envelope`
 * is typed `unknown` at this layer (not `SendEnvelope | null`) because it
 * arrives already-parsed from a `jsonb` column (PGlite, verified against the
 * installed 0.5.4, decodes `jsonb` to a plain JS value automatically — no
 * `JSON.parse` needed on read), but nothing here has actually validated its
 * shape; {@link toStoredThread} does the one authoritative cast, since this
 * codebase controls every writer of the column (see {@link insertThread}).
 */
interface ThreadRow {
  id: string
  conversation_id: string
  direction: string
  message_id: string | null
  in_reply_to: string | null
  from_address: string
  body_text: string | null
  body_html: string | null
  delivery_status: string | null
  idempotency_key: string | null
  send_envelope: unknown
  claimed_until: Date | string | null
  customer_viewed_at: Date | string | null
  created_at: Date | string
  author_kind: string
  author_agent_id: string | null
  author_assistant_id: string | null
  draft_status: string | null
  approved_by_agent_id: string | null
  draft_resolved_at: Date | string | null
  draft_edited: boolean
}

const THREAD_COLUMNS =
  'id, conversation_id, direction, message_id, in_reply_to, from_address, body_text, body_html, delivery_status, idempotency_key, send_envelope, claimed_until, customer_viewed_at, created_at, author_kind, author_agent_id, author_assistant_id, draft_status, approved_by_agent_id, draft_resolved_at, draft_edited'

/**
 * {@link THREAD_COLUMNS}, `t.`-qualified — needed only by {@link
 * ConversationStore.listAwaitingDrafts}'s query, which JOINs `threads` to
 * `conversations` (to exclude soft-deleted ones) and would otherwise be
 * ambiguous on the `id` column both tables share. Same qualification shape
 * `src/store/attachments.ts`'s `ATTACHMENT_COLUMNS` uses for its own join.
 */
const THREAD_COLUMNS_T = THREAD_COLUMNS.split(', ')
  .map((column) => `t.${column}`)
  .join(', ')

/**
 * Create a {@link ConversationStore} backed by `db`. Every operation opens
 * its own transaction (or, for the read-only {@link ConversationStore.getConversation},
 * plain queries) against `db` — this factory holds no state of its own.
 */
/**
 * Transaction-scoped core of {@link ConversationStore.createConversation} —
 * see the module doc's "Transaction-scoped cores (HT-37)" section for why
 * this is exported and accepts an external `tx` rather than opening its own
 * transaction.
 */
export async function createConversationInTx(
  tx: Queryable,
  input: NewConversation,
): Promise<{ conversationId: string; threadId: string }> {
  const [conversation] = await tx.query<{ id: string }>(
    'INSERT INTO conversations (subject, customer_email, mailbox_id, status) VALUES ($1, $2, $3, $4) RETURNING id',
    [input.subject, input.customerEmail, input.mailboxId ?? null, input.status ?? 'active'],
  )
  const { threadId } = await insertThread(tx, conversation.id, input.firstMessage)
  return { conversationId: conversation.id, threadId }
}

/**
 * Transaction-scoped core of {@link ConversationStore.appendThread} — see
 * that method's doc comment for the full closed/deleted/missing policy and
 * the idempotency-key get-or-insert, and the module doc's "Transaction-scoped
 * cores (HT-37)" section for why this is exported and accepts an external
 * `tx` rather than opening its own transaction.
 */
export async function appendThreadInTx(
  tx: Queryable,
  conversationId: string,
  thread: NewThread,
): Promise<AppendResult> {
  // FOR UPDATE: lock the conversation row for the life of this
  // transaction so a concurrent appendThread/delete against the same
  // conversation can't race between this status check and the insert
  // below (e.g. two replies arriving for the same closed conversation
  // at once should both observe-and-reopen deterministically, not
  // interleave into an inconsistent status). This same lock is what
  // makes the idempotency-key get-or-insert below safe under
  // concurrency — see the interface doc comment above.
  const rows = await tx.query<{ status: string; snoozed_until: Date | string | null }>(
    'SELECT status, snoozed_until FROM conversations WHERE id = $1 FOR UPDATE',
    [conversationId],
  )
  const row = rows[0]
  if (row === undefined) {
    return { ok: false, reason: 'not-found' }
  }
  if (row.status === 'deleted') {
    return { ok: false, reason: 'deleted' }
  }

  const { threadId, created, row: threadRow } = await insertThread(tx, conversationId, thread)

  // HT-77 (specs/api/agent-inbox-v1.md's snooze amendment): genuinely NEW
  // INBOUND mail on a SNOOZED (`status: 'pending'`, `snoozed_until` set)
  // conversation wakes it — clears snoozed_until and reopens to active, the
  // same "customer came back, so the conversation should surface again"
  // reasoning the closed/spam branch below already applies, just gated on a
  // different pre-append condition. Scoped to `thread.direction ===
  // 'inbound'` ONLY — never an Agent's own outbound reply, and never a note
  // (both already excluded by this check alone, so the closed/spam branch's
  // separate `direction !== 'note'` guard has no equivalent needed here) —
  // spec: "Inbound wake". A plain (non-snoozed) pending conversation is
  // UNCHANGED by this: `row.snoozed_until !== null` is false, so it falls
  // through to the existing updated_at-only bump below exactly as before
  // this feature existed.
  const isSnoozedPendingInboundWake =
    thread.direction === 'inbound' && row.status === 'pending' && row.snoozed_until !== null

  // A REPLAY (an existing row was found, nothing new inserted) touches
  // the conversation not at all — no reopen, no updated_at bump. Only
  // a genuinely new row counts as new activity on the conversation.
  // Reopen policy (spec §4a, v1.1): closed OR spam → active; pending
  // deliberately stays pending (see the module doc). A NOTE never
  // reopens anything (spec §4c — noting a closed conversation is not
  // the customer coming back), but it IS activity: updated_at bumps.
  //
  // HT-68 draft carve-out (spec §6): a draft insert (thread.draftStatus is
  // set — only ever 'awaiting_review' on a fresh insert, see insertThread's
  // doc comment) causes NEITHER a reopen NOR an updated_at bump, stronger
  // than even a note. This is checked FIRST, ahead of the direction check
  // below, so a draft row (direction: 'outbound') never falls into the
  // reopen/bump branch a plain outbound send would.
  //
  // HT-69: `reopened` (AppendResult's own field — see its doc comment)
  // mirrors this exact condition, computed here where the pre-append
  // `row.status` is still in scope, rather than asking a caller to
  // re-derive it from a second read.
  let reopened = false
  if (created && thread.draftStatus === undefined) {
    if ((row.status === 'closed' || row.status === 'spam') && thread.direction !== 'note') {
      reopened = true
      await tx.query(
        "UPDATE conversations SET status = 'active', updated_at = now() WHERE id = $1",
        [conversationId],
      )
    } else if (isSnoozedPendingInboundWake) {
      reopened = true
      await tx.query(
        "UPDATE conversations SET status = 'active', snoozed_until = NULL, updated_at = now() WHERE id = $1",
        [conversationId],
      )
    } else {
      await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [conversationId])
    }
  }

  return { ok: true, threadId, created, thread: toStoredThread(threadRow), reopened }
}

/**
 * Transaction-scoped conversation status transition — shared by
 * {@link ConversationStore.setConversationStatus} and
 * {@link ConversationStore.appendThread}'s `options.thenSetStatus` (HT-77/
 * HT-78). Must run inside a transaction that ALREADY holds `conversationId`'s
 * row lock (a prior `SELECT ... FOR UPDATE` in the SAME transaction, done by
 * each caller at the point that suits its own flow) — this function does not
 * take the lock itself, and does not re-check `deleted`/`requireStatus`
 * refusal (both callers do that BEFORE calling this, using the same locked
 * read).
 *
 * `snoozedUntil` becomes the new `snoozed_until` ONLY when `status ===
 * 'pending'`; every other target status forces `NULL` regardless of what is
 * passed — migration 025's CHECK requires it, and this is the ONE place that
 * invariant is enforced in code, so neither caller has to re-derive it.
 *
 * Fires `conversation.status_changed` (spec §4) exactly when `priorStatus !==
 * status` — "transition," not "every write" — matching
 * `setConversationStatus`'s pre-existing semantics byte-for-byte.
 */
async function applyStatusTransitionInTx(
  tx: Queryable,
  conversationId: string,
  priorStatus: string,
  status: ConversationStatus,
  snoozedUntil?: Date | null,
): Promise<ConversationSummaryRow> {
  const snoozedUntilValue = status === 'pending' ? (snoozedUntil ?? null) : null
  const rows = await tx.query<ConversationSummaryRow>(
    `UPDATE conversations
     SET status = $1, snoozed_until = $3, updated_at = now()
     WHERE id = $2 AND status <> 'deleted'
     ${summaryReturningSql('$2')}`,
    [status, conversationId, snoozedUntilValue],
  )
  const row = rows[0]
  if (priorStatus !== status) {
    await appendOutboxEventInTx(tx, {
      type: 'conversation.status_changed',
      conversationId,
      data: { from: priorStatus, to: status },
    })
  }
  return row
}

export function createConversationStore(db: Db): ConversationStore {
  return {
    async createConversation(input) {
      return db.transaction((tx) => createConversationInTx(tx, input))
    },

    async createCustomerConversation(input) {
      const { attachments = [], ...conversation } = input
      return db.transaction(async (tx) => {
        const created = await createConversationInTx(tx, conversation)
        await insertThreadAttachmentsInTx(
          tx,
          attachments.map((ref) => ({ ...ref, threadId: created.threadId })),
        )
        // Same pair, same order, same payloads a mail-ingested new
        // conversation emits (`src/mail/ingest.ts`) — a conversation opened
        // through the API must be indistinguishable to every event consumer.
        await appendOutboxEventInTx(tx, {
          type: 'conversation.created',
          conversationId: created.conversationId,
          data: {},
        })
        await appendOutboxEventInTx(tx, {
          type: 'conversation.message_received',
          conversationId: created.conversationId,
          data: { threadId: created.threadId, reopened: false },
        })

        // Read the generated columns back inside the SAME transaction. The
        // caller's receipt quotes `number` and `createdAt`, and a second
        // read afterwards could miss the row (or see it changed) and tempt a
        // caller into fabricating a fallback.
        const rows = await tx.query<{ number: number; created_at: Date | string }>(
          'SELECT number, created_at FROM conversations WHERE id = $1',
          [created.conversationId],
        )
        const row = rows[0]
        if (row === undefined) {
          throw new Error('conversation vanished within its own creating transaction')
        }
        return { ...created, number: row.number, createdAt: toDate(row.created_at) }
      })
    },

    async listCustomerConversations({ customerEmail, folder, limit, cursor }) {
      // $1 is the normalized address, referenced by CUSTOMER_VISIBLE_THREAD
      // and by the conversation-scope predicate alike.
      const params: SqlValue[] = [customerEmail]
      const statuses = folder === 'open' ? "('active', 'pending')" : "('closed')"

      // The derived sort key (§4b) is computed in an inner select so the
      // cursor comparison and ORDER BY can both reference it; a correlated
      // subquery cannot be reused in the same query's WHERE otherwise.
      let cursorClause = ''
      if (cursor !== undefined) {
        params.push(cursor.updatedAt, cursor.id)
        cursorClause = `WHERE (s.derived_updated_at, s.id) < ($${params.length - 1}, $${params.length})`
      }
      params.push(limit)

      const rows = await db.query<CustomerSummaryRow>(
        `SELECT * FROM (
           SELECT c.id, c.number, c.subject, c.status, c.created_at,
             COALESCE(
               (SELECT max(t.created_at) FROM threads t
                 WHERE t.conversation_id = c.id AND ${CUSTOMER_VISIBLE_THREAD}),
               c.created_at
             ) AS derived_updated_at,
             (SELECT count(*) FROM threads t
               WHERE t.conversation_id = c.id AND ${CUSTOMER_VISIBLE_THREAD})::int AS thread_count,
             (SELECT t.body_text FROM threads t
               WHERE t.conversation_id = c.id AND t.body_text IS NOT NULL AND ${CUSTOMER_VISIBLE_THREAD}
               ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS latest_body_text,
             (SELECT t.author_kind FROM threads t
               WHERE t.conversation_id = c.id AND t.body_text IS NOT NULL AND ${CUSTOMER_VISIBLE_THREAD}
               ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS latest_author_kind
           FROM conversations c
           WHERE ${NORMALIZED('c.customer_email')} = $1
             AND c.status IN ${statuses}
         ) s
         ${cursorClause}
         ORDER BY s.derived_updated_at DESC, s.id DESC
         LIMIT $${params.length}`,
        params,
      )
      return rows.map(toCustomerSummary)
    },

    async getCustomerConversation(conversationId, customerEmail) {
      // Ownership, existence, and status resolve in one predicate, so no
      // branch here distinguishes "not yours" from "no such id" (§5).
      //
      // The two statements share a transaction AND the status is re-checked
      // after the threads read. The transaction alone is not enough: at READ
      // COMMITTED every statement takes a fresh snapshot, so an operator
      // filing the conversation as spam between the two queries would still
      // yield a 200 carrying its threads. The trailing re-check is what
      // actually enforces §3c — it observes any commit that landed during the
      // read and discards the response. A change committing after the
      // re-check is not detectable by any design and is not claimed to be.
      return db.transaction(async (tx) => {
        const rows = await tx.query<CustomerSummaryRow>(
          `SELECT c.id, c.number, c.subject, c.status, c.created_at,
           COALESCE(
             (SELECT max(t.created_at) FROM threads t
               WHERE t.conversation_id = c.id AND ${CUSTOMER_VISIBLE_THREAD}),
             c.created_at
           ) AS derived_updated_at,
           (SELECT count(*) FROM threads t
             WHERE t.conversation_id = c.id AND ${CUSTOMER_VISIBLE_THREAD})::int AS thread_count,
           (SELECT t.body_text FROM threads t
             WHERE t.conversation_id = c.id AND t.body_text IS NOT NULL AND ${CUSTOMER_VISIBLE_THREAD}
             ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS latest_body_text,
           (SELECT t.author_kind FROM threads t
             WHERE t.conversation_id = c.id AND t.body_text IS NOT NULL AND ${CUSTOMER_VISIBLE_THREAD}
             ORDER BY t.created_at DESC, t.id DESC LIMIT 1) AS latest_author_kind
         FROM conversations c
         WHERE c.id = $2
           AND ${NORMALIZED('c.customer_email')} = $1
           AND c.status IN ('active', 'pending', 'closed')`,
          [customerEmail, conversationId],
        )
        const row = rows[0]
        if (row === undefined) return null

        const threadRows = await tx.query<ThreadRow>(
          `SELECT ${THREAD_COLUMNS_T} FROM threads t
         WHERE t.conversation_id = $2 AND ${CUSTOMER_VISIBLE_THREAD}
         ORDER BY t.created_at, t.id`,
          [customerEmail, conversationId],
        )

        const stillVisible = await tx.query<{ status: string }>(
          `SELECT c.status FROM conversations c
         WHERE c.id = $2
           AND ${NORMALIZED('c.customer_email')} = $1
           AND c.status IN ('active', 'pending', 'closed')`,
          [customerEmail, conversationId],
        )
        if (stillVisible[0] === undefined) return null

        return {
          ...toCustomerSummary(row),
          // Report the status as of the LAST observation, not the first.
          status: stillVisible[0].status as CustomerConversationSummary['status'],
          threads: threadRows.map(toStoredThread),
        }
      })
    },

    async appendCustomerReply(conversationId, customerEmail, bodyText) {
      return db.transaction(async (tx) => {
        // Lock and re-check ownership INSIDE the transaction. A pre-flight
        // read outside it would let a concurrent status change (a filing to
        // spam, a soft delete) slip between check and write — the one case
        // where the leak would be a written row, not a wrong status code.
        const rows = await tx.query<{ status: string; snoozed_until: Date | string | null }>(
          `SELECT c.status, c.snoozed_until FROM conversations c
           WHERE c.id = $2 AND ${NORMALIZED('c.customer_email')} = $1
           FOR UPDATE`,
          [customerEmail, conversationId],
        )
        const row = rows[0]
        // §3c: spam and deleted are indistinguishable from absent here, and
        // crucially this returns BEFORE any append — `appendThread` reopens
        // closed OR spam, so reaching it would disclose the spam verdict.
        if (row === undefined || row.status === 'spam' || row.status === 'deleted') return null

        const inserted = await insertThread(tx, conversationId, {
          direction: 'inbound',
          messageId: null,
          fromAddress: customerEmail,
          bodyText,
          authorKind: 'customer',
        })

        // §6d's transition table. A snoozed pending wakes; a plain pending
        // is an operator statement a reply does not override; closed reopens.
        const reopened = row.status === 'closed'
        const wakes = row.status === 'pending' && row.snoozed_until !== null
        if (reopened || wakes) {
          await tx.query(
            "UPDATE conversations SET status = 'active', snoozed_until = NULL, updated_at = now() WHERE id = $1",
            [conversationId],
          )
        } else {
          await tx.query('UPDATE conversations SET updated_at = now() WHERE id = $1', [
            conversationId,
          ])
        }

        // Emitted in the SAME transaction as the append (§6d) — an append
        // that commits without its event is a defect, not a tolerated race.
        await appendOutboxEventInTx(tx, {
          type: 'conversation.message_received',
          conversationId,
          data: { threadId: inserted.threadId, reopened: reopened || wakes },
        })

        return { thread: toStoredThread(inserted.row), reopened: reopened || wakes }
      })
    },

    async appendThread(conversationId, thread, options) {
      return db.transaction(async (tx) => {
        // HT-78 ("Send & Close"): only when a status transition was
        // actually requested does this pay for the extra locked read — the
        // overwhelmingly common caller (no options) is untouched. Read
        // BEFORE the insert so `priorStatus` reflects the conversation's
        // state going into this whole operation, for the event's `from`
        // field — see applyStatusTransitionInTx's doc comment.
        const priorStatus =
          options?.thenSetStatus === undefined
            ? undefined
            : (
                await tx.query<{ status: string }>(
                  'SELECT status FROM conversations WHERE id = $1 FOR UPDATE',
                  [conversationId],
                )
              )[0]?.status

        const result = await appendThreadInTx(tx, conversationId, thread)

        // Applied in the SAME transaction as the thread persist, AFTER it
        // (module doc) — and ONLY for a genuinely NEW insert (`result.ok &&
        // result.created`): an idempotency-key replay must never re-apply a
        // status change any more than it reopens or bumps updated_at (the
        // module's standing replay rule). `priorStatus === undefined` covers
        // both "no thenSetStatus was requested" and the structurally
        // unreachable case where the conversation vanished between the read
        // above and here (appendThreadInTx would already have returned
        // ok:false for that, so `result.ok` already guards it too).
        if (
          result.ok &&
          result.created &&
          options?.thenSetStatus !== undefined &&
          priorStatus !== undefined
        ) {
          await applyStatusTransitionInTx(tx, conversationId, priorStatus, options.thenSetStatus)
        }

        return result
      })
    },

    async getConversation(conversationId, options) {
      const includeDeleted = options?.includeDeleted ?? true
      // When excluding deleted, filter in the CONVERSATION lookup so a deleted
      // row short-circuits to null here, before the threads query runs — no
      // work is done proportional to a deleted conversation's size.
      const conversationRows = await db.query<ConversationRow>(
        includeDeleted
          ? 'SELECT id, number, subject, customer_email, status, tags, assignee_agent_id, snoozed_until, created_at, updated_at, mailbox_id FROM conversations WHERE id = $1'
          : "SELECT id, number, subject, customer_email, status, tags, assignee_agent_id, snoozed_until, created_at, updated_at, mailbox_id FROM conversations WHERE id = $1 AND status <> 'deleted'",
        [conversationId],
      )
      const conversationRow = conversationRows[0]
      if (conversationRow === undefined) {
        return null
      }

      const threadRows = await db.query<ThreadRow>(
        `SELECT ${THREAD_COLUMNS} FROM threads WHERE conversation_id = $1 ORDER BY created_at, id`,
        [conversationId],
      )

      return {
        ...toStoredConversation(conversationRow),
        threads: threadRows.map(toStoredThread),
      }
    },

    async setThreadDeliveryStatus(threadId, status) {
      // Scope to outbound rows and confirm exactly one was updated. Without
      // `direction = 'outbound'` an inbound thread id could be marked
      // 'sent'/'failed' (violating the direction↔status invariant the schema
      // now enforces); without `RETURNING`, a wrong id or a row deleted
      // between send and mark would no-op silently and let a caller believe a
      // send was recorded when it wasn't. Both surface loudly instead.
      const updated = await db.query<{ id: string }>(
        "UPDATE threads SET delivery_status = $1 WHERE id = $2 AND direction = 'outbound' RETURNING id",
        [status, threadId],
      )
      if (updated.length === 0) {
        throw new Error(
          `setThreadDeliveryStatus: no outbound thread with id ${threadId} (wrong id, an inbound thread, or the row was deleted)`,
        )
      }
    },

    async claimThreadForDelivery(threadId, leaseMs) {
      // A single UPDATE is already atomic with respect to itself under
      // Postgres row-level locking: two overlapping calls for the same
      // threadId serialize on the row, and the second one's WHERE clause is
      // re-evaluated against the FIRST call's committed result — so at most
      // one of them ever sees `claimed_until IS NULL OR claimed_until <
      // now()` as true and gets a row back. No explicit transaction needed.
      //
      // `delivery_status IN ('pending', 'failed')` re-checks the OUTCOME on
      // the same locked row, not just the lease: a row that reached 'sent'
      // (via releaseThreadLease, which clears claimed_until in the same
      // write that records the status) between a caller last observing it
      // as pending/failed and this claim call must never be reclaimed —
      // that would resend an already-delivered message. See this method's
      // doc comment on the interface for the full TOCTOU it closes.
      // draft_status IS DISTINCT FROM 'awaiting_review' (HT-68; spec §2's
      // closing paragraph): belt on top of migration 021's CHECK, which
      // already makes an awaiting_review row with a non-null delivery_status
      // structurally unrepresentable — this guard is defense-in-depth, not
      // load-bearing on its own.
      const rows = await db.query<ThreadRow>(
        `UPDATE threads
         SET claimed_until = now() + ($2::double precision * interval '1 millisecond')
         WHERE id = $1 AND direction = 'outbound'
           AND (claimed_until IS NULL OR claimed_until < now())
           AND delivery_status IN ('pending', 'failed')
           AND draft_status IS DISTINCT FROM 'awaiting_review'
         RETURNING ${THREAD_COLUMNS}`,
        [threadId, leaseMs],
      )
      return rows.length === 0 ? null : toStoredThread(rows[0])
    },

    async releaseThreadLease(threadId, status) {
      // Same scoping and throw-on-zero-rows contract as setThreadDeliveryStatus
      // (see its doc comment) — kept as a separate method rather than a
      // parameter there so the pre-HT-16 no-idempotency-key send path keeps
      // calling setThreadDeliveryStatus completely unchanged.
      //
      // HT-69 (spec §4's `conversation.reply_sent`, spec §9 decision 3:
      // fired at 'sent' — truth, not intent): this is THE delivery-status
      // transition this ticket owns (this method is shared by `sendReply`'s
      // keyed-retry claim path AND `runDeliveryWorker`'s sweep,
      // `src/mail/send.ts`'s `attemptDeliveryOfClaimedThread` — the ONE
      // place either caller marks a claimed row `sent`/`failed`; the
      // no-idempotency-key `setThreadDeliveryStatus` path above is legacy
      // and unreachable from the real API, which requires `Idempotency-Key`
      // on every reply — see this ticket's report for the full reasoning).
      // Wrapped in a transaction so the status write and the outbox event
      // commit or roll back together (spec §4: "an event never fires for a
      // change that rolled back") — only on the 'sent' branch; 'failed'
      // fires nothing (not in spec §4's vocabulary).
      //
      // Soft-delete carve-out (HT-69): mail delivery is NOT
      // conversation-status-scoped — a thread claimed/leased before its
      // conversation was soft-deleted can still legitimately be delivered
      // and marked 'sent' here (charter invariant #1: never lose or corrupt
      // customer mail; the send already happened by the time this write
      // runs). But spec §4 is absolute: "No event of any type fires for a
      // soft-deleted conversation after its deletion" — the SAME
      // indistinguishable-from-nonexistent rule `listAwaitingDrafts`
      // already enforces for drafts via its `c.status <> 'deleted'` join.
      // The correlated `conversation_status` column below is read in the
      // SAME statement as the delivery-status write (no separate query, no
      // TOCTOU against a concurrent delete), and gates the event append —
      // never the delivery-status write itself, which always proceeds.
      await db.transaction(async (tx) => {
        const updated = await tx.query<ThreadRow & { conversation_status: string }>(
          `UPDATE threads SET delivery_status = $1, claimed_until = NULL
           WHERE id = $2 AND direction = 'outbound'
           RETURNING ${THREAD_COLUMNS},
             (SELECT status FROM conversations WHERE id = threads.conversation_id) AS conversation_status`,
          [status, threadId],
        )
        if (updated.length === 0) {
          throw new Error(
            `releaseThreadLease: no outbound thread with id ${threadId} (wrong id, an inbound thread, or the row was deleted)`,
          )
        }
        if (status === 'sent' && updated[0].conversation_status !== 'deleted') {
          const thread = toStoredThread(updated[0])
          await appendOutboxEventInTx(tx, {
            type: 'conversation.reply_sent',
            conversationId: thread.conversationId,
            data: { threadId: thread.id, authorKind: thread.authorKind },
          })
        }
      })
    },

    async listDeliverableThreads(options) {
      // draft_status IS DISTINCT FROM 'awaiting_review' — same
      // belt-on-top-of-the-CHECK guard as claimThreadForDelivery above
      // (HT-68; spec §2's closing paragraph).
      const rows = await db.query<ThreadRow>(
        `SELECT ${THREAD_COLUMNS} FROM threads
         WHERE direction = 'outbound'
           AND send_envelope IS NOT NULL
           AND (
             delivery_status = 'failed'
             OR (
               delivery_status = 'pending'
               AND created_at < now() - ($1::double precision * interval '1 millisecond')
             )
           )
           AND (claimed_until IS NULL OR claimed_until < now())
           AND draft_status IS DISTINCT FROM 'awaiting_review'
         ORDER BY created_at
         LIMIT $2`,
        [options.staleAfterMs, options.batchSize],
      )
      return rows.map(toStoredThread)
    },

    async listConversations(options) {
      // Built up as parameterized fragments — never string-interpolated
      // values, only structure (which fragment appears) is decided in JS.
      // See src/db/client.ts's module doc: parameterization is not optional.
      const conditions: string[] = []
      const params: SqlValue[] = []

      if (options.folder === 'open') {
        // The open FOLDER is two statuses (spec §3a's folder semantics):
        // active is the working state, and pending still counts as open
        // work. Both values are literals here, not caller data — the only
        // caller-influenced choice is WHICH fragment appears.
        conditions.push("c.status IN ('active', 'pending')")
      } else if (options.folder !== undefined) {
        params.push(options.folder)
        conditions.push(`c.status = $${params.length}`)
      } else {
        // No explicit filter: every status EXCEPT deleted. A `'deleted'`
        // conversation is never returned by any call to this method,
        // filtered or not (spec §3a) — this is the "not filtered" branch of
        // that rule, not an oversight.
        conditions.push("c.status <> 'deleted'")
      }

      if (options.cursor !== undefined) {
        // Postgres row-value comparison: `(a, b) < (x, y)` compares `a` to
        // `x` first and only consults `b`/`y` on a tie — exactly the
        // "updated_at DESC, id DESC" ordering this method commits to, in
        // one expression rather than a hand-rolled `a < x OR (a = x AND b <
        // y)`. Verified against PGlite's bundled Postgres 18, which
        // supports row-value comparison natively (a long-standing core
        // Postgres feature, not a version-specific behavior).
        params.push(options.cursor.updatedAt, options.cursor.id)
        conditions.push(`(c.updated_at, c.id) < ($${params.length - 1}, $${params.length})`)
      }

      params.push(options.limit)
      const limitParam = params.length

      const rows = await db.query<ConversationSummaryRow>(
        `SELECT c.id, c.number, c.subject, c.customer_email, c.status, c.tags, c.assignee_agent_id, c.snoozed_until, c.created_at, c.updated_at, ${THREAD_COUNT_SUBQUERY}, ${LATEST_BODY_TEXT_SUBQUERY}
         FROM conversations c
         WHERE ${conditions.join(' AND ')}
         ORDER BY c.updated_at DESC, c.id DESC
         LIMIT $${limitParam}`,
        params,
      )

      return rows.map(toConversationSummary)
    },

    async setConversationStatus(conversationId, status, options) {
      // HT-69 (spec §4's `conversation.status_changed`, "status transition
      // among the four API states"): the `from`/`to` payload needs the
      // PRIOR status, which a plain UPDATE...RETURNING never exposes (only
      // the post-update row). `SELECT ... FOR UPDATE` first — mirroring
      // appendThreadInTx's own lock-then-act shape above — locks the row so
      // no concurrent write can change `status` between this read and the
      // UPDATE below, then the UPDATE and (when the status actually
      // changed) the outbox event commit together in the SAME transaction
      // (spec §4's transactional-outbox rule). `deleted` is excluded by
      // TYPE (`ConversationStatus` has no `'deleted'` member) — this method
      // can never be called with it, so "only the four API states fire
      // this event" holds by construction, not by a runtime check.
      return db.transaction(async (tx) => {
        const priorRows = await tx.query<{ status: string }>(
          'SELECT status FROM conversations WHERE id = $1 FOR UPDATE',
          [conversationId],
        )
        const prior = priorRows[0]
        if (prior === undefined || prior.status === 'deleted') return null
        // HT-77's wake-pass guard (options.requireStatus's doc comment):
        // refuse the write if the CURRENT, just-locked status isn't what the
        // caller expected — never a caller's stale pre-lock snapshot.
        if (options?.requireStatus !== undefined && prior.status !== options.requireStatus) {
          return null
        }

        const row = await applyStatusTransitionInTx(
          tx,
          conversationId,
          prior.status,
          status,
          options?.snoozedUntil,
        )
        return row === undefined ? null : toConversationSummary(row)
      })
    },

    async listDueSnoozed(options) {
      const rows = await db.query<{ id: string }>(
        `SELECT id FROM conversations
         WHERE status = 'pending' AND snoozed_until IS NOT NULL AND snoozed_until <= now()
         ORDER BY snoozed_until
         LIMIT $1`,
        [options.limit],
      )
      return rows.map((r) => r.id)
    },

    async setConversationTags(conversationId, tags) {
      // Persisted verbatim (the HTTP layer normalizes first — see the
      // interface doc); jsonb columns take caller-serialized JSON text, the
      // same convention as send_envelope. No updated_at bump: metadata, not
      // activity (spec §4e).
      //
      // HT-69 (spec §4's `conversation.tags_changed`, "fired when: tag set
      // replaced"): unconditional on every successful replace — unlike
      // status_changed's "transition" wording, this event names the ACTION
      // (a PUT that replaces the set), not a before/after diff, so it fires
      // even when the replacement happens to equal the prior set. Wrapped
      // in a transaction so the write and the event commit together (spec
      // §4's transactional-outbox rule).
      return db.transaction(async (tx) => {
        const rows = await tx.query<ConversationSummaryRow>(
          `UPDATE conversations
           SET tags = $1::jsonb
           WHERE id = $2 AND status <> 'deleted'
           ${summaryReturningSql('$2')}`,
          [JSON.stringify(tags), conversationId],
        )
        const row = rows[0]
        if (row === undefined) return null
        await appendOutboxEventInTx(tx, {
          type: 'conversation.tags_changed',
          conversationId,
          data: { tags },
        })
        return toConversationSummary(row)
      })
    },

    async setConversationAssignee(conversationId, assigneeAgentId) {
      // No updated_at bump: claiming is metadata, not activity (spec §4f).
      //
      // HT-69 (spec §4's `conversation.assignee_changed`, "assignee
      // set/cleared"): unconditional on every successful write, same
      // "names the action, not a before/after diff" reasoning as
      // setConversationTags above. Wrapped in a transaction so the write
      // and the event commit together (spec §4's transactional-outbox
      // rule); the FK-violation catch stays around the WHOLE transaction
      // call (not just the UPDATE) since a rolled-back transaction due to
      // the FK throw must not leave a dangling outbox row either — though
      // in practice the throw happens before appendOutboxEventInTx is ever
      // reached, since the UPDATE itself is what violates the FK.
      try {
        return await db.transaction(async (tx) => {
          const rows = await tx.query<ConversationSummaryRow>(
            `UPDATE conversations
             SET assignee_agent_id = $1
             WHERE id = $2 AND status <> 'deleted'
             ${summaryReturningSql('$2')}`,
            [assigneeAgentId, conversationId],
          )
          const row = rows[0]
          if (row === undefined) return null
          await appendOutboxEventInTx(tx, {
            type: 'conversation.assignee_changed',
            conversationId,
            data: { assigneeAgentId },
          })
          return toConversationSummary(row)
        })
      } catch (err) {
        // The Agent was deleted between the caller's existence check and this
        // UPDATE — the FK is the authoritative guard for that race (interface
        // doc above), and its violation is a caller-facing outcome, not a 500.
        if (isAssigneeFkViolation(err)) return 'invalid_agent'
        throw err
      }
    },

    async recordThreadView(threadId) {
      await db.query(
        `UPDATE threads SET customer_viewed_at = now()
         WHERE id = $1 AND direction = 'outbound' AND customer_viewed_at IS NULL`,
        [threadId],
      )
    },

    async appendDraft(conversationId, draft) {
      return db.transaction(async (tx) => {
        const result = await appendThreadInTx(tx, conversationId, {
          direction: 'outbound',
          messageId: null,
          fromAddress: draft.fromAddress ?? '',
          bodyText: draft.bodyText,
          bodyHtml: draft.bodyHtml ?? null,
          authorKind: 'assistant',
          authorAssistantId: draft.assistantId,
          draftStatus: 'awaiting_review',
          idempotencyKey: `draft:${draft.idempotencyKey}`,
        })
        // HT-70 (spec §4): fire draft.created ONLY for a genuinely NEW row
        // (result.created) — an idempotency-key replay must never re-fire an
        // event for the same logical draft, and a refused append
        // (not-found/deleted) has nothing to announce (spec: "no event... for
        // a soft-deleted conversation, including stranded drafts"). Written
        // in the SAME transaction as the insert (spec §4's transactional
        // outbox rule).
        if (result.ok && result.created) {
          await appendOutboxEventInTx(tx, {
            type: 'draft.created',
            conversationId,
            data: { threadId: result.threadId, assistantId: draft.assistantId },
          })
        }
        return result
      })
    },

    async listAwaitingDrafts(options) {
      const conditions = [
        "t.direction = 'outbound'",
        "t.draft_status = 'awaiting_review'",
        "c.status <> 'deleted'",
      ]
      const params: SqlValue[] = []
      if (options.cursor !== undefined) {
        params.push(options.cursor.createdAt, options.cursor.id)
        conditions.push(`(t.created_at, t.id) < ($${params.length - 1}, $${params.length})`)
      }
      params.push(options.limit)

      const rows = await db.query<ThreadRow>(
        `SELECT ${THREAD_COLUMNS_T} FROM threads t
         JOIN conversations c ON c.id = t.conversation_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT $${params.length}`,
        params,
      )
      return rows.map(toStoredThread)
    },

    async resolveDraft(input) {
      return db.transaction(async (tx) => {
        if (input.action === 'discard') {
          const rows = await tx.query<ThreadRow>(
            `UPDATE threads
             SET draft_status = 'discarded', approved_by_agent_id = $2, draft_resolved_at = now()
             WHERE id = $1 AND direction = 'outbound' AND draft_status = 'awaiting_review'
             RETURNING ${THREAD_COLUMNS}`,
            [input.threadId, input.resolvedByAgentId],
          )
          const row = rows[0]
          if (row === undefined) return null
          // HT-70 (spec §4): draft.resolved, in the SAME transaction as the
          // write. No event for a row this UPDATE didn't touch (see above).
          await appendOutboxEventInTx(tx, {
            type: 'draft.resolved',
            conversationId: row.conversation_id,
            data: { threadId: row.id, resolution: 'discarded', edited: false },
          })
          return toStoredThread(row)
        }

        // approve (spec §6 step 4, HT-70 — the TOCTOU
        // close): lock the PARENT conversation row FIRST, inside this same
        // transaction, before touching the thread at all. The API's own
        // preflight read (src/api/drafts.ts's handleApproveDraft) is a
        // snapshot that can go stale the instant a concurrent delete or
        // spam-mark commits between that read and this write — an ordinary
        // Postgres UPDATE on the conversations row (deleteConversation,
        // setConversationStatus) already holds an exclusive row lock for its
        // transaction's duration, so `FOR UPDATE OF c` here waits for any
        // such in-flight transaction to finish, then re-reads the
        // COMMITTED status — never the caller's stale one.
        const parentRows = await tx.query<{ conversation_id: string; status: string }>(
          `SELECT c.id AS conversation_id, c.status
           FROM conversations c
           JOIN threads t ON t.conversation_id = c.id
           WHERE t.id = $1
           FOR UPDATE OF c`,
          [input.threadId],
        )
        const parent = parentRows[0]
        if (parent === undefined) {
          // No such thread at all — same "nothing to resolve" outcome as a
          // draft the thread UPDATE below would also find zero rows for.
          return null
        }
        // 'deleted'/'spam' refuse OUTRIGHT — the draft row is left
        // completely untouched (never approved, never armed for delivery).
        // This is the authoritative check; the API's own preflight is
        // advisory only (see this method's interface doc comment).
        if (parent.status === 'deleted') {
          return 'conversation-deleted'
        }
        if (parent.status === 'spam') {
          return 'conversation-spam'
        }
        // 'closed' reopens to active in this SAME locked read-then-write
        // (spec §6's reply-reopen invariant) — 'pending' deliberately stays
        // pending either way
        // (never auto-set — see the module doc), and every other status
        // (active) proceeds unchanged.
        if (parent.status === 'closed') {
          await tx.query(
            "UPDATE conversations SET status = 'active', updated_at = now() WHERE id = $1",
            [parent.conversation_id],
          )
        }

        // Writes the caller-derived envelope snapshot + message id, flips
        // draft_status → 'approved' and delivery_status → 'pending' in the
        // SAME statement (so the row is NEVER observably in a state where
        // draft_status is 'approved' but delivery_status is still NULL, or
        // vice versa), and records the approve-with-edits audit fields.
        // `input.edited` (HT-70) is the ONLY signal for draft_edited — see
        // ResolveDraftInput's doc comment for why it is no longer inferred
        // from `edit`'s presence.
        const rows = await tx.query<ThreadRow>(
          `UPDATE threads
           SET message_id = $2,
               send_envelope = $3::jsonb,
               in_reply_to = $8,
               draft_status = 'approved',
               delivery_status = 'pending',
               approved_by_agent_id = $4,
               draft_resolved_at = now(),
               draft_edited = $5,
               body_text = COALESCE($6, body_text),
               body_html = COALESCE($7, body_html)
           WHERE id = $1 AND direction = 'outbound' AND draft_status = 'awaiting_review'
           RETURNING ${THREAD_COLUMNS}`,
          [
            input.threadId,
            input.messageId,
            JSON.stringify(input.sendEnvelope),
            input.resolvedByAgentId,
            input.edited,
            input.edit?.bodyText ?? null,
            input.edit?.bodyHtml ?? null,
            input.inReplyTo,
          ],
        )
        const row = rows[0]
        if (row === undefined) return null
        await appendOutboxEventInTx(tx, {
          type: 'draft.resolved',
          conversationId: row.conversation_id,
          data: { threadId: row.id, resolution: 'approved', edited: input.edited },
        })
        return toStoredThread(row)
      })
    },

    /**
     * HT-70: see the interface doc comment. A plain join-then-select, not a
     * transaction — this is a read.
     */
    async getConversationByThreadId(threadId, options) {
      const includeDeleted = options?.includeDeleted ?? true
      const conversationRows = await db.query<ConversationRow>(
        includeDeleted
          ? `SELECT c.id, c.number, c.subject, c.customer_email, c.status, c.tags, c.assignee_agent_id, c.snoozed_until, c.created_at, c.updated_at, c.mailbox_id
             FROM conversations c JOIN threads t ON t.conversation_id = c.id
             WHERE t.id = $1`
          : `SELECT c.id, c.number, c.subject, c.customer_email, c.status, c.tags, c.assignee_agent_id, c.snoozed_until, c.created_at, c.updated_at, c.mailbox_id
             FROM conversations c JOIN threads t ON t.conversation_id = c.id
             WHERE t.id = $1 AND c.status <> 'deleted'`,
        [threadId],
      )
      const conversationRow = conversationRows[0]
      if (conversationRow === undefined) {
        return null
      }

      const threadRows = await db.query<ThreadRow>(
        `SELECT ${THREAD_COLUMNS} FROM threads WHERE conversation_id = $1 ORDER BY created_at, id`,
        [conversationRow.id],
      )
      // A merge moved it between the two reads. Look again where it went.
      if (!threadRows.some((row) => row.id === threadId.toLowerCase())) {
        return this.getConversationByThreadId(threadId, options)
      }

      return {
        ...toStoredConversation(conversationRow),
        threads: threadRows.map(toStoredThread),
      }
    },

    async deleteConversation(conversationId) {
      // No updated_at bump: a deleted conversation is never surfaced again,
      // so its sort key is meaningless — and leaving it untouched keeps the
      // row an exact record of its last LIVE activity (charter invariant #1:
      // storage keeps the mail; only visibility changes).
      //
      // snoozed_until = NULL (HT-77): migration 025's CHECK requires
      // `snoozed_until IS NULL OR status = 'pending'` — a snoozed `pending`
      // conversation being soft-deleted would otherwise flip `status` to
      // `'deleted'` while leaving a non-NULL `snoozed_until` behind,
      // violating that CHECK outright. Cleared unconditionally; a harmless
      // no-op write for every non-snoozed row (already NULL).
      const rows = await db.query<{ id: string }>(
        `UPDATE conversations SET status = 'deleted', snoozed_until = NULL WHERE id = $1 AND status <> 'deleted' RETURNING id`,
        [conversationId],
      )
      return rows.length === 1
    },

    async listMergeCandidates(conversationId, mailboxIds) {
      const rows = await db.query<ConversationSummaryRow>(
        `SELECT c.id, c.number, c.subject, c.customer_email, c.status, c.tags, c.assignee_agent_id, c.snoozed_until, c.created_at, c.updated_at, ${THREAD_COUNT_SUBQUERY}, ${LATEST_BODY_TEXT_SUBQUERY}
         FROM conversations c
         WHERE c.id <> $1
           AND c.status NOT IN ('deleted', 'spam')
           AND ${NORMALIZED('c.customer_email')} =
             (SELECT ${NORMALIZED('customer_email')} FROM conversations WHERE id = $1)
           AND ($2::uuid[] IS NULL OR c.mailbox_id IS NULL OR c.mailbox_id = ANY($2::uuid[]))
         ORDER BY c.updated_at DESC, c.id DESC
         LIMIT 50`,
        [conversationId, mailboxIds === null ? null : `{${mailboxIds.join(',')}}`],
      )
      return rows.map(toConversationSummary)
    },

    async mergeConversation({ targetId, sourceId, agentId, supportAddress }) {
      return db.transaction(async (tx) => {
        // Both rows locked in one fixed order, so two merges can't deadlock.
        // NO KEY: recording a reply as sent locks its thread, then writes an
        // event pointing at the conversation. A plain FOR UPDATE would block
        // that event while waiting here for the thread.
        const rows = await tx.query<{
          id: string
          number: number
          subject: string
          customer: string
          status: string
          mailbox_id: string | null
        }>(
          `SELECT id, number, subject, status, mailbox_id, ${NORMALIZED('customer_email')} AS customer
           FROM conversations WHERE id IN ($1, $2) AND status NOT IN ('deleted', 'spam')
           ORDER BY id FOR NO KEY UPDATE`,
          [targetId, sourceId],
        )
        const target = rows.find((row) => row.id === targetId)
        const source = rows.find((row) => row.id === sourceId)
        if (target === undefined || source === undefined || targetId === sourceId) return null
        if (target.customer !== source.customer) return 'different-customer'

        if (target.mailbox_id !== source.mailbox_id) {
          const undelivered = await tx.query(
            `SELECT 1 FROM threads
             WHERE conversation_id = $1
               AND (delivery_status IN ('pending', 'failed') OR draft_status = 'awaiting_review')
             LIMIT 1`,
            [sourceId],
          )
          if (undelivered.length > 0) return 'undelivered-reply'
        }

        // A key only means something to whoever sent it to the source, which
        // answers 404 from now on. Kept, it could match a key someone chooses
        // for a new reply in the target, which would then never be sent.
        await tx.query(
          'UPDATE threads SET conversation_id = $1, idempotency_key = NULL WHERE conversation_id = $2',
          [targetId, sourceId],
        )
        await tx.query(
          `UPDATE conversations t
           SET tags = t.tags || (
                 SELECT coalesce(jsonb_agg(tag), '[]'::jsonb)
                 FROM jsonb_array_elements(s.tags) tag WHERE NOT t.tags @> tag),
               assignee_agent_id = coalesce(t.assignee_agent_id, s.assignee_agent_id),
               -- Whichever wakes first, so that no follow-up is lost.
               snoozed_until = CASE WHEN t.status = 'pending'
                 THEN least(t.snoozed_until, s.snoozed_until) END
           FROM conversations s WHERE t.id = $1 AND s.id = $2`,
          [targetId, sourceId],
        )
        // What was merged into the source earlier keeps pointing at it. Changing
        // those rows here could deadlock with mail following them (ingest.ts).
        await tx.query(
          `UPDATE conversations SET status = 'deleted', snoozed_until = NULL, merged_into_id = $1
           WHERE id = $2`,
          [targetId, sourceId],
        )
        await appendThreadInTx(tx, targetId, {
          direction: 'note',
          messageId: null,
          fromAddress: supportAddress,
          bodyText: `Merged conversation #${source.number} (${source.subject}) into this one.`,
          authorAgentId: agentId,
        })
        // Open work mustn't disappear into a closed or snoozed conversation.
        if (
          (target.status === 'closed' && source.status !== 'closed') ||
          (target.status === 'pending' && source.status === 'active')
        ) {
          await applyStatusTransitionInTx(tx, targetId, target.status, 'active')
        }

        const [merged] = await tx.query<ConversationSummaryRow>(
          `SELECT c.id, c.number, c.subject, c.customer_email, c.status, c.tags, c.assignee_agent_id, c.snoozed_until, c.created_at, c.updated_at, ${THREAD_COUNT_SUBQUERY}, ${LATEST_BODY_TEXT_SUBQUERY}
           FROM conversations c WHERE c.id = $1`,
          [targetId],
        )
        return toConversationSummary(merged as ConversationSummaryRow)
      })
    },
  }
}

/**
 * Shared insert used by both `createConversation`'s first thread and
 * `appendThread`.
 *
 * When `thread.id` is supplied (the outbound-send path, specs/mail/sending.md
 * §2), the `id` column is set explicitly to that caller-generated UUID. When
 * omitted (the inbound path), the `id` column is left out of the INSERT
 * entirely so the schema's `gen_random_uuid()` default fires — passing an
 * explicit `id` in every case would either require the caller to always
 * generate one (defeating the point of a DB default) or special-case a
 * `null`/`undefined` id column value, which is not what "no id supplied"
 * means here.
 *
 * ## The idempotency-key get-or-insert (HT-16)
 *
 * The INSERT always carries `ON CONFLICT (conversation_id, idempotency_key)
 * WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING <columns>` — this is
 * harmless and never triggers when `thread.idempotencyKey` is omitted (a
 * `NULL` key can never collide with the partial unique index; see migration
 * 003's doc comment), which is exactly why the no-key path needs no separate
 * code path here to stay byte-identical to pre-HT-16 behavior. When a key IS
 * given and the insert is skipped because that `(conversation_id,
 * idempotency_key)` pair already exists, the `RETURNING` clause comes back
 * empty and this function falls back to a `SELECT` of that pre-existing row.
 * The caller (`appendThread`) is what wraps this in the transaction holding
 * the conversation row's `FOR UPDATE` lock, which is what makes the
 * conflict-then-select sequence race-free — see that method's doc comment.
 */
async function insertThread(
  tx: Queryable,
  conversationId: string,
  thread: NewThread,
): Promise<{ threadId: string; created: boolean; row: ThreadRow }> {
  // Derive author_kind from direction when the caller doesn't supply one
  // explicitly (HT-68; spec §2) — same "sensible default, explicit value
  // overrides it" shape as deliveryStatus below. inbound → customer,
  // outbound/note → agent; only the draft path passes 'assistant' itself.
  const authorKind: ThreadAuthorKind =
    thread.authorKind ?? (thread.direction === 'inbound' ? 'customer' : 'agent')
  const authorAgentId = thread.authorAgentId ?? null
  const authorAssistantId = thread.authorAssistantId ?? null
  const draftStatus = thread.draftStatus ?? null

  // Derive delivery_status from direction so the row always satisfies the
  // schema's direction↔status CHECK (migration 002): an outbound thread
  // defaults to 'pending' (its outbox starting state) unless the caller set a
  // status; an inbound thread is forced to NULL regardless of any status
  // passed, since delivery status is meaningless for received mail.
  //
  // HT-68 draft-aware carve-out (spec §2): a fresh draft insert
  // (draftStatus === 'awaiting_review', the only draft_status value ever
  // INSERTed rather than reached via resolveDraft's UPDATE) must NOT be
  // coerced to 'pending' — that would silently arm an unapproved draft for
  // the delivery worker, exactly the illegal state migration 021's CHECK
  // forbids. 'discarded' is included in the same guard for symmetry (the
  // schema forbids a non-null delivery_status alongside it too), even
  // though nothing in this codebase inserts a fresh 'discarded' row today.
  const isUnresolvedDraftInsert = draftStatus === 'awaiting_review' || draftStatus === 'discarded'
  const deliveryStatus =
    thread.direction === 'outbound'
      ? isUnresolvedDraftInsert
        ? null
        : (thread.deliveryStatus ?? 'pending')
      : null
  const idempotencyKey = thread.idempotencyKey ?? null
  // jsonb columns take a caller-serialized string, per src/db/client.ts's
  // module doc — `SqlValue` deliberately has no "plain object" member, so
  // this is the one place a `SendEnvelope` is turned into JSON text.
  const sendEnvelopeJson =
    thread.sendEnvelope !== undefined ? JSON.stringify(thread.sendEnvelope) : null

  const rows =
    thread.id !== undefined
      ? await tx.query<ThreadRow>(
          `INSERT INTO threads (id, conversation_id, direction, message_id, in_reply_to, from_address, body_text, body_html, delivery_status, idempotency_key, send_envelope, author_kind, author_agent_id, author_assistant_id, draft_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           ON CONFLICT (conversation_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
           RETURNING ${THREAD_COLUMNS}`,
          [
            thread.id,
            conversationId,
            thread.direction,
            thread.messageId,
            thread.inReplyTo ?? null,
            thread.fromAddress,
            thread.bodyText ?? null,
            thread.bodyHtml ?? null,
            deliveryStatus,
            idempotencyKey,
            sendEnvelopeJson,
            authorKind,
            authorAgentId,
            authorAssistantId,
            draftStatus,
          ],
        )
      : await tx.query<ThreadRow>(
          `INSERT INTO threads (conversation_id, direction, message_id, in_reply_to, from_address, body_text, body_html, delivery_status, idempotency_key, send_envelope, author_kind, author_agent_id, author_assistant_id, draft_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
           ON CONFLICT (conversation_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
           RETURNING ${THREAD_COLUMNS}`,
          [
            conversationId,
            thread.direction,
            thread.messageId,
            thread.inReplyTo ?? null,
            thread.fromAddress,
            thread.bodyText ?? null,
            thread.bodyHtml ?? null,
            deliveryStatus,
            idempotencyKey,
            sendEnvelopeJson,
            authorKind,
            authorAgentId,
            authorAssistantId,
            draftStatus,
          ],
        )

  if (rows.length === 1) {
    return { threadId: rows[0].id, created: true, row: rows[0] }
  }

  // Conflict: DO NOTHING skipped the insert, which is only possible when
  // idempotencyKey is non-null (see the doc comment above) — fetch the row
  // that already holds this (conversationId, idempotencyKey) pair.
  const existing = await tx.query<ThreadRow>(
    `SELECT ${THREAD_COLUMNS} FROM threads WHERE conversation_id = $1 AND idempotency_key = $2`,
    [conversationId, idempotencyKey],
  )
  const existingRow = existing[0]
  if (existingRow === undefined) {
    // Structurally unreachable: ON CONFLICT only fires against a row that
    // satisfies this exact WHERE, inside the same transaction. Thrown rather
    // than silently returning a made-up result if it ever did happen.
    throw new Error(
      `insertThread: ON CONFLICT DO NOTHING skipped the insert but no existing row was found for conversation ${conversationId}, idempotency key ${idempotencyKey}`,
    )
  }
  return { threadId: existingRow.id, created: false, row: existingRow }
}

/**
 * Coerce a `timestamptz` column value into a `Date`. PGlite (verified
 * against the installed 0.5.4) already parses `timestamptz` results into
 * genuine `Date` instances, so `value instanceof Date` is the common case
 * in practice — but this stays defensive against a future `Db`
 * implementation (e.g. a Supabase/`pg` connection configured with a
 * different type-parser setup) that hands back an ISO-8601 string instead,
 * since `Db`/`Queryable` promise no more than "SQL in, rows out" about
 * value types.
 */
function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

function toStoredConversation(row: ConversationRow): StoredConversation {
  return {
    id: row.id,
    number: row.number,
    subject: row.subject,
    customerEmail: row.customer_email,
    status: row.status as StoredConversation['status'],
    // Cast, not parsed — same reasoning as send_envelope in toStoredThread:
    // this codebase is the only writer (always a JSON string array), and the
    // jsonb arrives already decoded.
    tags: row.tags as string[],
    assigneeAgentId: row.assignee_agent_id,
    snoozedUntil: row.snoozed_until === null ? null : toDate(row.snoozed_until),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
    mailboxId: row.mailbox_id ?? null,
  }
}

/**
 * Map a {@link ConversationSummaryRow} to the wire-adjacent
 * {@link ConversationSummary} shape. The `status` cast is safe on the same
 * grounds as {@link toStoredConversation}'s: `listConversations`'s own WHERE
 * clause (see above) never lets a `'deleted'` row reach this mapper, so the
 * narrower {@link ConversationStatus} union always holds in practice even
 * though the column itself is untyped `text` at the SQL level.
 */
function toConversationSummary(row: ConversationSummaryRow): ConversationSummary {
  return {
    id: row.id,
    number: row.number,
    subject: row.subject,
    customerEmail: row.customer_email,
    status: row.status as ConversationSummary['status'],
    threadCount: row.thread_count,
    preview: derivePreview(row.latest_body_text),
    tags: row.tags as string[],
    assigneeAgentId: row.assignee_agent_id,
    snoozedUntil: row.snoozed_until === null ? null : toDate(row.snoozed_until),
    createdAt: toDate(row.created_at),
    updatedAt: toDate(row.updated_at),
  }
}

function toStoredThread(row: ThreadRow): StoredThread {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    direction: row.direction as StoredThread['direction'],
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
    fromAddress: row.from_address,
    bodyText: row.body_text,
    bodyHtml: row.body_html,
    deliveryStatus: row.delivery_status as StoredThread['deliveryStatus'],
    idempotencyKey: row.idempotency_key,
    // Cast, not parsed: this codebase is the only writer of send_envelope
    // (insertThread, always via JSON.stringify of a SendEnvelope), and the
    // jsonb column already arrives decoded (see ThreadRow's doc comment).
    sendEnvelope: row.send_envelope as SendEnvelope | null,
    claimedUntil: row.claimed_until === null ? null : toDate(row.claimed_until),
    customerViewedAt: row.customer_viewed_at === null ? null : toDate(row.customer_viewed_at),
    createdAt: toDate(row.created_at),
    authorKind: row.author_kind as ThreadAuthorKind,
    authorAgentId: row.author_agent_id,
    authorAssistantId: row.author_assistant_id,
    draftStatus: row.draft_status as DraftStatus | null,
    approvedByAgentId: row.approved_by_agent_id,
    draftResolvedAt: row.draft_resolved_at === null ? null : toDate(row.draft_resolved_at),
    draftEdited: row.draft_edited,
  }
}
