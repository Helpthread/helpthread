# Connecting hosting and a license key

Before Helpthread can install a module for you, it needs two things: a Vercel
team to run the module in, and your marketplace license key. Admins can add
both under **Manage → Modules → Set up**. This page covers what the deployment needs
first, and the API, which is for admin Agents only.

## Use a separate Vercel team

**A Vercel token can do anything its owner can do in that team**, including
deleting projects and reading their settings. Vercel has no token that can only
deploy. Create a Vercel team that holds nothing except your Helpthread modules,
and make a token limited to that team.

## Turning it on

Set both of these on your Helpthread deployment, then redeploy. Generate each
with `openssl rand -base64 32`.

| Variable | Encrypts |
|---|---|
| `HELPTHREAD_VERCEL_TOKEN_ENC_KEY` | The Vercel token |
| `HELPTHREAD_MODULE_LICENSE_ENC_KEY` | The license key |

They must differ from each other and from `HELPTHREAD_TOKEN_ENC_KEY`. If you
lose or change one, enter that credential again. The deployment also needs a UI
address that passkeys work on, because every change below asks the admin to
confirm it's them.

Encryption protects a copied database. It doesn't protect against someone who
controls the running deployment, which has to be able to read both.

## Checking what is connected

`GET /api/v1/modules/setup`

```json
{
  "available": true,
  "hosting": {
    "provider": "vercel",
    "teamId": "team_a1B2c3",
    "tokenFingerprint": "9f2c41d07be3a856",
    "connectedAt": "2026-12-22T00:00:00.000Z"
  },
  "license": {
    "fingerprint": "41aa09c2d7e85b13",
    "lastFour": "x7Qp",
    "updatedAt": "2026-12-22T00:00:00.000Z"
  }
}
```

`hosting` and `license` are `null` until set. `available` is `false` when the
deployment isn't set up as described above, and the routes below then answer
`404`. The token and license key themselves are never returned.

## Making a change

Every change takes two requests. First, confirm it's you, naming the one change
you are about to make:

```sh
curl -X POST "$BASE_URL/api/v1/auth/step-up/password" \
  -H "Authorization: Bearer $HELPTHREAD_API_TOKEN" \
  -H "X-Helpthread-Agent-Id: $ADMIN_AGENT_ID" \
  -H "Content-Type: application/json" \
  -d '{"password": "...", "operation": "modules.hosting.connect"}'
```

A passkey works too: send the same `operation` to
`POST /api/v1/auth/step-up/webauthn/verify`. The `stepUpToken` you get back
lasts five minutes, works once, and only for that operation. Then send it with
the change:

| Request | Body, plus `stepUpToken` | `operation` |
|---|---|---|
| `PUT /api/v1/modules/hosting` | `teamId`, `token` | `modules.hosting.connect` |
| `DELETE /api/v1/modules/hosting` | | `modules.hosting.disconnect` |
| `PUT /api/v1/modules/license` | `licenseKey` | `modules.license.set` |
| `DELETE /api/v1/modules/license` | | `modules.license.remove` |

`PUT` replaces whatever was there. Helpthread checks a Vercel token against the
team before saving it: `400 hosting_rejected` means Vercel refused it, and
`502 hosting_unreachable` means Vercel couldn't be asked, so try again. The
license key is only checked when you install a module.

A missing, expired, used or mismatched `stepUpToken` is `401 step_up_required`.

Removing either one doesn't stop modules that are already running. Helpthread
erases a token when you disconnect or replace it, but that doesn't revoke it at
Vercel, so delete it there too, unless you saved the same token again.

Each change is recorded permanently in the `module_admin_events` table with who
made it and when, by fingerprint only. If the Agent who made a change is later
deleted, the record keeps what changed and when, but no longer says who.

An Agent who has ever connected a Vercel team can't be deleted, so there is
always a record of who did. `DELETE /api/v1/agents/{id}` answers `409 conflict`.
Disable that Agent instead.
