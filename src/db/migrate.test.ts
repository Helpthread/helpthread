import { afterEach, describe, expect, it } from 'vitest'
import { createPgliteDb, type Db } from './client.js'
import {
  MIGRATION_027_LOCK_DOWN_DATA_API as MIGRATION_027_SQL,
  MIGRATIONS,
  migrate,
  splitStatements,
} from './migrate.js'

describe('migrate', () => {
  let db: Db | undefined

  afterEach(async () => {
    await db?.close()
    db = undefined
  })

  it('has a unique, strictly increasing id for every migration — the source-level guard against the id collision that nearly shipped silently (issue #152: a duplicate id is recorded as already-applied and SKIPPED by migrate(), never rejected, so this is the one check that catches it, including on a PR whose id collides with a migration main already merged)', () => {
    const ids = MIGRATIONS.map((m) => m.id)
    for (let i = 1; i < ids.length; i += 1) {
      expect(ids[i]).toBeGreaterThan(ids[i - 1])
    }
  })

  it('creates the conversations and threads tables, with gen_random_uuid() working', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )
    // A real UUID came back — proves gen_random_uuid() actually ran, not
    // just that the column accepted a default.
    expect(conversation.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    )

    const [thread] = await db.query<{ id: string }>(
      `INSERT INTO threads (conversation_id, direction, from_address, author_kind)
       VALUES ($1, 'inbound', $2, 'customer') RETURNING id`,
      [conversation.id, 'customer@example.test'],
    )
    expect(thread.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('records exactly one _migrations row per migration', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const rows = await db.query<{ id: number; name: string }>(
      'SELECT id, name FROM _migrations ORDER BY id',
    )
    expect(rows).toEqual([
      { id: 1, name: 'conversations_and_threads' },
      { id: 2, name: 'add_thread_delivery_status' },
      { id: 3, name: 'add_thread_send_idempotency' },
      { id: 4, name: 'four_state_conversation_status' },
      { id: 5, name: 'conversation_number' },
      { id: 6, name: 'tags_and_assignee' },
      { id: 7, name: 'note_thread_direction' },
      { id: 8, name: 'customer_viewed_at' },
      { id: 9, name: 'mailboxes' },
      { id: 10, name: 'mailbox_oauth_tokens' },
      { id: 11, name: 'gmail_watch_state' },
      { id: 12, name: 'inbound_deliveries' },
      { id: 13, name: 'queue_jobs' },
      { id: 14, name: 'inbound_delivery_lease' },
      { id: 15, name: 'thread_attachments' },
      { id: 16, name: 'gmail_reconcile_lease' },
      { id: 17, name: 'mailboxes_disconnected_status' },
      { id: 18, name: 'agents_and_auth' },
      { id: 19, name: 'inbound_delivery_forged_tokens' },
      { id: 20, name: 'assistants' },
      { id: 21, name: 'threads_actor_model' },
      { id: 22, name: 'webhook_endpoints' },
      { id: 23, name: 'event_outbox' },
      { id: 24, name: 'saved_replies' },
      { id: 25, name: 'conversation_snooze' },
      { id: 26, name: 'webauthn' },
      { id: 27, name: 'lock_down_data_api' },
      { id: 28, name: 'imap_transport' },
      { id: 29, name: 'conversation_mailbox_id' },
      { id: 30, name: 'module_deployer' },
      { id: 31, name: 'webhook_endpoints_url_unique' },
      { id: 32, name: 'module_install_credential_escrow' },
      { id: 33, name: 'module_installs_cleanup_pending_state' },
      { id: 34, name: 'customer_email_lookup' },
      { id: 35, name: 'delivery_retry_schedule' },
    ])
  })

  it('is idempotent: a second call is a clean no-op', async () => {
    db = await createPgliteDb()
    await migrate(db)
    await migrate(db) // must not throw (e.g. "relation already exists")

    const rows = await db.query<{ id: number }>('SELECT id FROM _migrations ORDER BY id')
    expect(rows).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
      { id: 4 },
      { id: 5 },
      { id: 6 },
      { id: 7 },
      { id: 8 },
      { id: 9 },
      { id: 10 },
      { id: 11 },
      { id: 12 },
      { id: 13 },
      { id: 14 },
      { id: 15 },
      { id: 16 },
      { id: 17 },
      { id: 18 },
      { id: 19 },
      { id: 20 },
      { id: 21 },
      { id: 22 },
      { id: 23 },
      { id: 24 },
      { id: 25 },
      { id: 26 },
      { id: 27 },
      { id: 28 },
      { id: 29 },
      { id: 30 },
      { id: 31 },
      { id: 32 },
      { id: 33 },
      { id: 34 },
      { id: 35 },
    ])
  })

  it('migration 002 ties delivery_status to direction: inbound must be NULL, outbound must be pending/sent/failed', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    // Inbound → NULL is the only legal value.
    const [nullRow] = await db.query<{ delivery_status: string | null }>(
      `INSERT INTO threads (conversation_id, direction, from_address, author_kind)
       VALUES ($1, 'inbound', $2, 'customer') RETURNING delivery_status`,
      [conversation.id, 'customer@example.test'],
    )
    expect(nullRow.delivery_status).toBeNull()

    // Outbound → one of the three outbox states.
    const [pendingRow] = await db.query<{ delivery_status: string | null }>(
      `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
       VALUES ($1, 'outbound', $2, 'pending', 'agent') RETURNING delivery_status`,
      [conversation.id, 'support@example.test'],
    )
    expect(pendingRow.delivery_status).toBe('pending')

    // Outbound with an out-of-domain value → rejected.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
         VALUES ($1, 'outbound', $2, 'bogus', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()

    // Cross-column invariant: an INBOUND thread may NOT carry a status...
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
         VALUES ($1, 'inbound', $2, 'sent', 'customer')`,
        [conversation.id, 'customer@example.test'],
      ),
    ).rejects.toThrow()

    // ...and an OUTBOUND thread may NOT be left NULL (invisible to a delivery worker).
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
         VALUES ($1, 'outbound', $2, NULL, 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()
  })

  it('migration 002 upgrades a NON-fresh 001 database with preexisting outbound rows (backfills, does not fail)', async () => {
    db = await createPgliteDb()

    // Apply ONLY migration 001, then write an outbound thread the way a
    // pre-002 deployment would have — no delivery_status column yet.
    await migrate(db, { throughId: 1 })
    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )
    const [outbound] = await db.query<{ id: string }>(
      `INSERT INTO threads (conversation_id, direction, from_address)
       VALUES ($1, 'outbound', $2) RETURNING id`,
      [conversation.id, 'support@example.test'],
    )

    // Now apply 002 over that existing data. Without the backfill this throws
    // (the preexisting outbound row is NULL and violates the new CHECK).
    await expect(migrate(db)).resolves.toBeUndefined()

    // The preexisting outbound row was backfilled to 'pending', and the
    // constraint is now live (a fresh NULL outbound insert is rejected).
    const [row] = await db.query<{ delivery_status: string | null }>(
      'SELECT delivery_status FROM threads WHERE id = $1',
      [outbound.id],
    )
    expect(row.delivery_status).toBe('pending')
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
         VALUES ($1, 'outbound', $2, NULL, 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()
  })

  it('migration 003 ties idempotency_key and send_envelope to direction: inbound must be NULL, outbound may carry either', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    // Outbound with both columns set is legal.
    const [outboundRow] = await db.query<{
      idempotency_key: string | null
      send_envelope: { to: string[]; subject: string } | null
      claimed_until: string | null
    }>(
      `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, idempotency_key, send_envelope, author_kind)
       VALUES ($1, 'outbound', $2, 'pending', $3, $4, 'agent')
       RETURNING idempotency_key, send_envelope, claimed_until`,
      [
        conversation.id,
        'support@example.test',
        'retry-key-1',
        JSON.stringify({ to: ['customer@example.test'], subject: 'Re: Help' }),
      ],
    )
    expect(outboundRow.idempotency_key).toBe('retry-key-1')
    expect(outboundRow.send_envelope).toEqual({
      to: ['customer@example.test'],
      subject: 'Re: Help',
    })
    expect(outboundRow.claimed_until).toBeNull()

    // Outbound with neither column set (the no-key path) is also legal.
    const [outboundNoKeyRow] = await db.query<{ idempotency_key: string | null }>(
      `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
       VALUES ($1, 'outbound', $2, 'pending', 'agent') RETURNING idempotency_key`,
      [conversation.id, 'support@example.test'],
    )
    expect(outboundNoKeyRow.idempotency_key).toBeNull()

    // Inbound may NOT carry an idempotency_key...
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, idempotency_key, author_kind)
         VALUES ($1, 'inbound', $2, $3, 'customer')`,
        [conversation.id, 'customer@example.test', 'some-key'],
      ),
    ).rejects.toThrow()

    // ...nor a send_envelope.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, send_envelope, author_kind)
         VALUES ($1, 'inbound', $2, $3, 'customer')`,
        [conversation.id, 'customer@example.test', JSON.stringify({ to: [], subject: '' })],
      ),
    ).rejects.toThrow()
  })

  it('migration 003 enforces one idempotency_key per conversation via the partial unique index, but never collides on NULL', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    await db.query(
      `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, idempotency_key, author_kind)
       VALUES ($1, 'outbound', $2, 'pending', 'dup-key', 'agent')`,
      [conversation.id, 'support@example.test'],
    )

    // A second outbound row in the SAME conversation with the SAME key collides.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, idempotency_key, author_kind)
         VALUES ($1, 'outbound', $2, 'pending', 'dup-key', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()

    // Two NULL-key outbound rows in the same conversation never collide (the
    // partial index excludes NULL keys entirely) — this is the "no key ⇒ no
    // dedup protection" contract, enforced at the schema level too.
    await db.query(
      `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
       VALUES ($1, 'outbound', $2, 'pending', 'agent')`,
      [conversation.id, 'support@example.test'],
    )
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
         VALUES ($1, 'outbound', $2, 'pending', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).resolves.toBeDefined()
  })

  it('migration 003 upgrades a NON-fresh 002 database with preexisting outbound rows (no backfill needed, does not fail)', async () => {
    db = await createPgliteDb()

    // Apply only through migration 002, then write an outbound thread the way
    // a pre-003 deployment would have — no idempotency/envelope/lease columns
    // yet.
    await migrate(db, { throughId: 2 })
    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )
    const [outbound] = await db.query<{ id: string }>(
      `INSERT INTO threads (conversation_id, direction, from_address, delivery_status)
       VALUES ($1, 'outbound', $2, 'pending') RETURNING id`,
      [conversation.id, 'support@example.test'],
    )

    // Applying 003 over that existing data must not fail — the new columns
    // default to NULL, which satisfies both new CHECK constraints as-is.
    await expect(migrate(db)).resolves.toBeUndefined()

    const [row] = await db.query<{
      idempotency_key: string | null
      send_envelope: unknown
      claimed_until: string | null
    }>('SELECT idempotency_key, send_envelope, claimed_until FROM threads WHERE id = $1', [
      outbound.id,
    ])
    expect(row).toEqual({ idempotency_key: null, send_envelope: null, claimed_until: null })
  })

  it("migration 004 upgrades a NON-fresh 003 database: 'open' rows become 'active', closed/deleted untouched", async () => {
    // A local const binding so the helper closures below see a narrowed `Db`
    // (the shared `db` let stays assigned for afterEach's cleanup).
    const database = await createPgliteDb()
    db = database

    // Apply only through migration 003, then write conversations the way a
    // pre-004 deployment would have — the old open/closed/deleted model.
    await migrate(database, { throughId: 3 })
    const insert = async (status: string) => {
      const [row] = await database.query<{ id: string }>(
        'INSERT INTO conversations (customer_email, status) VALUES ($1, $2) RETURNING id',
        ['customer@example.test', status],
      )
      return row.id
    }
    const openId = await insert('open')
    const closedId = await insert('closed')
    const deletedId = await insert('deleted')

    // Applying 004 over that existing data must not fail — the old CHECK is
    // dropped BEFORE the open→active backfill (order is load-bearing; see the
    // migration's doc comment).
    await expect(migrate(database)).resolves.toBeUndefined()

    const statusOf = async (id: string) =>
      (
        await database.query<{ status: string }>('SELECT status FROM conversations WHERE id = $1', [
          id,
        ])
      )[0].status
    expect(await statusOf(openId)).toBe('active')
    expect(await statusOf(closedId)).toBe('closed')
    expect(await statusOf(deletedId)).toBe('deleted')
  })

  it("migration 004 installs the four-state model: default is 'active', all four + deleted accepted, 'open' rejected", async () => {
    db = await createPgliteDb()
    await migrate(db)

    // The column default moved to 'active' — a status-less INSERT (the
    // inbound-mail path) creates an active conversation.
    const [defaulted] = await db.query<{ status: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING status',
      ['customer@example.test'],
    )
    expect(defaulted.status).toBe('active')

    for (const status of ['pending', 'closed', 'spam', 'deleted']) {
      await expect(
        db.query('INSERT INTO conversations (customer_email, status) VALUES ($1, $2)', [
          'customer@example.test',
          status,
        ]),
      ).resolves.toBeDefined()
    }

    // The pre-004 value is no longer legal — the migration is a rename, not a
    // widening that quietly keeps both spellings alive.
    await expect(
      db.query('INSERT INTO conversations (customer_email, status) VALUES ($1, $2)', [
        'customer@example.test',
        'open',
      ]),
    ).rejects.toThrow()
  })

  it('migration 005 upgrades a NON-fresh 004 database: existing rows numbered in creation order, the sequence continues after them', async () => {
    const database = await createPgliteDb()
    db = database

    // Apply only through migration 004, then write conversations the way a
    // pre-005 deployment would have — no number column yet. Explicit,
    // strictly-increasing created_at values so "creation order" is fully
    // controlled rather than relying on clock granularity.
    await migrate(database, { throughId: 4 })
    const insert = async (createdAt: string) => {
      const [row] = await database.query<{ id: string }>(
        'INSERT INTO conversations (customer_email, created_at) VALUES ($1, $2) RETURNING id',
        ['customer@example.test', createdAt],
      )
      return row.id
    }
    // Inserted out of creation order on purpose — the backfill must number by
    // created_at, not by insertion/physical order.
    const second = await insert('2026-01-02T00:00:00.000Z')
    const first = await insert('2026-01-01T00:00:00.000Z')
    const third = await insert('2026-01-03T00:00:00.000Z')

    await expect(migrate(database)).resolves.toBeUndefined()

    const numberOf = async (id: string) =>
      (
        await database.query<{ number: number }>('SELECT number FROM conversations WHERE id = $1', [
          id,
        ])
      )[0].number
    expect(await numberOf(first)).toBe(1)
    expect(await numberOf(second)).toBe(2)
    expect(await numberOf(third)).toBe(3)

    // The sequence picked up AFTER the backfilled rows — a fresh insert is #4.
    const [fresh] = await database.query<{ number: number }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING number',
      ['customer@example.test'],
    )
    expect(fresh.number).toBe(4)
  })

  it('migration 005 on a fresh database: numbering starts at 1, increments per insert, and duplicates are rejected', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [a] = await db.query<{ number: number }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING number',
      ['customer@example.test'],
    )
    const [b] = await db.query<{ number: number }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING number',
      ['customer@example.test'],
    )
    expect(a.number).toBe(1)
    expect(b.number).toBe(2)

    // UNIQUE holds — a manual duplicate is rejected at the schema level.
    await expect(
      db.query('INSERT INTO conversations (customer_email, number) VALUES ($1, $2)', [
        'customer@example.test',
        1,
      ]),
    ).rejects.toThrow()
  })

  it('migration 006 upgrades a NON-fresh 005 database: existing rows get [] tags and NULL assignee; the assignee CHECK is live', async () => {
    const database = await createPgliteDb()
    db = database

    await migrate(database, { throughId: 5 })
    const [existing] = await database.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    // Bounded to throughId: 17 — this test is about migration 006's OWN
    // upgrade behavior, which migration 018 later supersedes (it drops
    // `assignee` entirely; see that migration's own test). Running the
    // unbounded migrate() here would apply 018 too and this SELECT would
    // fail with "column assignee does not exist".
    await expect(migrate(database, { throughId: 17 })).resolves.toBeUndefined()

    const [row] = await database.query<{ tags: unknown; assignee: string | null }>(
      'SELECT tags, assignee FROM conversations WHERE id = $1',
      [existing.id],
    )
    expect(row).toEqual({ tags: [], assignee: null })

    // 'me' and NULL are the only legal assignee values (spec §4f) — the
    // CHECK rejects anything else at the schema level.
    await expect(
      database.query('UPDATE conversations SET assignee = $1 WHERE id = $2', ['me', existing.id]),
    ).resolves.toBeDefined()
    await expect(
      database.query('UPDATE conversations SET assignee = $1 WHERE id = $2', [
        'someone-else',
        existing.id,
      ]),
    ).rejects.toThrow()
  })

  it("migration 007 admits 'note' threads with NULL delivery status only; existing direction rules stay intact", async () => {
    const database = await createPgliteDb()
    db = database
    await migrate(database)

    const [conversation] = await database.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    // A note with NULL delivery status is legal…
    const [note] = await database.query<{ delivery_status: string | null }>(
      `INSERT INTO threads (conversation_id, direction, from_address, body_text, author_kind)
       VALUES ($1, 'note', $2, 'internal context', 'agent') RETURNING delivery_status`,
      [conversation.id, 'support@example.test'],
    )
    expect(note.delivery_status).toBeNull()

    // …a note with ANY delivery status is not (delivery is not a concept
    // for a message that is never sent)…
    await expect(
      database.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
         VALUES ($1, 'note', $2, 'sent', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()

    // …and the pre-007 rules survived the constraint swap: outbound still
    // must carry a status, and an unknown direction is still rejected.
    await expect(
      database.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind)
         VALUES ($1, 'outbound', $2, NULL, 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()
    await expect(
      database.query(
        `INSERT INTO threads (conversation_id, direction, from_address, author_kind)
         VALUES ($1, 'bogus', $2, 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()
  })
  it('migration 008 ties customer_viewed_at to direction: outbound may carry one, inbound and note may not', async () => {
    const database = await createPgliteDb()
    db = database
    await migrate(database)

    const [conversation] = await database.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    await expect(
      database.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, customer_viewed_at, author_kind)
         VALUES ($1, 'outbound', $2, 'sent', now(), 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).resolves.toBeDefined()

    for (const direction of ['inbound', 'note']) {
      const authorKind = direction === 'inbound' ? 'customer' : 'agent'
      await expect(
        database.query(
          `INSERT INTO threads (conversation_id, direction, from_address, customer_viewed_at, author_kind)
           VALUES ($1, $2, $3, now(), $4)`,
          [conversation.id, direction, 'customer@example.test', authorKind],
        ),
      ).rejects.toThrow()
    }
  })

  it('migration 009 creates mailboxes with a default status, enforces the address UNIQUE constraint and the status CHECK', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [mailbox] = await db.query<{
      id: string
      status: string
      created_at: string
      updated_at: string
    }>(
      `INSERT INTO mailboxes (address, provider) VALUES ($1, $2)
       RETURNING id, status, created_at, updated_at`,
      ['support@example.test', 'gmail'],
    )
    expect(mailbox.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(mailbox.status).toBe('active')
    expect(mailbox.created_at).toBeDefined()
    expect(mailbox.updated_at).toBeDefined()

    // A second mailbox at the SAME address collides — gmail-push.md §3 needs
    // emailAddress to resolve to exactly one mailbox.
    await expect(
      db.query('INSERT INTO mailboxes (address, provider) VALUES ($1, $2)', [
        'support@example.test',
        'gmail',
      ]),
    ).rejects.toThrow()

    // A different address with an explicit, legal non-default status is fine.
    await expect(
      db.query('INSERT INTO mailboxes (address, provider, status) VALUES ($1, $2, $3)', [
        'ops@example.test',
        'gmail',
        'needs_reconnect',
      ]),
    ).resolves.toBeDefined()

    // An out-of-domain status is rejected.
    await expect(
      db.query('INSERT INTO mailboxes (address, provider, status) VALUES ($1, $2, $3)', [
        'billing@example.test',
        'gmail',
        'bogus',
      ]),
    ).rejects.toThrow()
  })

  it('migration 010 stores OAuth ciphertext bytes keyed one-to-one by mailbox, enforces NOT NULL and the FK, and cascades on mailbox delete', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [mailbox] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['support@example.test', 'gmail'],
    )

    const ciphertext = new Uint8Array([1, 2, 3, 253, 254, 255])
    const accessCiphertext = new Uint8Array([10, 20, 30, 250, 251, 252])
    const [token] = await db.query<{
      mailbox_id: string
      refresh_token_ciphertext: Uint8Array
      access_token_ciphertext: Uint8Array | null
      scopes: string | null
    }>(
      `INSERT INTO mailbox_oauth_tokens (mailbox_id, refresh_token_ciphertext, access_token_ciphertext, scopes)
       VALUES ($1, $2, $3, $4)
       RETURNING mailbox_id, refresh_token_ciphertext, access_token_ciphertext, scopes`,
      [mailbox.id, ciphertext, accessCiphertext, 'https://www.googleapis.com/auth/gmail.readonly'],
    )
    expect(token.mailbox_id).toBe(mailbox.id)
    // Both secrets round-trip as genuine bytes, not a re-encoded string —
    // same proof shape as src/db/postgres.test.ts's bytea round-trip test.
    expect(Buffer.from(token.refresh_token_ciphertext)).toEqual(Buffer.from(ciphertext))
    expect(Buffer.from(token.access_token_ciphertext as Uint8Array)).toEqual(
      Buffer.from(accessCiphertext),
    )
    expect(token.scopes).toBe('https://www.googleapis.com/auth/gmail.readonly')

    // A second row for the SAME mailbox collides — mailbox_id is the PK
    // (one OAuth grant per connected mailbox).
    await expect(
      db.query(
        'INSERT INTO mailbox_oauth_tokens (mailbox_id, refresh_token_ciphertext) VALUES ($1, $2)',
        [mailbox.id, ciphertext],
      ),
    ).rejects.toThrow()

    // A nonexistent mailbox_id violates the FK.
    await expect(
      db.query(
        'INSERT INTO mailbox_oauth_tokens (mailbox_id, refresh_token_ciphertext) VALUES ($1, $2)',
        ['00000000-0000-0000-0000-000000000000', ciphertext],
      ),
    ).rejects.toThrow()

    // A row with no ciphertext at all violates NOT NULL — there is no legal
    // "connected but tokenless" row.
    const [bareMailbox] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['bare@example.test', 'gmail'],
    )
    await expect(
      db.query('INSERT INTO mailbox_oauth_tokens (mailbox_id) VALUES ($1)', [bareMailbox.id]),
    ).rejects.toThrow()

    // Deleting the mailbox cascades to its token row.
    await db.query('DELETE FROM mailboxes WHERE id = $1', [mailbox.id])
    const remaining = await db.query(
      'SELECT mailbox_id FROM mailbox_oauth_tokens WHERE mailbox_id = $1',
      [mailbox.id],
    )
    expect(remaining).toEqual([])
  })

  it('migration 011 stores a nullable Gmail cursor keyed one-to-one by mailbox, and cascades on mailbox delete', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [mailbox] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['support@example.test', 'gmail'],
    )

    // No cursor yet (between connect and the first successful watch()) is legal.
    const [bare] = await db.query<{
      history_id: string | null
      watch_expiration: string | null
    }>(
      'INSERT INTO gmail_watch_state (mailbox_id) VALUES ($1) RETURNING history_id, watch_expiration',
      [mailbox.id],
    )
    expect(bare.history_id).toBeNull()
    expect(bare.watch_expiration).toBeNull()

    // A second row for the SAME mailbox collides — mailbox_id is the PK.
    await expect(
      db.query('INSERT INTO gmail_watch_state (mailbox_id) VALUES ($1)', [mailbox.id]),
    ).rejects.toThrow()

    // Once watch() succeeds, both columns are populated — history_id stays a
    // string (Gmail's own wire type), never coerced to a number.
    await db.query(
      'UPDATE gmail_watch_state SET history_id = $1, watch_expiration = $2 WHERE mailbox_id = $3',
      ['123456789', '2026-07-20T00:00:00.000Z', mailbox.id],
    )
    const [updated] = await db.query<{ history_id: string | null }>(
      'SELECT history_id FROM gmail_watch_state WHERE mailbox_id = $1',
      [mailbox.id],
    )
    expect(updated.history_id).toBe('123456789')

    // Deleting the mailbox cascades to its watch-state row.
    await db.query('DELETE FROM mailboxes WHERE id = $1', [mailbox.id])
    const remaining = await db.query(
      'SELECT mailbox_id FROM gmail_watch_state WHERE mailbox_id = $1',
      [mailbox.id],
    )
    expect(remaining).toEqual([])
  })

  it('migration 012 enforces the (mailbox_id, provider_message_id) claim key and its defaults', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [mailbox] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['support@example.test', 'gmail'],
    )

    const [delivery] = await db.query<{
      id: string
      status: string
      attempts: number
      last_error: string | null
      thread_id: string | null
    }>(
      `INSERT INTO inbound_deliveries (mailbox_id, provider_message_id) VALUES ($1, $2)
       RETURNING id, status, attempts, last_error, thread_id`,
      [mailbox.id, 'gmail-msg-1'],
    )
    expect(delivery.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(delivery.status).toBe('received')
    expect(delivery.attempts).toBe(0)
    expect(delivery.last_error).toBeNull()
    expect(delivery.thread_id).toBeNull()

    // A plain second INSERT of the SAME (mailbox_id, provider_message_id)
    // violates the unique claim key outright.
    await expect(
      db.query('INSERT INTO inbound_deliveries (mailbox_id, provider_message_id) VALUES ($1, $2)', [
        mailbox.id,
        'gmail-msg-1',
      ]),
    ).rejects.toThrow()

    // The EXACT claim pattern the pipeline uses (spec §3 step 1): a conflict
    // is absorbed, not thrown — 0 rows back, so the caller re-reads the
    // winner's row instead of double-processing.
    const claimed = await db.query(
      `INSERT INTO inbound_deliveries (mailbox_id, provider_message_id)
       VALUES ($1, $2)
       ON CONFLICT (mailbox_id, provider_message_id) DO NOTHING
       RETURNING id`,
      [mailbox.id, 'gmail-msg-1'],
    )
    expect(claimed).toEqual([])

    // The SAME provider_message_id at a DIFFERENT mailbox is not a
    // collision — the claim key is the pair, not provider_message_id alone.
    const [otherMailbox] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['ops@example.test', 'gmail'],
    )
    await expect(
      db.query('INSERT INTO inbound_deliveries (mailbox_id, provider_message_id) VALUES ($1, $2)', [
        otherMailbox.id,
        'gmail-msg-1',
      ]),
    ).resolves.toBeDefined()
  })

  it('migration 012 CHECKs status against the closed set, spelled dead-letter with a hyphen', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [mailbox] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['support@example.test', 'gmail'],
    )

    for (const status of ['received', 'stored', 'suppressed', 'failed', 'dead-letter']) {
      await expect(
        db.query(
          'INSERT INTO inbound_deliveries (mailbox_id, provider_message_id, status) VALUES ($1, $2, $3)',
          [mailbox.id, `msg-${status}`, status],
        ),
      ).resolves.toBeDefined()
    }

    // The ticket text's underscore spelling is NOT the spec's — rejected.
    await expect(
      db.query(
        'INSERT INTO inbound_deliveries (mailbox_id, provider_message_id, status) VALUES ($1, $2, $3)',
        [mailbox.id, 'msg-bad-spelling', 'dead_letter'],
      ),
    ).rejects.toThrow()

    await expect(
      db.query(
        'INSERT INTO inbound_deliveries (mailbox_id, provider_message_id, status) VALUES ($1, $2, $3)',
        [mailbox.id, 'msg-bogus', 'bogus'],
      ),
    ).rejects.toThrow()
  })

  it('migration 012 ties thread_id to a real thread via FK, and clears it (SET NULL) rather than deleting the ledger row when the thread is removed', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [mailbox] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['support@example.test', 'gmail'],
    )
    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )
    const [thread] = await db.query<{ id: string }>(
      `INSERT INTO threads (conversation_id, direction, from_address, author_kind)
       VALUES ($1, 'inbound', $2, 'customer') RETURNING id`,
      [conversation.id, 'customer@example.test'],
    )

    // A nonexistent thread_id violates the FK.
    await expect(
      db.query(
        `INSERT INTO inbound_deliveries (mailbox_id, provider_message_id, status, thread_id)
         VALUES ($1, $2, 'stored', $3)`,
        [mailbox.id, 'gmail-msg-1', '00000000-0000-0000-0000-000000000000'],
      ),
    ).rejects.toThrow()

    // The recorded outcome is the thread; its conversation is derivable via
    // threads.conversation_id, so there is no separate conversation_id column
    // that could be paired with a thread from a different conversation.
    const [delivery] = await db.query<{ id: string }>(
      `INSERT INTO inbound_deliveries (mailbox_id, provider_message_id, status, thread_id)
       VALUES ($1, $2, 'stored', $3) RETURNING id`,
      [mailbox.id, 'gmail-msg-2', thread.id],
    )

    // Deleting the conversation cascades to its thread (migration 001), which
    // must NOT delete the ledger row — the ingestion fact survives; only the
    // now-unresolvable thread pointer clears.
    await db.query('DELETE FROM conversations WHERE id = $1', [conversation.id])

    const [afterDelete] = await db.query<{ id: string; thread_id: string | null }>(
      'SELECT id, thread_id FROM inbound_deliveries WHERE id = $1',
      [delivery.id],
    )
    expect(afterDelete.id).toBe(delivery.id)
    expect(afterDelete.thread_id).toBeNull()
  })

  it('migration 018 creates agents with default role/status/timezone, enforces the email UNIQUE (case-insensitive) and the role/status CHECKs', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [agent] = await db.query<{
      id: string
      role: string
      status: string
      timezone: string
    }>(
      `INSERT INTO agents (email, name) VALUES ($1, $2)
       RETURNING id, role, status, timezone`,
      ['agent@example.test', 'Agent One'],
    )
    expect(agent.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(agent.role).toBe('agent')
    expect(agent.status).toBe('invited')
    expect(agent.timezone).toBe('UTC')

    // Case-insensitive email uniqueness.
    await expect(
      db.query('INSERT INTO agents (email, name) VALUES ($1, $2)', [
        'Agent@Example.test',
        'Duplicate',
      ]),
    ).rejects.toThrow()

    // Out-of-domain role/status are rejected.
    await expect(
      db.query('INSERT INTO agents (email, name, role) VALUES ($1, $2, $3)', [
        'other@example.test',
        'Other',
        'superadmin',
      ]),
    ).rejects.toThrow()
    await expect(
      db.query('INSERT INTO agents (email, name, status) VALUES ($1, $2, $3)', [
        'other@example.test',
        'Other',
        'bogus',
      ]),
    ).rejects.toThrow()
  })

  it('migration 018 enforces one password identity per Agent via the partial unique index, but allows multiple providers', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [agent] = await db.query<{ id: string }>(
      'INSERT INTO agents (email, name) VALUES ($1, $2) RETURNING id',
      ['agent@example.test', 'Agent One'],
    )

    await db.query(
      `INSERT INTO agent_auth_identities (agent_id, provider, subject, secret_hash)
       VALUES ($1, 'password', $2, $3)`,
      [agent.id, 'agent@example.test', 'scrypt$hash'],
    )

    // A second 'password' identity for the SAME agent collides with the
    // partial unique index, even though (provider, subject) itself differs.
    await expect(
      db.query(
        `INSERT INTO agent_auth_identities (agent_id, provider, subject, secret_hash)
         VALUES ($1, 'password', $2, $3)`,
        [agent.id, 'agent-alias@example.test', 'scrypt$hash2'],
      ),
    ).rejects.toThrow()

    // A different provider for the SAME agent is fine — one Agent, many login methods.
    await expect(
      db.query(
        `INSERT INTO agent_auth_identities (agent_id, provider, subject) VALUES ($1, 'google', $2)`,
        [agent.id, 'google-sub-123'],
      ),
    ).resolves.toBeDefined()

    // (provider, subject) UNIQUE holds independent of the partial index.
    await expect(
      db.query(
        `INSERT INTO agent_auth_identities (agent_id, provider, subject) VALUES ($1, 'google', $2)`,
        [agent.id, 'google-sub-123'],
      ),
    ).rejects.toThrow()

    // Deleting the agent cascades its identities.
    await db.query('DELETE FROM agents WHERE id = $1', [agent.id])
    const remaining = await db.query('SELECT id FROM agent_auth_identities WHERE agent_id = $1', [
      agent.id,
    ])
    expect(remaining).toEqual([])
  })

  it('migration 018 models agent_mailbox_access as a pure join with a composite PK, cascading on either side', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [agent] = await db.query<{ id: string }>(
      'INSERT INTO agents (email, name) VALUES ($1, $2) RETURNING id',
      ['agent@example.test', 'Agent One'],
    )
    const [mailbox] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['support@example.test', 'gmail'],
    )

    await db.query('INSERT INTO agent_mailbox_access (agent_id, mailbox_id) VALUES ($1, $2)', [
      agent.id,
      mailbox.id,
    ])

    // Duplicate pair collides on the composite PK.
    await expect(
      db.query('INSERT INTO agent_mailbox_access (agent_id, mailbox_id) VALUES ($1, $2)', [
        agent.id,
        mailbox.id,
      ]),
    ).rejects.toThrow()

    await db.query('DELETE FROM agents WHERE id = $1', [agent.id])
    const remaining = await db.query(
      'SELECT agent_id FROM agent_mailbox_access WHERE mailbox_id = $1',
      [mailbox.id],
    )
    expect(remaining).toEqual([])
  })

  it("migration 018 replaces conversations.assignee with assignee_agent_id: existing 'me' rows become NULL, the new column FKs to agents with ON DELETE SET NULL", async () => {
    const database = await createPgliteDb()
    db = database

    // Apply only through migration 17, then write a conversation the way a
    // pre-018 deployment would have — the single-operator 'me' flag.
    await migrate(database, { throughId: 17 })
    const [existing] = await database.query<{ id: string }>(
      `INSERT INTO conversations (customer_email, assignee) VALUES ($1, 'me') RETURNING id`,
      ['customer@example.test'],
    )

    await expect(migrate(database)).resolves.toBeUndefined()

    // The old column is gone; the new one defaults every pre-existing row to
    // NULL (no migrated value — spec §3.3: Agents don't exist until this
    // migration runs, so there is nothing 'me' could map to).
    const [row] = await database.query<{ assignee_agent_id: string | null }>(
      'SELECT assignee_agent_id FROM conversations WHERE id = $1',
      [existing.id],
    )
    expect(row.assignee_agent_id).toBeNull()
    await expect(
      database.query('SELECT assignee FROM conversations WHERE id = $1', [existing.id]),
    ).rejects.toThrow()

    // Assigning to a real Agent works; deleting that Agent un-assigns (SET
    // NULL) rather than deleting the conversation.
    const [agent] = await database.query<{ id: string }>(
      'INSERT INTO agents (email, name) VALUES ($1, $2) RETURNING id',
      ['agent@example.test', 'Agent One'],
    )
    await database.query('UPDATE conversations SET assignee_agent_id = $1 WHERE id = $2', [
      agent.id,
      existing.id,
    ])
    await database.query('DELETE FROM agents WHERE id = $1', [agent.id])
    const [afterDelete] = await database.query<{ assignee_agent_id: string | null }>(
      'SELECT assignee_agent_id FROM conversations WHERE id = $1',
      [existing.id],
    )
    expect(afterDelete.assignee_agent_id).toBeNull()

    // A nonexistent agent id violates the FK.
    await expect(
      database.query('UPDATE conversations SET assignee_agent_id = $1 WHERE id = $2', [
        '00000000-0000-0000-0000-000000000000',
        existing.id,
      ]),
    ).rejects.toThrow()
  })

  it('migration 019 upgrades a NON-fresh 018 database: preexisting delivery rows read forged_token_count 0, and the column holds real counts', async () => {
    db = await createPgliteDb()

    // Apply through 018, then write a delivery row the way a pre-019
    // deployment would have — no forged_token_count column yet.
    await migrate(db, { throughId: 18 })
    const [mailbox] = await db.query<{ id: string }>(
      `INSERT INTO mailboxes (address, provider) VALUES ('help@example.test', 'gmail') RETURNING id`,
    )
    const [preexisting] = await db.query<{ id: string }>(
      `INSERT INTO inbound_deliveries (mailbox_id, provider_message_id, status)
       VALUES ($1, 'msg-pre-019', 'stored') RETURNING id`,
      [mailbox.id],
    )

    await expect(migrate(db)).resolves.toBeUndefined()

    // The preexisting row reads the DEFAULT 0 (migration 019's doc comment:
    // the signal genuinely begins at this migration — no backfill is
    // possible), and the column round-trips a real count.
    const [row] = await db.query<{ forged_token_count: number }>(
      'SELECT forged_token_count FROM inbound_deliveries WHERE id = $1',
      [preexisting.id],
    )
    expect(row.forged_token_count).toBe(0)

    await db.query('UPDATE inbound_deliveries SET forged_token_count = 3 WHERE id = $1', [
      preexisting.id,
    ])
    const [updated] = await db.query<{ forged_token_count: number }>(
      'SELECT forged_token_count FROM inbound_deliveries WHERE id = $1',
      [preexisting.id],
    )
    expect(updated.forged_token_count).toBe(3)
  })

  it('migration 020 creates assistants with a default active status, enforces NOT NULL on name/module/token_hash, the status CHECK, and ON DELETE SET NULL on created_by_agent_id', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [agent] = await db.query<{ id: string }>(
      `INSERT INTO agents (email, name, role, status) VALUES ('admin@example.test', 'Admin', 'admin', 'active') RETURNING id`,
    )

    const [assistant] = await db.query<{ status: string; created_by_agent_id: string | null }>(
      `INSERT INTO assistants (name, module, token_hash, created_by_agent_id)
       VALUES ('Draft Bot', 'draft-reply', 'hash-1', $1) RETURNING status, created_by_agent_id`,
      [agent.id],
    )
    expect(assistant.status).toBe('active')
    expect(assistant.created_by_agent_id).toBe(agent.id)

    // NOT NULL on the required columns.
    await expect(
      db.query(`INSERT INTO assistants (module, token_hash) VALUES ('m', 'h')`),
    ).rejects.toThrow()
    await expect(
      db.query(`INSERT INTO assistants (name, token_hash) VALUES ('n', 'h')`),
    ).rejects.toThrow()
    await expect(
      db.query(`INSERT INTO assistants (name, module) VALUES ('n', 'm')`),
    ).rejects.toThrow()

    // The status CHECK rejects an out-of-domain value.
    await expect(
      db.query(
        `INSERT INTO assistants (name, module, token_hash, status) VALUES ('n', 'm', 'h', 'bogus')`,
      ),
    ).rejects.toThrow()

    // Deleting the creating Agent un-sets the pointer, does not delete the Assistant.
    await db.query('DELETE FROM agents WHERE id = $1', [agent.id])
    const [row] = await db.query<{ created_by_agent_id: string | null }>(
      `SELECT created_by_agent_id FROM assistants WHERE name = 'Draft Bot'`,
    )
    expect(row.created_by_agent_id).toBeNull()
  })

  it('migration 021 upgrades a NON-fresh 020 database: backfills author_kind (inbound → customer, outbound/note → agent)', async () => {
    db = await createPgliteDb()
    await migrate(db, { throughId: 20 })

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )
    const [inbound] = await db.query<{ id: string }>(
      `INSERT INTO threads (conversation_id, direction, from_address) VALUES ($1, 'inbound', $2) RETURNING id`,
      [conversation.id, 'customer@example.test'],
    )
    const [outbound] = await db.query<{ id: string }>(
      `INSERT INTO threads (conversation_id, direction, from_address, delivery_status) VALUES ($1, 'outbound', $2, 'sent') RETURNING id`,
      [conversation.id, 'support@example.test'],
    )
    const [note] = await db.query<{ id: string }>(
      `INSERT INTO threads (conversation_id, direction, from_address) VALUES ($1, 'note', $2) RETURNING id`,
      [conversation.id, 'support@example.test'],
    )

    await expect(migrate(db)).resolves.toBeUndefined()

    const rows = await db.query<{ id: string; author_kind: string }>(
      'SELECT id, author_kind FROM threads ORDER BY created_at',
    )
    const byId = new Map(rows.map((row) => [row.id, row.author_kind]))
    expect(byId.get(inbound.id)).toBe('customer')
    expect(byId.get(outbound.id)).toBe('agent')
    expect(byId.get(note.id)).toBe('agent')

    // The NOT NULL + CHECK are live post-migration.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, author_kind) VALUES ($1, 'inbound', $2, 'bogus')`,
        [conversation.id, 'customer@example.test'],
      ),
    ).rejects.toThrow()
  })

  it('migration 021 enforces the author-identity CHECK: customer carries neither id, assistant carries only author_assistant_id, agent never carries author_assistant_id', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )
    const [agent] = await db.query<{ id: string }>(
      `INSERT INTO agents (email, name, role, status) VALUES ('a@example.test', 'A', 'agent', 'active') RETURNING id`,
    )
    const [assistant] = await db.query<{ id: string }>(
      `INSERT INTO assistants (name, module, token_hash) VALUES ('Bot', 'm', 'h') RETURNING id`,
    )

    // Legal: customer with neither id.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, author_kind) VALUES ($1, 'inbound', $2, 'customer')`,
        [conversation.id, 'customer@example.test'],
      ),
    ).resolves.toBeDefined()

    // Legal: agent with a real author_agent_id, and agent with NULL (pre-HT-54 posture).
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind, author_agent_id) VALUES ($1, 'outbound', $2, 'sent', 'agent', $3)`,
        [conversation.id, 'support@example.test', agent.id],
      ),
    ).resolves.toBeDefined()
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, author_kind) VALUES ($1, 'note', $2, 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).resolves.toBeDefined()

    // Legal: assistant with author_assistant_id.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, author_kind, author_assistant_id) VALUES ($1, 'outbound', $2, 'awaiting_review', 'assistant', $3)`,
        [conversation.id, 'support@example.test', assistant.id],
      ),
    ).resolves.toBeDefined()

    // Illegal: customer carrying an author_agent_id.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, author_kind, author_agent_id) VALUES ($1, 'inbound', $2, 'customer', $3)`,
        [conversation.id, 'customer@example.test', agent.id],
      ),
    ).rejects.toThrow()

    // Illegal: assistant with NO author_assistant_id.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, author_kind) VALUES ($1, 'outbound', $2, 'awaiting_review', 'assistant')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()

    // Illegal: agent carrying an author_assistant_id.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, author_kind, author_assistant_id) VALUES ($1, 'note', $2, 'agent', $3)`,
        [conversation.id, 'support@example.test', assistant.id],
      ),
    ).rejects.toThrow()
  })

  it('migration 021 enforces draft_status as outbound-only, from the closed set, and ties it to delivery_status per the spec §2 predicate', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    // draft_status is illegal on inbound/note, whatever delivery_status says.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, author_kind) VALUES ($1, 'inbound', $2, 'awaiting_review', 'customer')`,
        [conversation.id, 'customer@example.test'],
      ),
    ).rejects.toThrow()
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, author_kind) VALUES ($1, 'note', $2, 'awaiting_review', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()

    // draft_status out-of-domain value rejected.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, author_kind) VALUES ($1, 'outbound', $2, 'bogus', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()

    // The illegal state the whole predicate exists to forbid: an
    // awaiting_review draft with a non-NULL delivery_status — reachable by
    // the delivery worker, exactly what spec §2 says must be impossible.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, delivery_status, author_kind) VALUES ($1, 'outbound', $2, 'awaiting_review', 'pending', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()
    // Same for 'discarded'.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, delivery_status, author_kind) VALUES ($1, 'outbound', $2, 'discarded', 'failed', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()
    // An 'approved' draft with NO delivery_status is also illegal (the third
    // arm requires one of pending/sent/failed once draft_status is NULL or
    // 'approved').
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, delivery_status, author_kind) VALUES ($1, 'outbound', $2, 'approved', NULL, 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()

    // The NULL-trap state itself, pinned where the predicate lives: an
    // ORDINARY outbound row (draft_status NULL — not a draft at all) with a
    // NULL delivery_status must ALSO be rejected. Copied verbatim from spec
    // §2's literal SQL, the predicate's second and third arms both contain
    // an `x IN (...)` test over a column that is NULL here, which evaluates
    // to SQL NULL rather than FALSE — and a CHECK treats NULL as a PASS.
    // This migration's IS NOT NULL guards (see its doc comment's "Deviation
    // from spec §2's literal SQL" section) are what make this reject.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, delivery_status, author_kind) VALUES ($1, 'outbound', $2, NULL, NULL, 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()

    // Legal: awaiting_review/discarded with NULL delivery_status, and
    // approved with a real one.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, author_kind) VALUES ($1, 'outbound', $2, 'awaiting_review', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).resolves.toBeDefined()
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, author_kind) VALUES ($1, 'outbound', $2, 'discarded', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).resolves.toBeDefined()
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, draft_status, delivery_status, author_kind) VALUES ($1, 'outbound', $2, 'approved', 'sent', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).resolves.toBeDefined()
  })

  it('migration 021 enforces the author_kind/direction biconditional: inbound is always customer, and only inbound may be customer', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    // Legal: inbound+customer, outbound+agent, outbound+assistant (with a
    // real assistant row), note+agent.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, author_kind) VALUES ($1, 'inbound', $2, 'customer')`,
        [conversation.id, 'customer@example.test'],
      ),
    ).resolves.toBeDefined()
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind) VALUES ($1, 'outbound', $2, 'sent', 'agent')`,
        [conversation.id, 'support@example.test'],
      ),
    ).resolves.toBeDefined()

    // Illegal: an INBOUND row labeled 'agent' (the exact case the reviewer
    // asked to pin) — inbound mail is always customer-authored.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, author_kind) VALUES ($1, 'inbound', $2, 'agent')`,
        [conversation.id, 'customer@example.test'],
      ),
    ).rejects.toThrow()

    // Illegal, the mirror case: an OUTBOUND row labeled 'customer' — only
    // inbound mail may be customer-authored.
    await expect(
      db.query(
        `INSERT INTO threads (conversation_id, direction, from_address, delivery_status, author_kind) VALUES ($1, 'outbound', $2, 'sent', 'customer')`,
        [conversation.id, 'support@example.test'],
      ),
    ).rejects.toThrow()
  })

  it('migration 022 creates webhook_endpoints with a default active status and 0 consecutive_failures, and enforces the https-only and status CHECKs', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [endpoint] = await db.query<{ status: string; consecutive_failures: number }>(
      `INSERT INTO webhook_endpoints (url, secret_ciphertext, events, module)
       VALUES ('https://example.test/hook', $1, '["conversation.message_received"]'::jsonb, 'draft-reply')
       RETURNING status, consecutive_failures`,
      [new Uint8Array([1, 2, 3])],
    )
    expect(endpoint.status).toBe('active')
    expect(endpoint.consecutive_failures).toBe(0)

    // https-only.
    await expect(
      db.query(
        `INSERT INTO webhook_endpoints (url, secret_ciphertext) VALUES ('http://example.test/hook', $1)`,
        [new Uint8Array([1])],
      ),
    ).rejects.toThrow()

    // status CHECK.
    await expect(
      db.query(
        `INSERT INTO webhook_endpoints (url, secret_ciphertext, status) VALUES ('https://example.test/hook2', $1, 'bogus')`,
        [new Uint8Array([1])],
      ),
    ).rejects.toThrow()

    // module is legitimately nullable.
    await expect(
      db.query(
        `INSERT INTO webhook_endpoints (url, secret_ciphertext) VALUES ('https://example.test/hook3', $1)`,
        [new Uint8Array([1])],
      ),
    ).resolves.toBeDefined()
  })

  it('migration 031 de-duplicates existing webhook_endpoints rows sharing a url — keeping the newest, disabling and renaming the rest — before creating the unique index, and the index then refuses a fresh duplicate', async () => {
    db = await createPgliteDb()
    // Stop short of 031 so duplicate urls can be inserted without the
    // unique index (added by 031 itself) refusing them.
    await migrate(db, { throughId: 30 })

    const sharedUrl = 'https://example.test/shared-hook'
    // Three rows racing for the same url, at three distinct created_at
    // times set explicitly — never relying on insertion order or on two
    // `now()` calls landing in different milliseconds (PGlite's clock is
    // millisecond-only and can tie).
    const [oldest] = await db.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (url, secret_ciphertext, created_at)
       VALUES ($1, $2, '2026-01-01T00:00:00Z') RETURNING id`,
      [sharedUrl, new Uint8Array([1])],
    )
    const [middle] = await db.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (url, secret_ciphertext, created_at)
       VALUES ($1, $2, '2026-01-02T00:00:00Z') RETURNING id`,
      [sharedUrl, new Uint8Array([2])],
    )
    const [newest] = await db.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (url, secret_ciphertext, created_at)
       VALUES ($1, $2, '2026-01-03T00:00:00Z') RETURNING id`,
      [sharedUrl, new Uint8Array([3])],
    )
    // A control row at a DIFFERENT url — must survive untouched.
    const [control] = await db.query<{ id: string }>(
      `INSERT INTO webhook_endpoints (url, secret_ciphertext) VALUES ($1, $2) RETURNING id`,
      ['https://example.test/other-hook', new Uint8Array([4])],
    )

    // Applying 031 must not throw — the pre-existing duplicates are
    // resolved before the unique index is created.
    await migrate(db)

    const rows = await db.query<{ id: string; url: string; status: string }>(
      'SELECT id, url, status FROM webhook_endpoints ORDER BY created_at NULLS LAST',
    )
    const byId = new Map(rows.map((r) => [r.id, r]))

    // The newest row keeps the original url and stays active.
    expect(byId.get(newest.id)).toMatchObject({ url: sharedUrl, status: 'active' })

    // The older two are disabled and their url is rewritten with a
    // `#duplicate-<id>` suffix — renamed, not deleted.
    expect(byId.get(oldest.id)?.status).toBe('disabled')
    expect(byId.get(oldest.id)?.url).toBe(`${sharedUrl}#duplicate-${oldest.id}`)
    expect(byId.get(middle.id)?.status).toBe('disabled')
    expect(byId.get(middle.id)?.url).toBe(`${sharedUrl}#duplicate-${middle.id}`)

    // The control row (a different url entirely) is untouched.
    expect(byId.get(control.id)).toMatchObject({
      url: 'https://example.test/other-hook',
      status: 'active',
    })

    // The index now backs a real constraint: a FRESH insert at the
    // already-used url is refused.
    await expect(
      db.query(`INSERT INTO webhook_endpoints (url, secret_ciphertext) VALUES ($1, $2)`, [
        sharedUrl,
        new Uint8Array([5]),
      ]),
    ).rejects.toThrow()
  })

  it('migration 023 creates event_outbox keyed by event_id, ties conversation_id to a real conversation via FK cascade, and defaults dispatched_at to NULL', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [conversation] = await db.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    const [event] = await db.query<{ event_id: string; dispatched_at: string | null }>(
      `INSERT INTO event_outbox (type, conversation_id, data)
       VALUES ('conversation.created', $1, '{}'::jsonb)
       RETURNING event_id, dispatched_at`,
      [conversation.id],
    )
    expect(event.event_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(event.dispatched_at).toBeNull()

    // conversation_id is a real FK, NOT NULL.
    await expect(
      db.query(
        `INSERT INTO event_outbox (type, conversation_id, data) VALUES ('x', $1, '{}'::jsonb)`,
        ['00000000-0000-4000-8000-000000000000'],
      ),
    ).rejects.toThrow()

    // ON DELETE CASCADE: deleting the conversation removes the event row too.
    await db.query('DELETE FROM conversations WHERE id = $1', [conversation.id])
    const remaining = await db.query('SELECT event_id FROM event_outbox WHERE event_id = $1', [
      event.event_id,
    ])
    expect(remaining).toHaveLength(0)
  })

  it('migration 024 creates saved_replies with a real mailbox_id FK, defaults actions to {} and sort_order to 0, and cascades on mailbox delete', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const [mailbox] = await db.query<{ id: string }>(
      `INSERT INTO mailboxes (address, provider) VALUES ('support@example.test', 'gmail') RETURNING id`,
    )

    const [row] = await db.query<{ actions: unknown; sort_order: number }>(
      `INSERT INTO saved_replies (mailbox_id, name, body_text) VALUES ($1, 'Thanks', 'Thanks!') RETURNING actions, sort_order`,
      [mailbox.id],
    )
    expect(row.actions).toEqual({})
    expect(row.sort_order).toBe(0)

    // mailbox_id is a real FK.
    await expect(
      db.query(`INSERT INTO saved_replies (mailbox_id, name, body_text) VALUES ($1, 'x', 'y')`, [
        '00000000-0000-4000-8000-000000000000',
      ]),
    ).rejects.toThrow()

    // ON DELETE CASCADE: deleting the mailbox removes its saved replies too.
    await db.query('DELETE FROM mailboxes WHERE id = $1', [mailbox.id])
    const remaining = await db.query('SELECT id FROM saved_replies WHERE mailbox_id = $1', [
      mailbox.id,
    ])
    expect(remaining).toHaveLength(0)
  })

  it('migration 025 rejects snoozed_until on any non-pending conversation — the CHECK requires snoozed_until IS NULL OR status = pending', async () => {
    db = await createPgliteDb()
    await migrate(db)

    // pending + snoozed_until: legal.
    await expect(
      db.query(
        `INSERT INTO conversations (customer_email, status, snoozed_until)
         VALUES ('customer@example.test', 'pending', now() + interval '1 day')`,
      ),
    ).resolves.toBeDefined()

    // Every OTHER status with a non-NULL snoozed_until: rejected by the CHECK.
    for (const status of ['active', 'closed', 'spam', 'deleted']) {
      await expect(
        db.query(
          `INSERT INTO conversations (customer_email, status, snoozed_until)
           VALUES ('customer@example.test', $1, now() + interval '1 day')`,
          [status],
        ),
      ).rejects.toThrow()
    }

    // NULL snoozed_until is legal on every status, including non-pending ones.
    await expect(
      db.query(
        `INSERT INTO conversations (customer_email, status, snoozed_until)
         VALUES ('customer@example.test', 'closed', NULL)`,
      ),
    ).resolves.toBeDefined()

    // An existing pending+snoozed row that gets UPDATEd off pending WITHOUT
    // also clearing snoozed_until is rejected too — the CHECK applies to
    // UPDATE, not just INSERT (the exact mistake `deleteConversation`'s own
    // doc comment names as the reason it clears snoozed_until on delete).
    const [row] = await db.query<{ id: string }>(
      `INSERT INTO conversations (customer_email, status, snoozed_until)
       VALUES ('customer2@example.test', 'pending', now() + interval '1 day') RETURNING id`,
    )
    await expect(
      db.query(`UPDATE conversations SET status = 'active' WHERE id = $1`, [row.id]),
    ).rejects.toThrow()
  })

  it('migration 027 enables RLS on every table in public — no table is left open to the PostgREST anon role', async () => {
    db = await createPgliteDb()
    await migrate(db)

    const open = await db.query<{ relname: string }>(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
        ORDER BY c.relname`,
    )

    // Named rather than counted: a future migration that adds a table and
    // forgets `ENABLE ROW LEVEL SECURITY` shows up here by name.
    expect(open.map((row) => row.relname)).toEqual([])

    // And the set is non-empty, so the assertion above cannot pass vacuously
    // by matching zero tables.
    const [{ n }] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity`,
    )
    expect(n).toBeGreaterThan(0)
  })

  it("migration 027's role-guarded revokes are a no-op where anon/authenticated do not exist — migrate() succeeds on PGlite", async () => {
    db = await createPgliteDb()

    // PGlite has no Supabase roles, so an UNGUARDED `REVOKE ... FROM anon`
    // would abort the whole migration transaction. Proving the premise
    // first keeps this test honest if PGlite ever ships those roles.
    const roles = await db.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')`,
    )
    expect(roles).toEqual([])

    await expect(migrate(db)).resolves.toBeUndefined()

    const [applied] = await db.query<{ name: string }>('SELECT name FROM _migrations WHERE id = 27')
    expect(applied.name).toBe('lock_down_data_api')
  })

  it("migration 027 actually revokes the grants when anon/authenticated DO exist — the guard's other branch", async () => {
    db = await createPgliteDb()

    // The role-present branch is the one that runs in production and the one
    // no other test reaches: PGlite has no Supabase roles, so without this
    // setup every assertion about REVOKE would pass vacuously. Creating the
    // roles first is what makes the DO block's body execute at all.
    await db.query('CREATE ROLE anon NOLOGIN')
    await db.query('CREATE ROLE authenticated NOLOGIN')

    await migrate(db)

    // Stock-Supabase shape: grant the roles everything on every table, the
    // exact state migration 027 exists to undo. Applied AFTER migrate() so
    // it models a re-grant, then re-run the migration over it.
    await db.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated')
    // A default-ACL entry too, so the ALTER DEFAULT PRIVILEGES half has
    // something to undo — `GRANT ALL ON ALL TABLES` does not create one, and
    // without this the pg_default_acl assertion below counts 0 out of an
    // empty table and would pass with every ALTER DEFAULT PRIVILEGES
    // statement deleted from the migration.
    await db.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon')
    const [{ n: granted }] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')`,
    )
    expect(granted).toBeGreaterThan(0)
    const [{ n: seededDefaults }] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_default_acl`,
    )
    expect(seededDefaults).toBeGreaterThan(0)

    // Re-running 027's body must strip them back off.
    await db.query('DELETE FROM _migrations WHERE id = 27')
    await migrate(db)

    const [{ n: remaining }] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')`,
    )
    expect(remaining).toBe(0)

    // And the roles genuinely cannot reach the sensitive tables.
    const [privs] = await db.query<{ sel: boolean; ins: boolean }>(
      `SELECT has_table_privilege('anon', 'public.mailbox_oauth_tokens', 'SELECT') AS sel,
              has_table_privilege('anon', 'public.agents', 'INSERT') AS ins`,
    )
    expect(privs).toEqual({ sel: false, ins: false })

    // The ALTER DEFAULT PRIVILEGES half leaves no table grant to count, so
    // assert it directly against the entry seeded above.
    const [{ n: defaults }] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM pg_default_acl d
         JOIN pg_namespace n ON n.oid = d.defaclnamespace
        WHERE n.nspname = 'public'
          AND array_to_string(d.defaclacl, ',') ~ '(^|,)(anon|authenticated)='`,
    )
    expect(defaults).toBe(0)
  })

  it("migration 027 revokes where the tables actually are, not merely at search_path's first entry", async () => {
    db = await createPgliteDb()
    await db.query('CREATE ROLE anon NOLOGIN')
    await db.query('CREATE ROLE authenticated NOLOGIN')
    await migrate(db)
    await db.query('GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated')
    const [{ n: granted }] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')`,
    )
    expect(granted).toBeGreaterThan(0)

    // What this pins down: the revokes must target the schema HOLDING the
    // tables, which is what the unqualified `ALTER TABLE`s above resolve to
    // (search_path scanned for a schema containing the name) — not
    // `current_schema()`, merely search_path's first existing entry.
    //
    // Scope honestly: this is defence, not a reproduction of a live bug.
    // Reaching the divergent state through `migrate()` is not possible today,
    // because `migrate()`'s own `CREATE TABLE IF NOT EXISTS _migrations` uses
    // creation semantics (current_schema()), so a shadowed search_path makes
    // it land in the decoy, read zero applied rows, and re-bootstrap every
    // table there — after which both rules agree on the decoy. The divergence
    // needs `_migrations` in one schema and the app tables in another, which
    // no code path here produces. So the body is replayed directly: this
    // guards the migration's own resolution rule against a future caller that
    // does create that state — the shape this resolution rule exists to
    // handle.
    await db.query('CREATE SCHEMA decoy')
    await db.query('SET search_path TO decoy, public')
    const [{ first }] = await db.query<{ first: string }>('SELECT current_schema() AS first')
    expect(first).toBe('decoy')

    // Assert the anchor before slicing: `indexOf` returning -1 would make
    // `slice(-1)` yield the last character of the migration, quietly turning
    // this into a test of a stray newline.
    const doBlockStart = MIGRATION_027_SQL.indexOf('DO $migration027$')
    expect(doBlockStart).toBeGreaterThan(-1)
    await db.query(MIGRATION_027_SQL.slice(doBlockStart))

    const [{ n: remaining }] = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated')`,
    )
    expect(remaining).toBe(0)
  })

  it('migration 027 closes privileges held via the PUBLIC pseudo-role, not just those granted to anon by name', async () => {
    db = await createPgliteDb()
    await db.query('CREATE ROLE anon NOLOGIN')
    await db.query('CREATE ROLE authenticated NOLOGIN')
    await migrate(db)

    // A PUBLIC grant is held by every role, so `REVOKE ... FROM anon` has no
    // ACL entry to strip and anon keeps the privilege regardless. Counting
    // only direct grants therefore reports a lockdown that did not happen.
    await db.query('GRANT SELECT ON public.conversations TO PUBLIC')
    const [before] = await db.query<{ reachable: boolean; direct: number }>(
      `SELECT has_table_privilege('anon', 'public.conversations', 'SELECT') AS reachable,
              (SELECT count(*)::int FROM information_schema.role_table_grants
                WHERE table_schema = 'public' AND grantee = 'anon') AS direct`,
    )
    // The precondition that makes this test meaningful: reachable by anon,
    // yet invisible to a direct-grants-only check.
    expect(before).toEqual({ reachable: true, direct: 0 })

    const doBlockStart = MIGRATION_027_SQL.indexOf('DO $migration027$')
    expect(doBlockStart).toBeGreaterThan(-1)
    await db.query(MIGRATION_027_SQL.slice(doBlockStart))

    const [after] = await db.query<{ reachable: boolean }>(
      `SELECT has_table_privilege('anon', 'public.conversations', 'SELECT') AS reachable`,
    )
    expect(after.reachable).toBe(false)
  })

  it('migration 029 adds conversations.mailbox_id: no backfill for pre-existing rows, real FK to mailboxes, ON DELETE RESTRICT', async () => {
    const database = await createPgliteDb()
    db = database

    // Apply only through migration 28, then write a conversation the way a
    // pre-029 deployment would have — no mailbox_id column yet.
    await migrate(database, { throughId: 28 })
    const [existing] = await database.query<{ id: string }>(
      'INSERT INTO conversations (customer_email) VALUES ($1) RETURNING id',
      ['customer@example.test'],
    )

    await expect(migrate(database)).resolves.toBeUndefined()

    // No backfill: the pre-existing row reads NULL, exactly the value
    // Stage 2b-ii's send path treats as "use the deployment default sender."
    const [row] = await database.query<{ mailbox_id: string | null }>(
      'SELECT mailbox_id FROM conversations WHERE id = $1',
      [existing.id],
    )
    expect(row.mailbox_id).toBeNull()

    // Setting a real mailbox works.
    const [mailbox] = await database.query<{ id: string }>(
      `INSERT INTO mailboxes (address, provider) VALUES ('support@example.test', 'gmail') RETURNING id`,
    )
    await database.query('UPDATE conversations SET mailbox_id = $1 WHERE id = $2', [
      mailbox.id,
      existing.id,
    ])

    // Deleting that mailbox is REFUSED, not silently un-set. `SET NULL` would
    // overload NULL's existing "predates the column, use the deployment
    // default" meaning with "had an inbox, it was deleted" — indistinguishable
    // afterwards, so every in-flight reply on this conversation would go out
    // from a different From: address with no error. See the migration's doc.
    await expect(
      database.query('DELETE FROM mailboxes WHERE id = $1', [mailbox.id]),
    ).rejects.toThrow()

    // ...and the conversation still points at its own inbox.
    const [afterDelete] = await database.query<{ mailbox_id: string | null }>(
      'SELECT mailbox_id FROM conversations WHERE id = $1',
      [existing.id],
    )
    expect(afterDelete.mailbox_id).toBe(mailbox.id)

    // A nonexistent mailbox id violates the FK.
    await expect(
      database.query('UPDATE conversations SET mailbox_id = $1 WHERE id = $2', [
        '00000000-0000-0000-0000-000000000000',
        existing.id,
      ]),
    ).rejects.toThrow()
  })

  it('migration 035 parks replies that were already unsent, and leaves new ones eligible', async () => {
    db = await createPgliteDb()
    await migrate(db, { throughId: 34 })
    const [conversation] = await db.query<{ id: string }>(
      `INSERT INTO conversations (subject, customer_email)
       VALUES ('Old', 'customer@example.test') RETURNING id`,
    )
    const insert = (status: string) =>
      (db as Db).query(
        `INSERT INTO threads (conversation_id, direction, from_address, body_text, author_kind, delivery_status)
         VALUES ($1, 'outbound', 'support@example.test', 'x', 'agent', $2)`,
        [conversation.id, status],
      )
    await insert('failed')
    await insert('sent')
    await migrate(db, { throughId: 35 })
    await insert('failed')

    const rows = await db.query<{ delivery_status: string; parked: boolean | null }>(
      `SELECT delivery_status, next_delivery_attempt_at = 'infinity' AS parked
       FROM threads ORDER BY created_at`,
    )
    expect(rows).toEqual([
      { delivery_status: 'failed', parked: true },
      { delivery_status: 'sent', parked: null },
      { delivery_status: 'failed', parked: null },
    ])
  })
})

describe('splitStatements', () => {
  // The scanner replaced a naive `sql.split(';')`. Every case below is a
  // string where the two disagree, or where a plausible scanner bug would
  // show up — the old implementation is not a safety net here.

  it('splits on semicolons outside any quoting context, trimming and dropping empties', () => {
    expect(splitStatements('SELECT 1; SELECT 2;')).toEqual(['SELECT 1', 'SELECT 2'])
    expect(splitStatements('  ;;  SELECT 1 ;; ')).toEqual(['SELECT 1'])
    expect(splitStatements('')).toEqual([])
    // A trailing statement with no terminating semicolon still comes back.
    expect(splitStatements('SELECT 1')).toEqual(['SELECT 1'])
  })

  it('does not split on a semicolon inside a dollar-quoted body', () => {
    expect(splitStatements('DO $$ BEGIN a; b; END $$; SELECT 1;')).toEqual([
      'DO $$ BEGIN a; b; END $$',
      'SELECT 1',
    ])
  })

  it('closes a dollar-quoted body only on its exact tag, so a nested $$ does not end it', () => {
    expect(splitStatements('DO $outer$ x $$ y; z $$ w $outer$; SELECT 1;')).toEqual([
      'DO $outer$ x $$ y; z $$ w $outer$',
      'SELECT 1',
    ])
  })

  it('treats $1 placeholders as ordinary text, not as a dollar-quote tag', () => {
    // A tag may not start with a digit. If it did, everything after `$1`
    // would be swallowed as a quoted body and the split would be lost.
    expect(splitStatements('SELECT $1; SELECT $2;')).toEqual(['SELECT $1', 'SELECT $2'])
  })

  it('does not split on a semicolon inside a string literal or a quoted identifier', () => {
    expect(splitStatements("SELECT 'a;b'; SELECT 2;")).toEqual(["SELECT 'a;b'", 'SELECT 2'])
    expect(splitStatements('SELECT "we;ird"; SELECT 2;')).toEqual(['SELECT "we;ird"', 'SELECT 2'])
  })

  it("treats a doubled '' as an escaped quote rather than a close", () => {
    expect(splitStatements("SELECT 'it''s; fine'; SELECT 2;")).toEqual([
      "SELECT 'it''s; fine'",
      'SELECT 2',
    ])
  })

  it('honours backslash escapes inside an E-string, so an escaped quote does not close it', () => {
    // The regression this guards: the plain-quote branch would stop at the
    // backslash-escaped quote and split mid-literal into invalid fragments.
    expect(splitStatements("SELECT E'a\\';b'; SELECT 2;")).toEqual(["SELECT E'a\\';b'", 'SELECT 2'])
  })

  it('does not mistake an identifier ending in e for the start of an E-string', () => {
    // `table'...'` is not an escape string; firing there would swallow the
    // following semicolon and merge two statements into one.
    expect(splitStatements("SELECT nappe'x;y'; SELECT 2;")).toEqual([
      "SELECT nappe'x;y'",
      'SELECT 2',
    ])
  })

  it('ignores a semicolon inside a line comment, and a -- inside a string literal', () => {
    expect(splitStatements('SELECT 1 -- a; b\n; SELECT 2;')).toEqual([
      'SELECT 1 -- a; b',
      'SELECT 2',
    ])
    expect(splitStatements("SELECT 'a -- b'; SELECT 2;")).toEqual(["SELECT 'a -- b'", 'SELECT 2'])
  })

  it('counts nested block comments, so an inner close does not end the outer one', () => {
    expect(splitStatements('SELECT 1 /* a /* b; */ c; */ ; SELECT 2;')).toEqual([
      'SELECT 1 /* a /* b; */ c; */',
      'SELECT 2',
    ])
  })

  it('consumes to end of input on an unterminated quote or comment rather than looping', () => {
    expect(splitStatements("SELECT 'unterminated; still going")).toEqual([
      "SELECT 'unterminated; still going",
    ])
    expect(splitStatements('SELECT 1 /* unterminated; still going')).toEqual([
      'SELECT 1 /* unterminated; still going',
    ])
    expect(splitStatements('DO $x$ unterminated; still going')).toEqual([
      'DO $x$ unterminated; still going',
    ])
  })
})
