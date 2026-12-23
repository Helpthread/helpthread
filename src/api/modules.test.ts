/**
 * The module setup API, driven through the real `createInboxApi` pipeline with
 * real stores. Only the check against Vercel is faked.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { hashPassword } from '../auth/password-hash.js'
import { createPasswordAuthProvider } from '../auth/password-provider.js'
import { createPgliteDb, type Db } from '../db/client.js'
import { migrate } from '../db/migrate.js'
import type { Keyring } from '../mail/reply-token.js'
import type { VercelConnectionCheck } from '../modules/deploy/vercel-adapter.js'
import type { EmailSender } from '../providers/index.js'
import { createAgentStore } from '../store/agents.js'
import { createAssistantStore } from '../store/assistants.js'
import { createConversationStore } from '../store/conversations.js'
import { createMailboxStore } from '../store/mailboxes.js'
import { createModuleLicenseDecryptor, createModuleLicenseStore } from '../store/module-license.js'
import { createSavedReplyStore } from '../store/saved-replies.js'
import { createVercelConnectionStore } from '../store/vercel-connection.js'
import { createWebAuthnStore } from '../store/webauthn.js'
import { createWebhookEndpointStore } from '../store/webhook-endpoints.js'
import { createInboxApi } from './index.js'

const API_TOKEN = 'test-token-for-the-modules-suite'
const PASSWORD = 'correct horse battery staple'
const KEYRING: Keyring = { current: { keyId: 'k1', secret: 'a'.repeat(32) } }
const VERCEL_KEY = Buffer.alloc(32, 1)
const LICENSE_KEY = Buffer.alloc(32, 2)
const HOSTING = { teamId: 'team_abc123', token: 'vercel-token-SECRET-one' }
const LICENSE = 'htl_SECRET_license_x7Qp'

describe('Module setup API', () => {
  let db: Db | undefined

  afterEach(async () => {
    await db?.close()
    db = undefined
  })

  async function setup(options: { configured?: boolean } = {}) {
    db = await createPgliteDb()
    const database = db
    await migrate(database)
    const agentStore = createAgentStore(database)
    const mailboxStore = createMailboxStore(database)
    const webAuthnStore = createWebAuthnStore(database)
    const providers = [createPasswordAuthProvider({ agentStore })]
    const connections = createVercelConnectionStore(database, VERCEL_KEY)
    const consumeStepUpToken = vi.fn(webAuthnStore.consumeStepUpToken)
    const checkVercelConnection = vi.fn(async (): Promise<VercelConnectionCheck> => 'ok')
    const sender: EmailSender = { maxSendMs: 30_000, send: async () => ({}) }
    const api = createInboxApi({
      store: createConversationStore(database),
      apiToken: API_TOKEN,
      sender,
      senderResolver: { resolve: async () => ({ sender, from: 'support@example.test' }) },
      keyring: KEYRING,
      mailDomain: 'mail.example.test',
      supportAddress: 'support@example.test',
      agents: { store: agentStore, providers, mailboxStore },
      webhooks: {
        store: createWebhookEndpointStore(database, Buffer.alloc(32, 3)),
        queue: { async enqueue() {} },
      },
      assistants: { store: createAssistantStore(database) },
      savedReplies: { store: createSavedReplyStore(database), mailboxStore },
      webauthn: {
        db: database,
        store: webAuthnStore,
        agentStore,
        providers,
        keyring: KEYRING,
        rp: { rpId: 'inbox.example.test', expectedOrigin: 'https://inbox.example.test' },
        rpName: 'Helpthread',
        sender,
        mailDomain: 'mail.example.test',
        supportAddress: 'support@example.test',
      },
      ...(options.configured === false
        ? {}
        : {
            modules: {
              db: database,
              connections,
              license: createModuleLicenseStore(database, LICENSE_KEY),
              stepUp: { store: { consumeStepUpToken }, keyring: KEYRING },
              checkVercelConnection,
            },
          }),
    })

    const passwordHash = await hashPassword(PASSWORD)
    async function createAgent(email: string, role: 'admin' | 'agent'): Promise<string> {
      const created = await agentStore.createAgent({
        name: email,
        email,
        role,
        status: 'active',
        passwordHash,
      })
      if (!created.ok) throw new Error('expected ok')
      return created.agent.id
    }
    const admin = await createAgent('admin@example.test', 'admin')

    async function call(method: string, path: string, body?: unknown, agentId: string = admin) {
      const res = await api(
        new Request(`https://x.example.test/api/v1${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${API_TOKEN}`,
            'X-Helpthread-Agent-Id': agentId,
            'Content-Type': 'application/json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
      const text = await res.text()
      return { status: res.status, text, json: text === '' ? null : JSON.parse(text) }
    }
    async function stepUp(operation?: string, agentId: string = admin): Promise<string> {
      const res = await call(
        'POST',
        '/auth/step-up/password',
        { password: PASSWORD, operation },
        agentId,
      )
      expect(res.status).toBe(200)
      return res.json.stepUpToken
    }
    const events = () =>
      database.query<{ action: string; agent_id: string; detail: unknown }>(
        'SELECT action, agent_id, detail FROM module_admin_events ORDER BY at',
      )

    return {
      db: database,
      admin,
      connections,
      consumeStepUpToken,
      checkVercelConnection,
      createAgent,
      call,
      stepUp,
      events,
    }
  }

  it('connects, replaces and disconnects hosting, returning only a fingerprint', async () => {
    const t = await setup()
    expect((await t.call('GET', '/modules/setup')).json).toEqual({
      available: true,
      hosting: null,
      license: null,
    })

    const first = await t.call('PUT', '/modules/hosting', {
      ...HOSTING,
      stepUpToken: await t.stepUp('modules.hosting.connect'),
    })
    expect(first.status).toBe(200)
    expect(first.json.hosting).toMatchObject({ provider: 'vercel', teamId: 'team_abc123' })
    expect(first.text).not.toContain('SECRET')
    expect(t.checkVercelConnection).toHaveBeenCalledWith(HOSTING)

    const second = await t.call('PUT', '/modules/hosting', {
      teamId: 'team_other',
      token: 'vercel-token-SECRET-two',
      stepUpToken: await t.stepUp('modules.hosting.connect'),
    })
    expect(second.json.hosting.teamId).toBe('team_other')
    expect(second.json.hosting.tokenFingerprint).not.toBe(first.json.hosting.tokenFingerprint)
    const active = await t.connections.getActive()
    expect(await t.connections.getToken(active?.id as string)).toBe('vercel-token-SECRET-two')
    expect((await t.call('GET', '/modules/setup')).json.hosting).toEqual(second.json.hosting)

    const stepUpToken = await t.stepUp('modules.hosting.disconnect')
    expect((await t.call('DELETE', '/modules/hosting', { stepUpToken })).status).toBe(204)
    expect((await t.call('GET', '/modules/setup')).json.hosting).toBeNull()

    const events = await t.events()
    expect(events.map((e) => e.action)).toEqual([
      'hosting_connected',
      'hosting_connected',
      'hosting_disconnected',
    ])
    expect(events.every((e) => e.agent_id === t.admin)).toBe(true)
    expect(JSON.stringify(events)).not.toContain('SECRET')
  })

  it('keeps the current connection when Vercel refuses the new token or cannot be reached', async () => {
    const t = await setup()
    await t.call('PUT', '/modules/hosting', {
      ...HOSTING,
      stepUpToken: await t.stepUp('modules.hosting.connect'),
    })
    const replacement = {
      teamId: 'team_other',
      token: 'bad',
      stepUpToken: await t.stepUp('modules.hosting.connect'),
    }

    t.checkVercelConnection.mockResolvedValueOnce('rejected')
    const rejected = await t.call('PUT', '/modules/hosting', replacement)
    expect([rejected.status, rejected.json.error.code]).toEqual([400, 'hosting_rejected'])
    t.checkVercelConnection.mockResolvedValueOnce('unreachable')
    const unreachable = await t.call('PUT', '/modules/hosting', replacement)
    expect([unreachable.status, unreachable.json.error.code]).toEqual([502, 'hosting_unreachable'])
    expect((await t.connections.getActive())?.teamId).toBe('team_abc123')

    // Neither failure spent the confirmation, so a retry needs no new one.
    expect((await t.call('PUT', '/modules/hosting', replacement)).status).toBe(200)
  })

  it('does not connect for an admin who lost the role while Vercel was being asked', async () => {
    const t = await setup()
    t.checkVercelConnection.mockImplementationOnce(async () => {
      await t.db.query("UPDATE agents SET role = 'agent' WHERE id = $1", [t.admin])
      return 'ok'
    })
    const res = await t.call('PUT', '/modules/hosting', {
      ...HOSTING,
      stepUpToken: await t.stepUp('modules.hosting.connect'),
    })
    expect(res.status).toBe(403)
    expect(await t.connections.getActive()).toBeNull()
    expect(await t.events()).toEqual([])
  })

  it('makes no other change for an admin who lost the role after confirming it', async () => {
    const t = await setup()
    await t.call('PUT', '/modules/hosting', {
      ...HOSTING,
      stepUpToken: await t.stepUp('modules.hosting.connect'),
    })
    await t.call('PUT', '/modules/license', {
      licenseKey: LICENSE,
      stepUpToken: await t.stepUp('modules.license.set'),
    })
    const before = await t.call('GET', '/modules/setup')

    for (const [method, path, operation] of [
      ['DELETE', '/modules/hosting', 'modules.hosting.disconnect'],
      ['PUT', '/modules/license', 'modules.license.set'],
      ['DELETE', '/modules/license', 'modules.license.remove'],
    ] as const) {
      const stepUpToken = await t.stepUp(operation)
      t.consumeStepUpToken.mockImplementationOnce(async () => {
        await t.db.query("UPDATE agents SET role = 'agent' WHERE id = $1", [t.admin])
        return true
      })
      const res = await t.call(method, path, { licenseKey: 'htl_SECRET_another_one', stepUpToken })
      expect([method, path, res.status]).toEqual([method, path, 403])
      await t.db.query("UPDATE agents SET role = 'admin' WHERE id = $1", [t.admin])
    }
    expect((await t.call('GET', '/modules/setup')).json).toEqual(before.json)
    expect(await t.events()).toHaveLength(2)
  })

  it('refuses to delete the Agent who connected hosting, even after disconnecting', async () => {
    const t = await setup()
    const other = await t.createAgent('other@example.test', 'admin')
    await t.call('PUT', '/modules/hosting', {
      ...HOSTING,
      stepUpToken: await t.stepUp('modules.hosting.connect'),
    })
    await t.call('DELETE', '/modules/hosting', {
      stepUpToken: await t.stepUp('modules.hosting.disconnect'),
    })
    const res = await t.call('DELETE', `/agents/${t.admin}`, undefined, other)
    expect([res.status, res.json.error.code]).toEqual([409, 'conflict'])
    expect((await t.call('DELETE', `/agents/${other}`)).status).toBe(204)
  })

  it('stores, replaces and removes the license key, returning only its last four', async () => {
    const t = await setup()
    const set = async (licenseKey: string) =>
      t.call('PUT', '/modules/license', {
        licenseKey,
        stepUpToken: await t.stepUp('modules.license.set'),
      })

    await set('htl_SECRET_older_license')
    const res = await set(LICENSE)
    expect(res.status).toBe(200)
    expect(res.json.license.lastFour).toBe('x7Qp')
    expect(res.text).not.toContain('SECRET')
    const decryptor = createModuleLicenseDecryptor(t.db, LICENSE_KEY)
    expect(await decryptor.decryptForCatalogClient()).toBe(LICENSE)
    expect((await t.call('GET', '/modules/setup')).json.license).toEqual(res.json.license)

    const remove = async () =>
      t.call('DELETE', '/modules/license', {
        stepUpToken: await t.stepUp('modules.license.remove'),
      })
    expect((await remove()).status).toBe(204)
    expect((await remove()).status).toBe(204)
    expect((await t.call('GET', '/modules/setup')).json.license).toBeNull()

    const events = await t.events()
    // The second removal changed nothing, so it is not recorded.
    expect(events.map((e) => e.action)).toEqual(['license_set', 'license_set', 'license_removed'])
    expect(JSON.stringify(events)).not.toContain('SECRET')
  })

  it('refuses a change without a fresh step-up for that change by that admin', async () => {
    const t = await setup()
    const other = await t.createAgent('other@example.test', 'admin')
    const put = (stepUpToken?: string) =>
      t.call('PUT', '/modules/license', { licenseKey: LICENSE, stepUpToken })

    const used = await t.stepUp('modules.license.set')
    expect((await put(used)).status).toBe(200)

    for (const token of [
      undefined,
      'htsu.nonsense',
      used,
      await t.stepUp(),
      await t.stepUp('modules.license.remove'),
      await t.stepUp('modules.license.set', other),
    ]) {
      const res = await put(token)
      expect([res.status, res.json.error.code]).toEqual([401, 'step_up_required'])
    }
    expect(await t.events()).toHaveLength(1)
  })

  it('does not let a module step-up be spent on adding a passkey', async () => {
    const t = await setup()
    const stepUpToken = await t.stepUp('modules.license.set')
    const res = await t.call('POST', '/auth/webauthn/registration/options', { stepUpToken })
    expect(res.status).toBe(401)
  })

  it('is admin only', async () => {
    const t = await setup()
    const agent = await t.createAgent('agent@example.test', 'agent')
    for (const [method, path] of [
      ['GET', '/modules/setup'],
      ['PUT', '/modules/hosting'],
      ['DELETE', '/modules/hosting'],
      ['PUT', '/modules/license'],
      ['DELETE', '/modules/license'],
    ]) {
      const body = method === 'GET' ? undefined : {}
      expect((await t.call(method, path, body, agent)).status).toBe(403)
      const unknown = '00000000-0000-4000-8000-000000000000'
      expect((await t.call(method, path, body, unknown)).status).toBe(401)
    }
  })

  it('validates its input before asking Vercel anything', async () => {
    const t = await setup()
    const hosting = await t.stepUp('modules.hosting.connect')
    for (const body of [
      {},
      { ...HOSTING, teamId: 'my-team-slug' },
      { ...HOSTING, teamId: 'team_a/../b' },
      { ...HOSTING, token: 'has a space' },
      { ...HOSTING, token: '' },
    ]) {
      const res = await t.call('PUT', '/modules/hosting', { ...body, stepUpToken: hosting })
      expect([res.status, res.json.error.code]).toEqual([400, 'validation_failed'])
    }
    expect(t.checkVercelConnection).not.toHaveBeenCalled()

    const license = await t.stepUp('modules.license.set')
    for (const licenseKey of [undefined, 'short', 'x'.repeat(501)]) {
      const res = await t.call('PUT', '/modules/license', { licenseKey, stepUpToken: license })
      expect(res.status).toBe(400)
    }
  })

  it('reports itself unavailable, and has no other routes, when not configured', async () => {
    const t = await setup({ configured: false })
    expect((await t.call('GET', '/modules/setup')).json).toEqual({
      available: false,
      hosting: null,
      license: null,
    })
    expect((await t.call('PUT', '/modules/hosting', {})).status).toBe(404)
  })
})
