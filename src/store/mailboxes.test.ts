import { afterEach, describe, expect, it } from 'vitest'
import { createPgliteDb, type Db, type Queryable } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { createAgentStore } from './agents.js'
import { createMailboxStore, MailboxProviderConflictError } from './mailboxes.js'

const RANDOM_UUID = '00000000-0000-4000-8000-000000000000'

async function insertMailbox(
  db: Db,
  overrides: { address?: string; provider?: string; status?: string } = {},
): Promise<string> {
  const rows = await db.query<{ id: string }>(
    'INSERT INTO mailboxes (address, provider, status) VALUES ($1, $2, $3) RETURNING id',
    [
      overrides.address ?? 'mailbox@example.test',
      overrides.provider ?? 'gmail',
      overrides.status ?? 'active',
    ],
  )
  return rows[0].id
}

describe('createMailboxStore', () => {
  let db: Db | undefined

  afterEach(async () => {
    await db?.close()
    db = undefined
  })

  async function freshStore() {
    db = await createPgliteDb()
    await migrate(db)
    return { db, store: createMailboxStore(db) }
  }

  it('getMailboxByAddress finds an existing mailbox by its exact address', async () => {
    const { db, store } = await freshStore()
    const [row] = await db.query<{ id: string }>(
      'INSERT INTO mailboxes (address, provider) VALUES ($1, $2) RETURNING id',
      ['support@example.test', 'gmail'],
    )

    const mailbox = await store.getMailboxByAddress('support@example.test')
    expect(mailbox).toEqual({
      id: row.id,
      address: 'support@example.test',
      provider: 'gmail',
      status: 'active', // migration 009's default
    })
  })

  it('returns null for an unknown address', async () => {
    const { store } = await freshStore()
    const mailbox = await store.getMailboxByAddress('nobody@example.test')
    expect(mailbox).toBeNull()
  })

  it('returns a non-active mailbox WITH its real status — does not filter by status itself', async () => {
    const { db, store } = await freshStore()
    await db.query('INSERT INTO mailboxes (address, provider) VALUES ($1, $2)', [
      'paused@example.test',
      'gmail',
    ])
    await db.query("UPDATE mailboxes SET status = 'paused' WHERE address = $1", [
      'paused@example.test',
    ])

    const mailbox = await store.getMailboxByAddress('paused@example.test')
    expect(mailbox?.status).toBe('paused')
  })

  it('is exact-match, not case-insensitive or substring — a near-miss address is unknown', async () => {
    const { db, store } = await freshStore()
    await db.query('INSERT INTO mailboxes (address, provider) VALUES ($1, $2)', [
      'support@example.test',
      'gmail',
    ])

    expect(await store.getMailboxByAddress('SUPPORT@example.test')).toBeNull()
    expect(await store.getMailboxByAddress('support@example.test.evil')).toBeNull()
  })

  it('markNeedsReconnect flips an active mailbox to needs_reconnect', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'active' })

    await store.markNeedsReconnect(mailboxId)

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('needs_reconnect')
  })

  it('bumps updated_at', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db)
    const before = await db.query<{ updated_at: Date }>(
      'SELECT updated_at FROM mailboxes WHERE id = $1',
      [mailboxId],
    )
    // Force a distinguishable prior timestamp so a same-instant now() still
    // reads as strictly later — a bare now()-vs-now() race is not what this
    // test is proving.
    await db.query('UPDATE mailboxes SET updated_at = $1 WHERE id = $2', [
      new Date(before[0].updated_at.getTime() - 60_000),
      mailboxId,
    ])

    await store.markNeedsReconnect(mailboxId)

    const after = await db.query<{ updated_at: Date }>(
      'SELECT updated_at FROM mailboxes WHERE id = $1',
      [mailboxId],
    )
    expect(after[0].updated_at.getTime()).toBeGreaterThan(before[0].updated_at.getTime() - 60_000)
  })

  it('is idempotent — marking an already needs_reconnect mailbox succeeds', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'needs_reconnect' })

    await expect(store.markNeedsReconnect(mailboxId)).resolves.toBeUndefined()

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('needs_reconnect')
  })

  it('throws for a mailbox id that does not exist', async () => {
    const { store } = await freshStore()
    await expect(store.markNeedsReconnect(RANDOM_UUID)).rejects.toThrow(/no mailbox/)
  })

  it('does NOT downgrade a disconnected mailbox — guard holds, silent no-op, no throw', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'disconnected' })

    // The guarded row exists, so this must NOT throw the "no mailbox" error
    // — only a genuinely missing row does that (see the previous test).
    await expect(store.markNeedsReconnect(mailboxId)).resolves.toBeUndefined()

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('disconnected')
  })

  it('getMailboxById finds an existing mailbox by id', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { address: 'support@example.test' })

    const mailbox = await store.getMailboxById(mailboxId)
    expect(mailbox).toEqual({
      id: mailboxId,
      address: 'support@example.test',
      provider: 'gmail',
      status: 'active',
    })
  })

  it('getMailboxById returns null for an unknown id', async () => {
    const { store } = await freshStore()
    expect(await store.getMailboxById(RANDOM_UUID)).toBeNull()
  })

  it('getMailboxById returns a non-active mailbox WITH its real status', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'needs_reconnect' })

    const mailbox = await store.getMailboxById(mailboxId)
    expect(mailbox?.status).toBe('needs_reconnect')
  })

  it('markPaused flips an active mailbox to paused', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'active' })

    await store.markPaused(mailboxId)

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('paused')
  })

  it('markPaused bumps updated_at', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db)
    const before = await db.query<{ updated_at: Date }>(
      'SELECT updated_at FROM mailboxes WHERE id = $1',
      [mailboxId],
    )
    // Force a distinguishable prior timestamp so a same-instant now() still
    // reads as strictly later — a bare now()-vs-now() race is not what this
    // test is proving.
    await db.query('UPDATE mailboxes SET updated_at = $1 WHERE id = $2', [
      new Date(before[0].updated_at.getTime() - 60_000),
      mailboxId,
    ])

    await store.markPaused(mailboxId)

    const after = await db.query<{ updated_at: Date }>(
      'SELECT updated_at FROM mailboxes WHERE id = $1',
      [mailboxId],
    )
    expect(after[0].updated_at.getTime()).toBeGreaterThan(before[0].updated_at.getTime() - 60_000)
  })

  it('markPaused is idempotent — marking an already paused mailbox succeeds', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'paused' })

    await expect(store.markPaused(mailboxId)).resolves.toBeUndefined()

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('paused')
  })

  it('markPaused throws for a mailbox id that does not exist', async () => {
    const { store } = await freshStore()
    await expect(store.markPaused(RANDOM_UUID)).rejects.toThrow(/no mailbox/)
  })

  it('markPaused does NOT downgrade a disconnected mailbox — guard holds, silent no-op, no throw', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'disconnected' })

    await expect(store.markPaused(mailboxId)).resolves.toBeUndefined()

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('disconnected')
  })

  // --- markDisconnected (HT-47, gmail-connect.md's disconnect section) -------

  it('markDisconnected flips an active mailbox to disconnected', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'active' })

    await store.markDisconnected(mailboxId)

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('disconnected')
  })

  it('markDisconnected is idempotent — marking an already disconnected mailbox succeeds', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'disconnected' })

    await expect(store.markDisconnected(mailboxId)).resolves.toBeUndefined()

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('disconnected')
  })

  it('markDisconnected throws for a mailbox id that does not exist', async () => {
    const { store } = await freshStore()
    await expect(store.markDisconnected(RANDOM_UUID)).rejects.toThrow(/no mailbox/)
  })

  it('markDisconnected runs against a caller-supplied tx when given', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'needs_reconnect' })

    await db.transaction(async (tx) => {
      await store.markDisconnected(mailboxId, tx)
    })

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('disconnected')
  })

  it('markDisconnected PARTICIPATES in the caller-supplied tx — a rollback takes the status write with it', async () => {
    const { db, store } = await freshStore()
    const mailboxId = await insertMailbox(db, { status: 'needs_reconnect' })

    // The commit test above would pass even if markDisconnected ignored `tx`
    // and wrote through its bound `db` — only a rollback can prove the write
    // actually rode the transaction, which is what the disconnect flow's
    // atomic-cleanup contract (`../mail/gmail-disconnect.ts`'s step-3
    // transaction) depends on.
    await expect(
      db.transaction(async (tx) => {
        await store.markDisconnected(mailboxId, tx)
        throw new Error('force rollback')
      }),
    ).rejects.toThrow('force rollback')

    const rows = await db.query<{ status: string }>('SELECT status FROM mailboxes WHERE id = $1', [
      mailboxId,
    ])
    expect(rows[0].status).toBe('needs_reconnect')
  })

  // --- upsertConnectedMailbox (HT-40, gmail-connect.md §4-§5) -----------------

  describe('upsertConnectedMailbox', () => {
    it('grants the first mailbox to Agents who were added before it, and later ones to nobody', async () => {
      const { db, store } = await freshStore()
      const [agent] = await db.query<{ id: string }>(
        `INSERT INTO agents (email, name, role, status)
         VALUES ('early@example.test', 'Early', 'agent', 'active') RETURNING id`,
      )

      const first = await store.upsertConnectedMailbox({ address: 'a@x.test', provider: 'gmail' })
      await store.upsertConnectedMailbox({ address: 'b@x.test', provider: 'gmail' })
      const grants = () => db.query('SELECT agent_id, mailbox_id FROM agent_mailbox_access')
      expect(await grants()).toEqual([{ agent_id: agent.id, mailbox_id: first.id }])

      // Reconnecting must not hand back a grant an admin took away.
      await db.query('DELETE FROM agent_mailbox_access')
      await store.upsertConnectedMailbox({ address: 'a@x.test', provider: 'gmail' })
      expect(await grants()).toEqual([])
    })

    // PGlite has one connection, so the overlap itself can't be run here. What
    // makes the lock work is its order, and that is checked instead.
    it.each(['connect', 'createAgent', 'createFirstAdmin'] as const)(
      'takes the shared grant lock before its first insert (%s)',
      async (action) => {
        const { db } = await freshStore()
        const statements: string[] = []
        const recording = (q: Queryable): Queryable => ({
          query: (sql, params) => {
            statements.push(`${sql} ${JSON.stringify(params)}`)
            return q.query(sql, params)
          },
        })
        const recorded: Db = {
          ...recording(db),
          transaction: (fn) => db.transaction((tx) => fn(recording(tx))),
          close: () => db.close(),
        }
        const person = { email: 'new@example.test', name: 'New' }
        if (action === 'connect') {
          await createMailboxStore(recorded).upsertConnectedMailbox({
            address: 'a@x.test',
            provider: 'gmail',
          })
        } else if (action === 'createAgent') {
          await createAgentStore(recorded).createAgent({
            ...person,
            role: 'agent',
            status: 'active',
          })
        } else {
          await createAgentStore(recorded).createFirstAdmin({ ...person, passwordHash: 'hash' })
        }

        const lock = statements.findIndex((s) => s.includes('[5902118447]'))
        const insert = statements.findIndex((s) => s.includes('INSERT INTO'))
        expect(lock).toBeGreaterThanOrEqual(0)
        expect(lock).toBeLessThan(insert)
      },
    )

    it('inserts a brand-new mailbox as active and returns the row', async () => {
      const { db, store } = await freshStore()

      const mailbox = await store.upsertConnectedMailbox({
        address: 'new@example.test',
        provider: 'gmail',
      })

      expect(mailbox.address).toBe('new@example.test')
      expect(mailbox.provider).toBe('gmail')
      expect(mailbox.status).toBe('active')
      expect(typeof mailbox.id).toBe('string')

      const rows = await db.query<{ address: string; provider: string; status: string }>(
        'SELECT address, provider, status FROM mailboxes WHERE id = $1',
        [mailbox.id],
      )
      expect(rows).toHaveLength(1)
      expect(rows[0]).toEqual({ address: 'new@example.test', provider: 'gmail', status: 'active' })
    })

    it('reactivates an existing needs_reconnect mailbox to active — same row, not a duplicate', async () => {
      const { db, store } = await freshStore()
      const mailboxId = await insertMailbox(db, {
        address: 'reconnect@example.test',
        status: 'needs_reconnect',
      })

      const mailbox = await store.upsertConnectedMailbox({
        address: 'reconnect@example.test',
        provider: 'gmail',
      })

      expect(mailbox.id).toBe(mailboxId)
      expect(mailbox.status).toBe('active')

      const rows = await db.query<{ id: string }>('SELECT id FROM mailboxes WHERE address = $1', [
        'reconnect@example.test',
      ])
      expect(rows).toHaveLength(1)
      expect(rows[0].id).toBe(mailboxId)
    })

    it('reactivates an existing paused mailbox to active — same row, not a duplicate', async () => {
      const { db, store } = await freshStore()
      const mailboxId = await insertMailbox(db, {
        address: 'paused2@example.test',
        status: 'paused',
      })

      const mailbox = await store.upsertConnectedMailbox({
        address: 'paused2@example.test',
        provider: 'gmail',
      })

      expect(mailbox.id).toBe(mailboxId)
      expect(mailbox.status).toBe('active')
      const rows = await db.query('SELECT id FROM mailboxes WHERE address = $1', [
        'paused2@example.test',
      ])
      expect(rows).toHaveLength(1)
    })

    // HT-101 (2026-07-31): This block previously
    // asserted the OPPOSITE — that a reconnect overwrites `provider` from
    // `EXCLUDED.provider` — which encoded the defect as a requirement. Letting
    // an IMAP connect convert a Gmail-connected address left that mailbox
    // satisfying BOTH intake paths at once (`runImapFetch` selects on
    // `provider`, `runGmailReconcileSweep` on `status` alone), and the two
    // transports mint different `providerMessageId` values for one physical
    // message, so the ledger cannot dedupe across them: every inbound message
    // ingested twice. See `upsertConnectedMailbox`'s SACRED section.
    it('REFUSES to change provider on reconnect — throws MailboxProviderConflictError, leaves the row untouched', async () => {
      const { db, store } = await freshStore()
      await insertMailbox(db, { address: 'provider-swap@example.test', provider: 'gmail' })

      await expect(
        store.upsertConnectedMailbox({
          address: 'provider-swap@example.test',
          provider: 'imap',
        }),
      ).rejects.toThrow(MailboxProviderConflictError)

      // The row is unchanged — not converted, and not duplicated.
      const rows = await db.query<{ provider: string; status: string }>(
        'SELECT provider, status FROM mailboxes WHERE address = $1',
        ['provider-swap@example.test'],
      )
      expect(rows).toHaveLength(1)
      expect(rows[0].provider).toBe('gmail')
    })

    it('carries the address and the requested provider on the conflict error, so the operator message can name both', async () => {
      const { db, store } = await freshStore()
      await insertMailbox(db, { address: 'conflict-detail@example.test', provider: 'gmail' })

      await expect(
        store.upsertConnectedMailbox({
          address: 'conflict-detail@example.test',
          provider: 'imap',
        }),
      ).rejects.toMatchObject({
        name: 'MailboxProviderConflictError',
        address: 'conflict-detail@example.test',
        requestedProvider: 'imap',
      })
    })

    it('a SAME-provider reconnect still reactivates — the guard blocks conversion, not reconnection', async () => {
      const { db, store } = await freshStore()
      const mailboxId = await insertMailbox(db, {
        address: 'same-provider@example.test',
        provider: 'imap',
        status: 'needs_reconnect',
      })

      const mailbox = await store.upsertConnectedMailbox({
        address: 'same-provider@example.test',
        provider: 'imap',
      })

      expect(mailbox.id).toBe(mailboxId)
      expect(mailbox.provider).toBe('imap')
      expect(mailbox.status).toBe('active')
    })

    it('bumps updated_at on reconnect', async () => {
      const { db, store } = await freshStore()
      const mailboxId = await insertMailbox(db, { address: 'bump@example.test', status: 'paused' })
      await db.query('UPDATE mailboxes SET updated_at = $1 WHERE id = $2', [
        new Date(Date.now() - 60_000),
        mailboxId,
      ])
      const before = await db.query<{ updated_at: Date }>(
        'SELECT updated_at FROM mailboxes WHERE id = $1',
        [mailboxId],
      )

      await store.upsertConnectedMailbox({ address: 'bump@example.test', provider: 'gmail' })

      const after = await db.query<{ updated_at: Date }>(
        'SELECT updated_at FROM mailboxes WHERE id = $1',
        [mailboxId],
      )
      expect(after[0].updated_at.getTime()).toBeGreaterThan(before[0].updated_at.getTime())
    })

    it('an already-active mailbox stays active (idempotent) and keeps the same row', async () => {
      const { db, store } = await freshStore()
      const mailboxId = await insertMailbox(db, {
        address: 'active@example.test',
        status: 'active',
      })

      const mailbox = await store.upsertConnectedMailbox({
        address: 'active@example.test',
        provider: 'gmail',
      })

      expect(mailbox.id).toBe(mailboxId)
      expect(mailbox.status).toBe('active')
      const rows = await db.query('SELECT id FROM mailboxes WHERE address = $1', [
        'active@example.test',
      ])
      expect(rows).toHaveLength(1)
    })

    it('two different addresses produce two distinct mailbox rows', async () => {
      const { store } = await freshStore()

      const a = await store.upsertConnectedMailbox({
        address: 'a3@example.test',
        provider: 'gmail',
      })
      const b = await store.upsertConnectedMailbox({
        address: 'b3@example.test',
        provider: 'gmail',
      })

      expect(a.id).not.toBe(b.id)
    })
  })

  // --- listActiveMailboxes (HT-42, gmail-push.md §6) -----------------------

  describe('listActiveMailboxes', () => {
    it('returns only active mailboxes — paused and needs_reconnect are excluded', async () => {
      const { db, store } = await freshStore()
      const activeId = await insertMailbox(db, { address: 'active@example.test', status: 'active' })
      await insertMailbox(db, { address: 'paused@example.test', status: 'paused' })
      await insertMailbox(db, {
        address: 'needs-reconnect@example.test',
        status: 'needs_reconnect',
      })

      const mailboxes = await store.listActiveMailboxes()

      expect(mailboxes).toHaveLength(1)
      expect(mailboxes[0]).toEqual({
        id: activeId,
        address: 'active@example.test',
        provider: 'gmail',
        status: 'active',
      })
    })

    it('orders by created_at', async () => {
      const { db, store } = await freshStore()
      const first = await insertMailbox(db, { address: 'first@example.test' })
      const second = await insertMailbox(db, { address: 'second@example.test' })
      const third = await insertMailbox(db, { address: 'third@example.test' })
      // Force distinguishable timestamps, deliberately out of insertion
      // order, so a passing test actually proves the ORDER BY clause rather
      // than coincidentally matching insertion order.
      await db.query('UPDATE mailboxes SET created_at = $1 WHERE id = $2', [
        new Date('2026-01-03T00:00:00Z'),
        first,
      ])
      await db.query('UPDATE mailboxes SET created_at = $1 WHERE id = $2', [
        new Date('2026-01-01T00:00:00Z'),
        second,
      ])
      await db.query('UPDATE mailboxes SET created_at = $1 WHERE id = $2', [
        new Date('2026-01-02T00:00:00Z'),
        third,
      ])

      const mailboxes = await store.listActiveMailboxes()

      expect(mailboxes.map((m) => m.id)).toEqual([second, third, first])
    })

    it('returns [] when no mailbox is active', async () => {
      const { db, store } = await freshStore()
      await insertMailbox(db, { address: 'paused3@example.test', status: 'paused' })
      await insertMailbox(db, {
        address: 'needs-reconnect3@example.test',
        status: 'needs_reconnect',
      })

      expect(await store.listActiveMailboxes()).toEqual([])
    })

    it('returns [] when there are no mailboxes at all', async () => {
      const { store } = await freshStore()

      expect(await store.listActiveMailboxes()).toEqual([])
    })
  })

  // --- listMailboxes (HT-54 follow-up; spec §3.4/§6) -----------------------

  describe('listMailboxes', () => {
    it('returns EVERY mailbox regardless of status — unlike listActiveMailboxes, nothing is excluded', async () => {
      const { db, store } = await freshStore()
      const activeId = await insertMailbox(db, {
        address: 'active2@example.test',
        status: 'active',
      })
      const pausedId = await insertMailbox(db, {
        address: 'paused2@example.test',
        status: 'paused',
      })
      const disconnectedId = await insertMailbox(db, {
        address: 'disconnected2@example.test',
        status: 'disconnected',
      })
      const needsReconnectId = await insertMailbox(db, {
        address: 'needs-reconnect2@example.test',
        status: 'needs_reconnect',
      })

      const mailboxes = await store.listMailboxes()

      expect(mailboxes.map((m) => m.id).sort()).toEqual(
        [activeId, pausedId, disconnectedId, needsReconnectId].sort(),
      )
    })

    it('orders by created_at', async () => {
      const { db, store } = await freshStore()
      const first = await insertMailbox(db, { address: 'first2@example.test' })
      const second = await insertMailbox(db, { address: 'second2@example.test' })
      await db.query('UPDATE mailboxes SET created_at = $1 WHERE id = $2', [
        new Date('2026-01-02T00:00:00Z'),
        first,
      ])
      await db.query('UPDATE mailboxes SET created_at = $1 WHERE id = $2', [
        new Date('2026-01-01T00:00:00Z'),
        second,
      ])

      const mailboxes = await store.listMailboxes()

      expect(mailboxes.map((m) => m.id)).toEqual([second, first])
    })

    it('returns [] when there are no mailboxes at all', async () => {
      const { store } = await freshStore()

      expect(await store.listMailboxes()).toEqual([])
    })
  })
})
