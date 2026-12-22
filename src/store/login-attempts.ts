/**
 * `LoginAttemptStore` — limits password guessing (specs/auth/agents-and-auth.md
 * §9) with counters in Postgres (migration 036), so the limit holds across
 * every serverless instance rather than per process.
 *
 * ## Three counters, each over a fixed 15-minute window
 *
 * - **per client address** — one machine trying many accounts.
 * - **per account and client address** — one machine trying one account.
 * - **per account** — many machines trying one account.
 *
 * The per-account limit is deliberately the loosest. It is the only counter a
 * stranger can use to keep a real Agent out, so reaching it has to take many
 * machines, not one. For the same reason the counters are taken narrowest
 * blast radius first, and an attempt one of them refuses never reaches the
 * next: a single blocked machine cannot run up the shared per-account count.
 *
 * ## Counted before the password is checked
 *
 * `begin` takes a slot up front and `succeed` gives it back. Counting only
 * after a failure would let any number of parallel guesses through before the
 * first one was recorded.
 *
 * ## No account oracle, no readable identities
 *
 * Counters are keyed on the email as SUBMITTED, whether or not an Agent has
 * it, so being limited reveals nothing. Keys are stored as SHA-256 digests:
 * this table never lists who tried to sign in or from where.
 */

import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import type { Db } from '../db/client.js'
import { expandIpv6 } from '../webhooks/ssrf.js'

const WINDOW_MINUTES = 15

/** Attempts allowed per window for each counter (module doc). A shared office address gets room for several Agents mistyping at once. */
export const LOGIN_LIMITS = { address: 50, accountAndAddress: 10, account: 100 } as const

export type LoginAttemptDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number }

export interface LoginAttemptStore {
  /** Count one attempt, and say whether the password may be checked at all. `clientIp` is `null` when unknown; only the per-account limit applies then. */
  begin(email: string, clientIp: string | null): Promise<LoginAttemptDecision>
  /** The attempt `begin` allowed was a correct password: clear this machine's count for the account, and give the slot back on the shared counters. */
  succeed(email: string, clientIp: string | null): Promise<void>
}

/** An IPv6 customer is routinely handed a whole /64, so the counter covers the prefix rather than one of its 2^64 addresses. Anything that is not an IP address is treated as unknown. */
function addressKey(clientIp: string | null): string | null {
  if (clientIp === null) return null
  const version = isIP(clientIp)
  if (version === 0) return null
  return version === 4 ? clientIp : expandIpv6(clientIp).slice(0, 4).join(':')
}

function digest(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function countersFor(email: string, clientIp: string | null) {
  const account = email.trim().toLowerCase()
  const address = addressKey(clientIp)
  return {
    account: digest('account', account),
    address: address === null ? null : digest('address', address),
    accountAndAddress: address === null ? null : digest('account+address', account, address),
  }
}

export function createLoginAttemptStore(db: Db): LoginAttemptStore {
  /** Count one attempt against `key`; returns seconds to wait when that exceeds `limit`, else `null`. One statement, so parallel attempts serialize on the row. */
  async function take(key: string, limit: number): Promise<number | null> {
    const [row] = await db.query<{ attempts: number; retry_after: number }>(
      `INSERT INTO login_attempts AS l (key, attempts, window_ends_at)
       VALUES ($1, 1, now() + interval '${WINDOW_MINUTES} minutes')
       ON CONFLICT (key) DO UPDATE SET
         attempts = CASE WHEN l.window_ends_at <= now() THEN 1 ELSE l.attempts + 1 END,
         window_ends_at = CASE WHEN l.window_ends_at <= now()
           THEN excluded.window_ends_at ELSE l.window_ends_at END
       RETURNING attempts, ceil(extract(epoch FROM window_ends_at - now()))::int AS retry_after`,
      [key],
    )
    return row.attempts > limit ? Math.max(1, row.retry_after) : null
  }

  return {
    async begin(email, clientIp) {
      // SKIP LOCKED: two sweeps deleting the same rows in a different order
      // would otherwise deadlock, and fail a sign-in.
      await db.query(
        `DELETE FROM login_attempts WHERE key IN (
           SELECT key FROM login_attempts WHERE window_ends_at <= now() FOR UPDATE SKIP LOCKED
         )`,
      )

      const keys = countersFor(email, clientIp)
      for (const name of ['address', 'accountAndAddress', 'account'] as const) {
        const key = keys[name]
        if (key === null) continue
        const retryAfterSeconds = await take(key, LOGIN_LIMITS[name])
        if (retryAfterSeconds !== null) return { allowed: false, retryAfterSeconds }
      }
      return { allowed: true }
    },

    async succeed(email, clientIp) {
      const keys = countersFor(email, clientIp)
      if (keys.accountAndAddress !== null) {
        await db.query('DELETE FROM login_attempts WHERE key = $1', [keys.accountAndAddress])
      }
      for (const key of [keys.address, keys.account]) {
        if (key === null) continue
        await db.query(
          'UPDATE login_attempts SET attempts = attempts - 1 WHERE key = $1 AND attempts > 0',
          [key],
        )
      }
    },
  }
}
