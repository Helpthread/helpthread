/**
 * Refuses private, loopback and link-local targets when an operator connects
 * a mailbox (issue #169). `POST /api/v1/inbound/imap/connect` and `/check`
 * make this server dial a host someone typed in and report how that went, so
 * without this they double as a probe of the deployment's internal network.
 *
 * Uses the same address ranges and the same resolve-then-connect pinning as
 * webhook URLs (`../webhooks/ssrf.ts` explains both): the connection is made
 * to the address that was checked, so a DNS name cannot answer with a public
 * address here and a private one a moment later.
 *
 * Differs from the webhook policy in two ways:
 *
 * - **An operator can turn it off** (`HELPTHREAD_ALLOW_PRIVATE_MAIL_HOSTS`).
 *   A mail server on the same private network is a normal self-hosted setup;
 *   a private webhook target is not.
 * - **IPv4 is preferred when a host has both.** Pinning gives up the usual
 *   fall-back from one address to the next, and serverless platforms often
 *   have no IPv6 route out.
 *
 * Covers connecting and checking only. Scheduled fetches and replies dial the
 * stored host unguarded: guarding them would cut off mailboxes already
 * connected over a private network, and unlike these two endpoints they
 * return nothing to whoever chose the host.
 */

import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isDisallowedAddress, type LookupAllFn } from '../webhooks/ssrf.js'

/** Where to connect: the address to dial, plus the name its TLS certificate must match (absent when the operator typed a bare IP address). */
export interface MailHostTarget {
  host: string
  servername?: string
}

/** Turns an operator-supplied host into a {@link MailHostTarget}, or throws {@link MailHostRefusedError}. */
export type MailHostResolver = (host: string) => Promise<MailHostTarget>

/** The host is on a private or local network. The message is safe to show the operator, and deliberately omits the address the name resolved to. */
export class MailHostRefusedError extends Error {
  constructor(host: string) {
    super(
      `'${host}' is on a private or local network, so Helpthread will not connect to it. ` +
        'If this is your own mail server, set HELPTHREAD_ALLOW_PRIVATE_MAIL_HOSTS=true on the deployment and redeploy.',
    )
    this.name = 'MailHostRefusedError'
  }
}

const defaultLookup: LookupAllFn = (hostname, options) => dnsLookup(hostname, options)

/**
 * The default {@link MailHostResolver}. Refuses if ANY resolved address is
 * disallowed. A name that does not resolve throws the DNS error unchanged:
 * that is an ordinary typo, not a refusal.
 */
export async function resolvePublicMailHost(
  host: string,
  lookup: LookupAllFn = defaultLookup,
): Promise<MailHostTarget> {
  const answers = await lookup(host, { all: true, verbatim: true })
  if (answers.length === 0) {
    throw new Error(`'${host}' did not resolve to any address`)
  }
  if (answers.some((a) => isDisallowedAddress(a.address, a.family === 6 ? 6 : 4))) {
    throw new MailHostRefusedError(host)
  }
  const { address } = answers.find((a) => a.family === 4) ?? answers[0]
  return isIP(host) === 0 ? { host: address, servername: host } : { host: address }
}

/** The {@link MailHostResolver} for a deployment that opted in to private mail servers: dial exactly what was typed. */
export const allowAnyMailHost: MailHostResolver = async (host) => ({ host })
