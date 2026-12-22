/**
 * Raw RFC 5322 message construction for the Gmail adapter
 * (`users.messages.send` takes a base64url-encoded raw MIME message, not a
 * structured JSON body — see `sender.ts`).
 *
 * ## Why this is separate from `sender.ts`
 *
 * `specs/mail/sending.md` §4 requires every real `EmailSender` adapter to
 * ship a WIRE-LEVEL contract test proving the engine-minted `Message-ID`
 * (`src/mail/reply-token.ts`) survives unaltered. Isolating "build the raw
 * MIME string" from "call the Gmail HTTP API" lets `mime.test.ts` assert
 * against the exact bytes that leave the process, independent of any network
 * mocking — the strongest form of that contract test.
 *
 * ## mimetext, and two API details that matter
 *
 * We use `mimetext` (MIT, purpose-built for Gmail-API/SES-style raw-MIME
 * senders) to assemble the message.
 *
 * 1. **Setting `Message-ID` verbatim.** `MIMEMessage`'s header table
 *    pre-declares a `Message-ID` field with an auto-`generator` that only
 *    fires if the value is still unset at dump time. `msg.setHeader(
 *    'Message-ID', value)` goes through `MIMEMessageHeader#set`, which finds
 *    the pre-declared field case-insensitively and overwrites its `value`
 *    directly, bypassing the generator. `Message-ID` has no custom `dump`
 *    transform (unlike `Subject`, which always RFC-2047-encodes), so a string
 *    value is emitted literally, byte for byte — exactly the verbatim
 *    contract `OutboundEmail.messageId` requires. Verified in `mime.test.ts`.
 *
 *    `In-Reply-To`/`References` are not pre-declared fields, so `setHeader`
 *    falls through to `setCustom`, which dumps a string value the same way:
 *    literally when present, and simply absent when we never set it.
 *
 * 2. **`import 'mimetext'` does NOT reliably give CRLF.** RFC 5322 requires
 *    CRLF, and mimetext's docs describe CRLF output — but its default Node
 *    entrypoint (`mimetext.node.es.js`, what plain `import { createMimeMessage
 *    } from 'mimetext'` resolves to under Node/NodeNext ESM) sets `eol` from
 *    `node:os`'s `EOL`, which is `'\n'` on Linux and macOS and only
 *    `'\r\n'` on Windows. Vercel's Node functions run on Linux, so importing
 *    the bare package would silently emit LF-only messages in production
 *    while passing tests on a Windows dev machine, or vice versa — an
 *    environment-dependent correctness gap, confirmed by reading
 *    `node_modules/mimetext/dist/mimetext.node.es.js`.
 *
 *    So we import from `mimetext/browser`, whose entrypoint hardcodes `eol:
 *    '\r\n'` unconditionally. Its types and API surface are identical (same
 *    `MIMEMessage` class), it has no DOM dependency — its base64 helpers use
 *    `TextEncoder` and manual base64 rather than `Buffer`, so it runs fine
 *    under Node — and it gives deterministic CRLF regardless of host OS. A
 *    deliberate workaround for what looks like an upstream oversight; if
 *    mimetext fixes it, `mimetext/browser` still works, so there is nothing
 *    to revert.
 *
 * ## Header-injection and line-length guards
 *
 * mimetext writes address values, custom-header values, and body `data`
 * LITERALLY — it does not sanitize CRLF, fold long headers, or encode bodies
 * to match the declared CTE. This module therefore adds three guards:
 *
 * - `assertHeaderSafe` rejects any control or newline character in every
 *   externally-influenced header atom, so a stored inbound Message-ID or a
 *   customer address cannot inject a second header line (`\r\nBcc: …`).
 * - `base64Body` encodes bodies wrapped at 76 chars, so a long HTML line or
 *   URL cannot exceed RFC 5322's 998-octet line limit.
 * - `foldHeaderAtoms` folds a long `References` chain at WSP between
 *   msg-ids, against the same limit.
 *
 * mimetext preserves the engine-inserted CRLF+WSP folds and the pre-encoded
 * body verbatim — both verified in `mime.test.ts`.
 */

import { randomUUID } from 'node:crypto'
import { createMimeMessage } from 'mimetext/browser'
import type { OutboundEmail } from '../../email-sender.js'

/**
 * Build the raw RFC 5322 message for `email`, ready to base64url-encode and
 * hand to `users.messages.send` (see `sender.ts`).
 *
 * Sets, verbatim: `From`, `To`, `Cc` (if any), `Subject`, `Message-ID`
 * (`email.messageId` — see the module doc for why this survives untouched),
 * `In-Reply-To` and `References` (space-joined) when supplied. Adds a
 * `text/plain` part from `email.text` and/or a `text/html` part from
 * `email.html`; mimetext automatically wraps both into `multipart/
 * alternative` when both are present. At least one body is required — see
 * `../email-sender.ts`'s `OutboundEmail.text`/`.html` doc — so this throws
 * rather than silently emitting a bodyless message.
 *
 * @throws {Error} if neither `email.text` nor `email.html` is provided.
 */
export function buildRawMessage(email: OutboundEmail): string {
  if (!email.text && !email.html) {
    throw new Error(
      'buildRawMessage: OutboundEmail must include at least one of text/html — refusing to build a bodyless message',
    )
  }

  // HEADER-INJECTION GUARD (module doc §3). mimetext writes address and
  // custom-header values LITERALLY, so a value with a CR/LF would emit a second
  // header line (`\r\nBcc: attacker@…`). The REQUIRED headers below (from/to/
  // cc/messageId) must be clean — a malformed one is a genuine can't-send, so
  // reject it. `from` is our config, `messageId` our own token, `to`/`cc`
  // deliverable addresses. (`subject` is handled differently: it is
  // attacker-influenced — derived from the INBOUND subject — so throwing here
  // would let one crafted subject block every reply to its conversation, the
  // same DoS shape the advisory-header sanitization below avoids. It is
  // SANITIZED instead, at the setSubject call site.)
  assertHeaderSafe('from', email.from)
  assertMaxOctets('from', email.from)
  for (const to of email.to) {
    assertHeaderSafe('to', to)
    assertMaxOctets('to', to)
  }
  for (const cc of email.cc ?? []) {
    assertHeaderSafe('cc', cc)
    assertMaxOctets('cc', cc)
  }
  assertHeaderSafe('messageId', email.messageId)
  assertMaxOctets('messageId', email.messageId)

  // ADVISORY threading headers (In-Reply-To/References) carry ATTACKER-
  // INFLUENCED inbound msg-ids. Rejecting a bad one would let one crafted
  // stored Message-ID (a control char, or an absurd length that can't be folded
  // under RFC 5322's 998-octet line limit) block EVERY future reply to that
  // conversation — a denial of service. Since these are advisory (Helpthread's
  // own threading is token-anchored, not References-based; specs/mail/threading.md
  // §2), we SANITIZE by DROPPING unsafe atoms rather than throwing.
  const safeInReplyTo = isSafeMsgId(email.inReplyTo) ? email.inReplyTo : undefined
  const safeReferences = (email.references ?? []).filter(isSafeMsgId)

  const msg = createMimeMessage()

  msg.setSender(email.from)
  msg.setTo(email.to)
  if (email.cc && email.cc.length > 0) {
    msg.setCc(email.cc)
  }
  // mimetext emits the subject as a SINGLE RFC-2047 base64 encoded-word line
  // and does not fold it, so an unbounded subject (the inbound Subject is
  // attacker-influenced) could push that line past RFC 5322's 998-octet limit.
  // Truncate to a budget that stays safe after base64 (~1.37x) + encoded-word
  // overhead. A real subject is a few dozen chars; this only ever clips a
  // pathological one.
  //
  // Control chars (incl. CR/LF) are stripped to spaces FIRST — our own
  // injection defense, not left to the library. The installed mimetext does
  // encode EVERY subject (ASCII included) as a base64 encoded-word, which
  // would neutralize a CRLF by itself — verified empirically and locked by a
  // regression test — but that is a library behavior an upgrade could change;
  // this line keeps the invariant ours. Stripping never throws, so a hostile
  // inbound subject can never block replies to its conversation.
  msg.setSubject(truncateToOctets(email.subject.replace(CONTROL_ALL, ' '), MAX_SUBJECT_OCTETS))

  // VERBATIM — see the module doc's point (1). This MUST run after
  // createMimeMessage() (which pre-declares the field) and is what prevents
  // mimetext's random-id generator from ever firing.
  msg.setHeader('Message-ID', email.messageId)

  if (safeInReplyTo) {
    msg.setHeader('In-Reply-To', safeInReplyTo)
  }
  if (safeReferences.length > 0) {
    // FOLDED (module doc §3): a long References chain would exceed RFC 5322's
    // 998-octet line limit. mimetext doesn't fold custom headers but DOES
    // preserve CRLF+WSP folds we insert. Every atom is already octet-bounded
    // (isSafeMsgId), so no single atom can overflow a folded line either.
    msg.setHeader('References', foldHeaderAtoms(safeReferences))
  }

  // BASE64 bodies (module doc §3): mimetext writes body `data` VERBATIM after
  // the part headers — it does not transform to match the declared CTE. Raw
  // UTF-8 (`8bit`) would leave a long HTML line or URL over the 998-octet line
  // limit. So we base64-encode (line-safe, wrapped at 76) ourselves and hand
  // mimetext the pre-encoded string with a matching `base64` CTE.
  if (email.text) {
    msg.addMessage({ contentType: 'text/plain', data: base64Body(email.text), encoding: 'base64' })
  }
  if (email.html) {
    msg.addMessage({ contentType: 'text/html', data: base64Body(email.html), encoding: 'base64' })
  }

  // mimetext writes a filename LITERALLY, with no way to encode one, so each
  // file goes in under a placeholder that is swapped for the real, encoded
  // header parameters afterwards. Bodies are base64 by now, so the quoted
  // placeholder can only match the two headers it was written to.
  const marker = randomUUID()
  const attachments = email.attachments ?? []
  for (const [index, attachment] of attachments.entries()) {
    msg.addAttachment({
      filename: `${marker}-${index}`,
      contentType: CONTENT_TYPE.test(attachment.contentType)
        ? attachment.contentType
        : 'application/octet-stream',
      data: wrapBase64(Buffer.from(attachment.content)),
      encoding: 'base64',
    })
  }
  return attachments.reduce((raw, attachment, index) => {
    const { ascii, encoded } = filenameParameters(attachment.filename)
    return raw
      .replace(`; name="${marker}-${index}"`, () => `; name="${ascii}"`)
      .replace(
        `; filename="${marker}-${index}"`,
        () => `; filename="${ascii}";\r\n filename*=UTF-8''${encoded}`,
      )
  }, msg.asRaw())
}

/** A plain `type/subtype`, with nothing that could end the header early. */
const CONTENT_TYPE = /^[a-z0-9][a-z0-9.+-]{0,99}\/[a-z0-9][a-z0-9.+-]{0,99}$/i

/**
 * A filename as header parameters: an ASCII form for old mail clients, and the
 * real name encoded per RFC 2231. The name comes from whoever uploaded the
 * file, so quotes, separators and control characters never reach the header.
 * The length is capped, keeping the extension, to stay within a header line.
 */
function filenameParameters(filename: string): { ascii: string; encoded: string } {
  const name = filename.replace(CONTROL_ALL, ' ').replace(/[\\/]/g, '_').trim() || 'attachment'
  const extension = /\.[a-z0-9]{1,10}$/i.exec(name)?.[0] ?? ''
  const short =
    truncateToOctets(name.slice(0, name.length - extension.length), MAX_FILENAME_OCTETS) + extension
  // Half an emoji (a lone surrogate) can't be encoded; this turns it into "?".
  const wellFormed = Buffer.from(short, 'utf8').toString('utf8')
  return {
    ascii: short.replace(/[^\x20-\x7e]|"/g, '_'),
    encoded: encodeURIComponent(wellFormed).replace(
      /['()*]/g,
      (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
    ),
  }
}

/** Longest filename sent, before its extension. Encoding can triple it. */
const MAX_FILENAME_OCTETS = 200

/** Any C0 control char (incl. CR/LF/TAB) or DEL — the header-injection vector. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control chars are the MATCH TARGET -- this is the header-injection guard (assertHeaderSafe); the rule catches accidental control chars, these are deliberate.
const CONTROL_OR_NEWLINE = /[\u0000-\u001f\u007f]/

/** Global twin of {@link CONTROL_OR_NEWLINE} for replace() — separate constant because a shared global regex is stateful under test(). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control chars are the MATCH TARGET -- subject sanitization strips them (see buildRawMessage); deliberate, not accidental.
const CONTROL_ALL = /[\u0000-\u001f\u007f]/g

/**
 * Throw if `value` carries a control or newline character — the header-
 * injection guard (module doc §3). The engine's OWN folding (CRLF+WSP inserted
 * by {@link foldHeaderAtoms}) is applied AFTER this check, on already-validated
 * atoms, so a legitimate fold is never rejected and caller CRLF is never let
 * through.
 */
function assertHeaderSafe(label: string, value: string): void {
  if (CONTROL_OR_NEWLINE.test(value)) {
    throw new Error(
      `buildRawMessage: ${label} contains a control or newline character — refusing to build (header-injection guard)`,
    )
  }
}

/** Base64-encode a UTF-8 body and wrap at 76 chars per CRLF-separated line (RFC 2045 line-length safe). */
function base64Body(data: string): string {
  return wrapBase64(Buffer.from(data, 'utf8'))
}

function wrapBase64(bytes: Buffer): string {
  const b64 = bytes.toString('base64')
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76))
  }
  return lines.join('\r\n')
}

/**
 * Fold a list of msg-id atoms into a `References`/`In-Reply-To`-style header
 * value, packing atoms onto continuation lines that stay well under RFC 5322's
 * 998-octet limit (target ~78). Continuation lines begin with a single space
 * (folding WSP), so RFC unfolding recovers exactly `atoms.join(' ')`. Each
 * atom is assumed already validated by {@link assertHeaderSafe}.
 */
function foldHeaderAtoms(atoms: string[]): string {
  const SOFT_LIMIT = 78
  let value = ''
  // First physical line already carries `References: ` (~12 chars); the rest
  // is generous headroom under the 998 hard limit even if the estimate drifts.
  let lineLen = 'References: '.length
  for (const atom of atoms) {
    if (value === '') {
      value = atom
      lineLen += atom.length
    } else if (lineLen + 1 + atom.length > SOFT_LIMIT) {
      value += `\r\n ${atom}` // fold: CRLF + WSP starts a continuation line
      lineLen = 1 + atom.length
    } else {
      value += ` ${atom}`
      lineLen += 1 + atom.length
    }
  }
  return value
}

/**
 * Generous upper bound, in UTF-8 OCTETS, on a single header atom (an address or
 * a msg-id). Real values are well under 100 octets; this exists only so one
 * pathological/hostile value cannot produce a header line over RFC 5322's
 * 998-OCTET limit — a single atom has no internal WSP to fold at, so folding
 * between atoms cannot rescue an overlong one. Measured in octets, not JS
 * chars: `.length` counts UTF-16 code units, so a 512-char multibyte value can
 * be ~2 KB on the wire; the 998-octet limit is about bytes.
 */
const MAX_HEADER_ATOM_OCTETS = 512

/**
 * Octet budget for the subject source text. mimetext base64-encodes the whole
 * subject into one non-folded encoded-word line (`Subject: =?UTF-8?B?…?=`);
 * base64 inflates ~1.37x, so 600 source octets → a ~820-octet line, safely
 * under RFC 5322's 998-octet limit with margin for the encoded-word overhead.
 */
const MAX_SUBJECT_OCTETS = 600

/** Truncate `value` to at most `maxOctets` UTF-8 octets, never splitting a multibyte char. */
function truncateToOctets(value: string, maxOctets: number): string {
  if (Buffer.byteLength(value, 'utf8') <= maxOctets) {
    return value
  }
  let out = ''
  let octets = 0
  for (const ch of value) {
    const chOctets = Buffer.byteLength(ch, 'utf8')
    if (octets + chOctets > maxOctets) {
      break
    }
    out += ch
    octets += chOctets
  }
  return out
}

/** UTF-8 byte length — what RFC 5322's octet-based line limit actually counts (not `String.length`). */
function octetLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/** Throw if a REQUIRED header atom exceeds the octet bound (from/to/cc addresses and our own messageId — over-long is a genuine can't-send / internal bug). */
function assertMaxOctets(label: string, value: string): void {
  const octets = octetLength(value)
  if (octets > MAX_HEADER_ATOM_OCTETS) {
    throw new Error(
      `buildRawMessage: ${label} is ${octets} octets, over the ${MAX_HEADER_ATOM_OCTETS}-octet limit`,
    )
  }
}

/** True iff `value` is a present, injection-safe, octet-bounded msg-id atom — the drop filter for ADVISORY headers (In-Reply-To/References). */
function isSafeMsgId(value: string | undefined): value is string {
  return (
    value !== undefined &&
    !CONTROL_OR_NEWLINE.test(value) &&
    octetLength(value) <= MAX_HEADER_ATOM_OCTETS
  )
}
