# Packaging a module the installer can install

What a module release must contain, and how a running module must behave, for
Helpthread to install and activate it. The engine side lives in
`src/modules/install/installer.ts` and `src/modules/install/challenge.ts`.

## The release archive

A `.tar.gz` holding, either at its root or inside one directory named exactly
`<module>-<version>/` (for example `draft-assistant-0.4.0/`):

| Path | Purpose |
|---|---|
| `module.config.json` | Declares the module's slug and the settings it needs. |
| `.vercel/output/` | The prebuilt [Vercel Build Output API v3](https://vercel.com/docs/build-output-api/v3) bundle. This is all that gets deployed. |

Anything else, such as source and tests, is there for the operator to audit
and is never sent to the host. A `vercel.json` anywhere in the archive is
refused, and `.vercel/output/config.json` may only use `version` and `routes`.

In each function's `.vc-config.json`, set `shouldAddHelpers` to `false`.
Vercel's helpers consume the request body, and you need its exact bytes to
verify a signature. Choose a `runtime` that Vercel still accepts for new
deployments.

## Settings

Each entry in `module.config.json`'s `env` array names an environment variable
and who supplies it. An `operator-managed` value is typed in by the person
installing the module. An `engine-managed` value is filled in by Helpthread,
and only these names exist:

| Name | Value |
|---|---|
| `HELPDESK_API_URL` | This Helpthread deployment's base URL, with no trailing slash. |
| `HELPDESK_ASSISTANT_TOKEN` | A fresh [Assistant](./assistants-and-drafts.md) token for this module. |
| `WEBHOOK_SIGNING_SECRET` | The secret that signs every webhook sent to this module. |

An install fails if a module declares any other `engine-managed` name.

## Changing tags and status

A module's Assistant can read conversations, propose drafts and leave notes. If
yours also needs to change tags or status, add `"canTriage": true` next to
`env`. The installer then turns on
[that permission](./assistants-and-drafts.md#letting-an-assistant-change-tags-and-status)
if the admin agreed to it, and refuses the install if they didn't. Never ask the
operator for the deployment's service token instead.

## Address

The module must handle webhooks at `POST /api/hook`. Helpthread registers that
path on the project's public production domain, which stays the same across
later deployments. The endpoint is subscribed to every event type, so answer
`2xx` to any you don't handle.

## Activation

Before sending any real event, Helpthread sends one challenge to
`/api/hook`. It is signed like [any other delivery](./webhooks.md#verifying-the-signature)
and has `X-Helpthread-Event: module.challenge` and this body:

```json
{ "type": "module.challenge", "nonce": "9f2c..." }
```

Verify the signature first. Then answer `200` with the hex HMAC-SHA256 of the
nonce, keyed with `WEBHOOK_SIGNING_SECRET`:

```ts
if (event.type === 'module.challenge') {
  const signature = createHmac('sha256', secret).update(event.nonce).digest('hex')
  return Response.json({ signature })
}
```

A challenge carries no `eventId` or `conversationId`, so handle it before any
check that requires them. A wrong answer fails the install immediately. If the
module can't be reached, or answers with an error status, Helpthread retries
before giving up. The webhook is only switched on after a correct answer.
