# Installing and removing modules

Once [hosting and a license key](./hosting-and-license.md) are connected,
Helpthread can install a marketplace module for you: it creates a project in
your Vercel team, deploys the module there, and checks it before sending it any
events. Admins can do all of this
under **Manage → Modules**. This page covers the API behind it, which is for admin
Agents only.

The module's production address is public even if your Vercel team protects new
projects by default, because Helpthread has to reach it.

## Finding a module

`GET /api/v1/modules/catalog` lists what the marketplace offers. An entry whose
`latestVersion` is `null` has nothing to install yet.

`GET /api/v1/modules/catalog/{slug}/releases/{version}` says what one release
needs from you. It downloads and verifies the release, so it needs your license
key and takes a few seconds:

```json
{
  "module": "draft-assistant",
  "version": "0.4.0",
  "canTriage": false,
  "settings": [
    {
      "name": "ANTHROPIC_API_KEY",
      "required": true,
      "sensitive": true,
      "description": "..."
    }
  ]
}
```

`canTriage: true` means the module changes tags and status.

## Installing

Get a `stepUpToken` as described in
[Making a change](./hosting-and-license.md#making-a-change), with the operation
`modules.install:{slug}@{version}`. Then:

`POST /api/v1/modules/catalog/{slug}/releases/{version}/install`

```json
{
  "teamId": "team_...",
  "settings": { "ANTHROPIC_API_KEY": "..." },
  "allowTriage": false,
  "stepUpToken": "..."
}
```

`teamId` is optional. Send the Vercel team you expect, and the install is refused
if a different one is connected.

`allowTriage` must be `true` for a module that changes tags and status. The
answer is `202` with the new install. The work happens in the background, on the
same every-minute job that delivers webhooks, and usually takes a few minutes.

Settings are encrypted while they wait to be used, then stored in the module's
Vercel project. Helpthread can't show them to you again. If an install fails,
the encrypted copy stays in Helpthread's database with the failed job.

| Answer | Meaning |
|---|---|
| `409 hosting_required`, `409 license_required` | Connect that first |
| `409 hosting_changed` | The connected Vercel team isn't the `teamId` you sent |
| `409 already_installed` | The module is active, being installed, or not yet switched off after a removal or failure. Remove it first |
| `409 release_refused` | The marketplace wouldn't provide it. Usually the license key doesn't cover it |
| `409 release_unusable` | The release failed a signature or packaging check |
| `400 triage_consent_required` | Set `allowTriage` to `true` to go ahead |
| `502 marketplace_unreachable` | Try again |

## Following an install

`GET /api/v1/modules/installs` lists every install, newest first, including
removed ones. `GET /api/v1/modules/installs/{id}` adds each step it has been
through, with the time and, where an admin caused it, their Agent id.

| `status` | Meaning |
|---|---|
| `installing` | In progress. `step` says how far along |
| `active` | Running and receiving events |
| `failed` | Stopped. `failureReason` says why. Once `step` is no longer `cleanup_pending`, it receives nothing and its credentials don't work |
| `removing`, `removed` | An admin asked to remove it |

To try again after a failure, start a new install. Remove the failed one too, or
its Vercel project stays behind.

## Removing

`DELETE /api/v1/modules/installs/{id}` with a `stepUpToken` for
`modules.remove:{id}` cancels an install in progress, uninstalls an active
module, or clears up after a failed one. It turns off the module's Assistant and
webhook, then **deletes its Vercel project, including its settings and logs**.
That can't be undone, though you can install the module again. Conversations,
and drafts already written, stay.

`projectLeftBehind: true` on a removed install means Helpthread couldn't make sure
its project is gone: its Vercel team is no longer connected, or the install
stopped while the project was being created. Look in Vercel for a project named
`ht-module-{slug}-` and the first eight characters of the install's `id`, and
delete it yourself, but only if it was created when you started that install.
If you aren't sure it's the module's, leave it.

Until the status is `removed`, the module's Assistant and webhook may still be on.
Helpthread retries a removal a few times, then stops. If it still says `removing`
after an hour, send it again. You can also send it again sooner. If the old Vercel token stopped working, first
connect the same team with a new one.

## Not yet possible

- Updating in place. Remove the module, then install the new version.
- Changing a setting. Do that in the module's Vercel project, then redeploy it.
