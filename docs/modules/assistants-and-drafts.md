# Assistants: identity, capabilities, drafts, and approval

An **Assistant** is an AI actor principal — never a human (that's an
**Agent**; see [README.md](./README.md)'s vocabulary section). A module that
wants to read conversations and propose replies authenticates as an
Assistant, using a bearer token an admin Agent mints for it. An Assistant
can never send mail directly: every customer-facing reply it writes is a
draft, and a human Agent must approve it before anything reaches the
customer. An internal note is the one exception — `POST
/api/v1/conversations/{id}/notes` (below) is a direct write, visible to
Agents immediately, with no draft/approval step, because a note never
reaches the customer in the first place.

Examples below use the same `$BASE_URL`, `$HELPTHREAD_API_TOKEN`, and
`$ADMIN_AGENT_ID` as [webhooks.md](./webhooks.md) for the **admin**
endpoints (creating/managing Assistants, approving/discarding drafts — all
Agent actions). The Assistant's own token, once minted, is a completely
separate credential used only by the module itself.

## Creating an assistant

```sh
curl -X POST "$BASE_URL/api/v1/assistants" \
  -H "Authorization: Bearer $HELPTHREAD_API_TOKEN" \
  -H "X-Helpthread-Agent-Id: $ADMIN_AGENT_ID" \
  -H "Content-Type: application/json" \
  -d '{"name": "Draft Assistant", "module": "your-module-slug"}'
```

Both `name` (1–200 characters) and `module` (1–100 characters, free text —
nothing validates it against a registry) are required; either missing or
out of range is `400 validation_failed`. Add `"canTriage": true` only if the
module needs to change tags and status ([below](#letting-an-assistant-change-tags-and-status)).

Response, `201`:

```json
{
  "assistant": {
    "id": "c7a1...-uuid",
    "name": "Draft Assistant",
    "module": "your-module-slug",
    "status": "active",
    "canTriage": false,
    "createdByAgentId": "<admin Agent's uuid>",
    "createdAt": "2026-07-19T00:00:00.000Z",
    "updatedAt": "2026-07-19T00:00:00.000Z"
  },
  "token": "ht_asst_c7a1...-uuid_<secret>"
}
```

## Token handling

**`token` is shown exactly once, in the create (or rotate) response.** Only
a SHA-256 digest of its secret half is ever persisted — there is no "reveal
token" endpoint and no way to recover a lost one. Copy it immediately into
wherever your module reads its configuration (an environment variable is
the normal choice) and treat it like any other high-entropy secret: never
commit it, never log it.

The token has the shape `ht_asst_<assistantId>_<secret>`. Use it as-is on
every Assistant-authenticated request:

```sh
curl "$BASE_URL/api/v1/conversations/$CONVERSATION_ID" \
  -H "Authorization: Bearer $ASSISTANT_TOKEN"
```

Note there is **no** `X-Helpthread-Agent-Id` header on Assistant-
authenticated calls — the token itself carries the Assistant's identity;
that header is only for Agent-authenticated calls (creating/managing
Assistants, approving/discarding drafts — see below).

**Rotation** mints a fresh secret for the *same* assistant id (so any
`author_assistant_id` a past draft already recorded stays valid) and
returns the new token once; the old one stops verifying immediately —
there is no overlap window:

```sh
curl -X POST "$BASE_URL/api/v1/assistants/$ASSISTANT_ID/rotate-token" \
  -H "Authorization: Bearer $HELPTHREAD_API_TOKEN" \
  -H "X-Helpthread-Agent-Id: $ADMIN_AGENT_ID"
```

Also available, both admin-only: `GET /api/v1/assistants` (roster, never
includes any token) and `PATCH /api/v1/assistants/{id}` with `{"name":
...}`, `{"status": "active" | "disabled"}` and/or `{"canTriage": true | false}` — a `disabled` Assistant's
token stops authenticating immediately, without needing rotation.

## What an Assistant can do

An Assistant's token authenticates it, but that alone doesn't authorize
every route — there is exactly one capability-enforcement point
(`src/api/index.ts`), and by default it allows an Assistant through to only:

- `GET /api/v1/conversations` and `GET /api/v1/conversations/{id}` — the
  same read surface an Agent's UI uses, so a module can pull full thread
  content once a webhook tells it something changed.
- `POST /api/v1/conversations/{id}/drafts` — propose a reply (below).
- `POST /api/v1/conversations/{id}/notes` — leave an internal note.

Every other route — including anything under `/api/v1/webhooks`,
`/api/v1/assistants`, sending a reply, changing the assignee, or
approving/discarding a draft — answers `403 forbidden` to an Assistant
caller, even though the token itself is valid.

### Letting an Assistant change tags and status

A module that sorts incoming mail needs to write tags and status. An admin
Agent can allow that for one Assistant by setting `canTriage`, either when
creating it or later:

```sh
curl -X PATCH "$BASE_URL/api/v1/assistants/$ASSISTANT_ID" \
  -H "Authorization: Bearer $HELPTHREAD_API_TOKEN" \
  -H "X-Helpthread-Agent-Id: $ADMIN_AGENT_ID" \
  -H "Content-Type: application/json" \
  -d '{"canTriage": true}'
```

It adds exactly two routes, and takes effect on the next request:

- `PUT /api/v1/conversations/{id}/tags`
- `PATCH /api/v1/conversations/{id}` — status, including closing, marking as
  spam, and snoozing.

Tags are free text, and every webhook subscribed to
`conversation.tags_changed` receives them. A module that puts customer
details in a tag sends them to those webhooks too, so use short labels only.

It is off unless an admin turns it on. Never give a module the deployment's
service token to get around this: that token can do everything.

Soft-deleted conversations are invisible to an Assistant exactly as they
are to everyone else: a `404`, indistinguishable from never having existed.

## Posting a draft

```sh
curl -X POST "$BASE_URL/api/v1/conversations/$CONVERSATION_ID/drafts" \
  -H "Authorization: Bearer $ASSISTANT_TOKEN" \
  -H "Idempotency-Key: $EVENT_ID" \
  -H "Content-Type: application/json" \
  -d '{"bodyText": "Thanks for reaching out — here is how to reset your password..."}'
```

- `bodyText` is required, 1–5000 characters. `bodyHtml` is optional (no
  length bound, but must be a string if present).
- `Idempotency-Key` is **required** — use the triggering webhook delivery's
  `eventId` (the pattern this guide recommends throughout): if the same
  `conversation.message_received` delivery is retried, replaying the same
  `Idempotency-Key` against the same conversation returns the original
  draft instead of creating a second one. This is enforced server-side, not
  just a convention — draft creation is idempotent by construction.

Response, `201`, a `ThreadView` (the same shape the conversation-detail
endpoint returns for any thread):

```json
{
  "id": "d4e2...-uuid",
  "direction": "outbound",
  "from": "support@your-helpdesk.example.com",
  "bodyText": "Thanks for reaching out — here is how to reset your password...",
  "bodyHtml": null,
  "deliveryStatus": null,
  "customerViewedAt": null,
  "attachments": [],
  "createdAt": "2026-07-19T00:00:05.000Z",
  "authorKind": "assistant",
  "draftStatus": "awaiting_review"
}
```

Note `deliveryStatus: null` — a draft is inert until an Agent approves it;
nothing about posting a draft can cause mail to leave the system. Posting a
draft fires a `draft.created` event ([webhooks.md](./webhooks.md)'s
vocabulary) with `{ threadId, assistantId }`. An unresolved draft also does
**not** reopen a closed conversation or bump its activity timestamp — a
draft sitting in the review queue is not, by itself, evidence that a human
looked at anything.

## The Agent approval flow

Everything past this point is an **Agent** action. The core inbox UI does this for a
human clicking "approve" or "discard" and consumes exactly the same API, so these are
also the calls to build your own review tooling against. All three require
`Authorization: Bearer $HELPTHREAD_API_TOKEN` + `X-Helpthread-Agent-Id: <acting Agent's
uuid>` — missing either is `401`.

**List the review queue** (every conversation's drafts, across the whole
deployment, newest first):

```sh
curl "$BASE_URL/api/v1/drafts?status=awaiting_review" \
  -H "Authorization: Bearer $HELPTHREAD_API_TOKEN" \
  -H "X-Helpthread-Agent-Id: $ADMIN_AGENT_ID"
```

`status=awaiting_review` is required and is the only legal value — resolved
drafts show up in their conversation's own detail view, not here. Supports
`limit` (default 25, max 50) and keyset `cursor` pagination via the
returned `nextCursor`.

**Approve**, optionally editing the body first:

```sh
# Approve as-written
curl -X POST "$BASE_URL/api/v1/drafts/$THREAD_ID/approve" \
  -H "Authorization: Bearer $HELPTHREAD_API_TOKEN" \
  -H "X-Helpthread-Agent-Id: $ADMIN_AGENT_ID"

# Approve with edits (recorded as draftEdited: true)
curl -X POST "$BASE_URL/api/v1/drafts/$THREAD_ID/approve" \
  -H "Authorization: Bearer $HELPTHREAD_API_TOKEN" \
  -H "X-Helpthread-Agent-Id: $ADMIN_AGENT_ID" \
  -H "Content-Type: application/json" \
  -d '{"bodyText": "Edited reply text..."}'
```

Approval is a state transition, not a resend: it mints the reply's threading token and
Message-ID, derives the envelope (recipient, subject, `In-Reply-To`/`References`) exactly
as a normal Agent reply does, and hands off to the same delivery worker. Fires
`draft.resolved` immediately (`{ threadId, resolution: 'approved', edited }`), and
`conversation.reply_sent` only once delivery confirms `sent` — not at accept-for-send time,
so modules reacting to "we replied" get truth, not intent.

Refused `404` (indistinguishable-from-nonexistent) if the conversation is missing or
soft-deleted, or `$THREAD_ID` doesn't name a draft currently `awaiting_review`; refused
`409 conflict` if the conversation is `spam`.

**Discard** (no send, row kept for audit):

```sh
curl -X POST "$BASE_URL/api/v1/drafts/$THREAD_ID/discard" \
  -H "Authorization: Bearer $HELPTHREAD_API_TOKEN" \
  -H "X-Helpthread-Agent-Id: $ADMIN_AGENT_ID"
```

Sets `draftStatus: 'discarded'` and fires `draft.resolved` (`{ threadId,
resolution: 'discarded', edited: false }`). No `spam` restriction — discarding
a draft on a spam conversation is harmless, unlike approving one.

Both approve and discard return the updated `ThreadView` on success, the
same shape draft-creation returns above.

## Invariants worth knowing, test-asserted in the engine

- An Assistant call can never, by itself, cause outbound mail — the only
  path to a sent message is an Agent's explicit approval.
- A draft never leaves the system without an approving Agent's identity
  recorded on the row (`approved_by_agent_id`).
- An unresolved or discarded draft is excluded from a conversation's
  preview text and thread count — it isn't conversation content until it
  sends.
