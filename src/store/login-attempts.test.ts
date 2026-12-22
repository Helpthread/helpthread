import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createPgliteDb, type Db } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import { createLoginAttemptStore, LOGIN_LIMITS, type LoginAttemptStore } from './login-attempts.js'

const EMAIL = 'agent@example.test'

describe('LoginAttemptStore', () => {
  let db: Db
  let store: LoginAttemptStore

  beforeAll(async () => {
    db = await createPgliteDb()
    await migrate(db)
    store = createLoginAttemptStore(db)
  })
  afterAll(() => db.close())
  beforeEach(() => db.query('DELETE FROM login_attempts'))

  /** Make `count` attempts and return how many were allowed. */
  async function attempts(count: number, email: string | (() => string), ip: string | null) {
    let allowed = 0
    for (let i = 0; i < count; i++) {
      const decision = await store.begin(typeof email === 'string' ? email : email(), ip)
      if (decision.allowed) allowed++
    }
    return allowed
  }

  it('limits one account from one address, ignoring case and spaces, without affecting other addresses', async () => {
    const max = LOGIN_LIMITS.accountAndAddress
    expect(await attempts(max, EMAIL, '203.0.113.7')).toBe(max)
    expect(await store.begin(` ${EMAIL.toUpperCase()} `, '203.0.113.7')).toEqual({
      allowed: false,
      retryAfterSeconds: expect.any(Number),
    })
    expect(await store.begin(EMAIL, '203.0.113.8')).toEqual({ allowed: true })
  })

  it('limits one address trying many accounts', async () => {
    let n = 0
    const allowed = await attempts(
      LOGIN_LIMITS.address + 5,
      () => `agent${n++}@example.test`,
      '203.0.113.7',
    )
    expect(allowed).toBe(LOGIN_LIMITS.address)
  })

  it('one blocked machine cannot use up the shared per-account limit and lock the Agent out everywhere', async () => {
    await attempts(LOGIN_LIMITS.account + 20, EMAIL, '203.0.113.7')
    expect(await store.begin(EMAIL, '198.51.100.4')).toEqual({ allowed: true })
  })

  it('limits one account across many addresses, and when the address is unknown', async () => {
    const max = LOGIN_LIMITS.account
    expect(await attempts(max, EMAIL, null)).toBe(max)
    expect((await store.begin(EMAIL, null)).allowed).toBe(false)
    expect((await store.begin(EMAIL, '198.51.100.4')).allowed).toBe(false)
  })

  it('counts attempts made in parallel', async () => {
    const decisions = await Promise.all(
      Array.from({ length: 30 }, () => store.begin(EMAIL, '203.0.113.7')),
    )
    expect(decisions.filter((d) => d.allowed)).toHaveLength(LOGIN_LIMITS.accountAndAddress)
  })

  it('a correct password never uses up any limit', async () => {
    for (let i = 0; i < LOGIN_LIMITS.address + 10; i++) {
      expect(await store.begin(EMAIL, '203.0.113.7')).toEqual({ allowed: true })
      await store.succeed(EMAIL, '203.0.113.7')
    }
  })

  it('allows attempts again once the window ends, and removes expired rows', async () => {
    await attempts(LOGIN_LIMITS.accountAndAddress + 1, EMAIL, '203.0.113.7')
    await db.query("UPDATE login_attempts SET window_ends_at = now() - interval '1 second'")
    expect(await store.begin('other@example.test', null)).toEqual({ allowed: true })
    const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM login_attempts')
    expect(n).toBe(1)
    expect(await store.begin(EMAIL, '203.0.113.7')).toEqual({ allowed: true })
  })

  it('treats an IPv6 /64 as one address, and a value that is not an IP as unknown', async () => {
    const max = LOGIN_LIMITS.accountAndAddress
    let n = 1
    for (let i = 0; i < max; i++) await store.begin(EMAIL, `2001:db8:1:2::${n++}`)
    expect((await store.begin(EMAIL, '2001:db8:1:2:ffff::1')).allowed).toBe(false)
    expect((await store.begin(EMAIL, '2001:db8:1:3::1')).allowed).toBe(true)
    expect((await store.begin(EMAIL, 'not-an-ip')).allowed).toBe(true)
  })

  it('stores no readable email or address', async () => {
    await store.begin(EMAIL, '203.0.113.7')
    const rows = await db.query<{ key: string }>('SELECT key FROM login_attempts')
    expect(rows).toHaveLength(3)
    for (const { key } of rows) expect(key).toMatch(/^[0-9a-f]{64}$/)
  })
})
