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

  const begin = (email: string, ip: string | null) => store.begin(email, ip, 'sign-in')

  /** Make `count` attempts and return how many were allowed. */
  async function attempts(count: number, email: string | (() => string), ip: string | null) {
    let allowed = 0
    for (let i = 0; i < count; i++) {
      const decision = await begin(typeof email === 'string' ? email : email(), ip)
      if (decision.allowed) allowed++
    }
    return allowed
  }

  it('limits one account from one address, ignoring case and spaces, without affecting other addresses', async () => {
    const max = LOGIN_LIMITS.accountAndAddress
    expect(await attempts(max, EMAIL, '203.0.113.7')).toBe(max)
    expect(await begin(` ${EMAIL.toUpperCase()} `, '203.0.113.7')).toEqual({
      allowed: false,
      retryAfterSeconds: expect.any(Number),
    })
    expect(await begin(EMAIL, '203.0.113.8')).toMatchObject({ allowed: true })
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
    expect(await begin(EMAIL, '198.51.100.4')).toMatchObject({ allowed: true })
  })

  it('limits one account across many addresses, and when the address is unknown', async () => {
    const max = LOGIN_LIMITS.account
    expect(await attempts(max, EMAIL, null)).toBe(max)
    expect((await begin(EMAIL, null)).allowed).toBe(false)
    expect((await begin(EMAIL, '198.51.100.4')).allowed).toBe(false)
  })

  it('counts attempts made in parallel', async () => {
    const decisions = await Promise.all(
      Array.from({ length: 30 }, () => begin(EMAIL, '203.0.113.7')),
    )
    expect(decisions.filter((d) => d.allowed)).toHaveLength(LOGIN_LIMITS.accountAndAddress)
  })

  it('a correct password never uses up any limit', async () => {
    for (let i = 0; i < LOGIN_LIMITS.address + 10; i++) {
      const decision = await begin(EMAIL, '203.0.113.7')
      if (!decision.allowed) throw new Error(`attempt ${i} was refused`)
      await decision.succeed()
    }
  })

  it('allows attempts again once the window ends, and removes expired rows', async () => {
    await attempts(LOGIN_LIMITS.accountAndAddress + 1, EMAIL, '203.0.113.7')
    await db.query("UPDATE login_attempts SET window_ends_at = now() - interval '1 second'")
    expect(await begin('other@example.test', null)).toMatchObject({ allowed: true })
    const [{ n }] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM login_attempts')
    expect(n).toBe(1)
    expect(await begin(EMAIL, '203.0.113.7')).toMatchObject({ allowed: true })
  })

  it('treats an IPv6 /64 as one address, and a value that is not an IP as unknown', async () => {
    const max = LOGIN_LIMITS.accountAndAddress
    let n = 1
    for (let i = 0; i < max; i++) await begin(EMAIL, `2001:db8:1:2::${n++}`)
    expect((await begin(EMAIL, '2001:db8:1:2:ffff::1')).allowed).toBe(false)
    expect((await begin(EMAIL, '2001:db8:1:3::1')).allowed).toBe(true)
    expect((await begin(EMAIL, 'not-an-ip')).allowed).toBe(true)
  })

  it('counts an IPv4 client the same whether its address arrives as IPv4 or IPv4-mapped IPv6', async () => {
    const max = LOGIN_LIMITS.accountAndAddress
    expect(await attempts(max, EMAIL, '::ffff:203.0.113.7')).toBe(max)
    expect((await begin(EMAIL, '203.0.113.7')).allowed).toBe(false)
    expect((await begin(EMAIL, '::ffff:cb00:7107')).allowed).toBe(false)
    expect((await begin(EMAIL, '::ffff:198.51.100.4')).allowed).toBe(true)
  })

  it('a correct password that finishes after its window ended gives nothing back to the next one', async () => {
    const slow = await begin(EMAIL, '203.0.113.7')
    if (!slow.allowed) throw new Error('refused')
    await db.query("UPDATE login_attempts SET window_ends_at = now() - interval '1 second'")
    await attempts(3, EMAIL, '203.0.113.7')
    await slow.succeed()
    const rows = await db.query<{ attempts: number }>('SELECT attempts FROM login_attempts')
    expect(rows.map((row) => row.attempts)).toEqual([3, 3, 3])
  })

  it('stores no readable email or address', async () => {
    await begin(EMAIL, '203.0.113.7')
    const rows = await db.query<{ key: string }>('SELECT key FROM login_attempts')
    expect(rows).toHaveLength(3)
    for (const { key } of rows) expect(key).toMatch(/^[0-9a-f]{64}$/)
  })
})
