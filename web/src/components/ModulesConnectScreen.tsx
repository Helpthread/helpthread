'use client'

/** `/manage/modules/connect`: the Vercel team modules run in, and the marketplace license key. Neither credential is ever shown again once saved. */

import { useRouter } from 'next/navigation'
import type { ReactNode } from 'react'
import { useState } from 'react'
import type { ModuleSetup } from '../lib/api-types'
import {
  connectHosting,
  disconnectHosting,
  type ModuleActionResult,
  removeLicense,
  saveLicense,
} from '../lib/module-actions'
import { Button } from './ds/core/Button'
import { CARD, ConfirmWithPassword, Field, ModulesPage, Text } from './ModuleFormParts'
import { useToast } from './Toaster'

/** One credential: what is connected with ways to replace or remove it, or the form to add it. */
function Credential({
  id,
  title,
  current,
  removeLabel,
  removeNote,
  onRemove,
  form,
}: {
  id: string
  title: string
  current: string | null
  removeLabel: string
  removeNote: string
  onRemove: (password: string) => Promise<ModuleActionResult>
  form: (close: () => void) => ReactNode
}) {
  const router = useRouter()
  const showToast = useToast()
  const [mode, setMode] = useState<'view' | 'replace' | 'remove'>('view')
  const close = () => setMode('view')
  return (
    <section style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <h2 style={{ margin: 0, fontSize: 13.5, fontWeight: 700 }}>{title}</h2>
      {current !== null && <Text>{current}</Text>}
      {(current === null || mode === 'replace') && form(close)}
      {current !== null && mode === 'view' && (
        <div style={{ display: 'flex', gap: 8 }}>
          <Button variant="outline" onClick={() => setMode('replace')}>
            Replace
          </Button>
          <Button variant="destructive" onClick={() => setMode('remove')}>
            {removeLabel}
          </Button>
        </div>
      )}
      {current !== null && mode === 'remove' && (
        <>
          <Text>{removeNote}</Text>
          <ConfirmWithPassword
            id={`${id}-remove-password`}
            action={removeLabel}
            pendingLabel="Removing…"
            destructive
            onConfirm={onRemove}
            onDone={() => {
              close()
              showToast({ title: `${title} removed` })
              router.refresh()
            }}
            onCancel={close}
          />
        </>
      )}
    </section>
  )
}

function HostingForm({ onSaved, onCancel }: { onSaved: () => void; onCancel?: () => void }) {
  const [teamId, setTeamId] = useState('')
  const [token, setToken] = useState('')
  return (
    <>
      <Text>
        <strong style={{ color: 'var(--ht-ink)' }}>
          A Vercel token can do anything its owner can do in that team,
        </strong>{' '}
        including deleting projects and reading their settings. Create a separate Vercel team just
        for your modules, and a token limited to that team.
      </Text>
      <Field
        id="vercel-team"
        label="Vercel team ID"
        hint='In Vercel, under the team’s Settings → General. It starts with "team_".'
        value={teamId}
        onChange={setTeamId}
      />
      <Field id="vercel-token" label="Vercel token" secret value={token} onChange={setToken} />
      <ConfirmWithPassword
        id="hosting-password"
        action="Connect Vercel"
        pendingLabel="Checking with Vercel…"
        ready={teamId.trim() !== '' && token.trim() !== ''}
        onConfirm={(password) => connectHosting(password, { teamId, token })}
        onDone={onSaved}
        onCancel={onCancel}
      />
    </>
  )
}

function LicenseForm({ onSaved, onCancel }: { onSaved: () => void; onCancel?: () => void }) {
  const [licenseKey, setLicenseKey] = useState('')
  return (
    <>
      <Field
        id="license-key"
        label="License key"
        hint="From your Helpthread marketplace account. It is checked when you install a module."
        secret
        value={licenseKey}
        onChange={setLicenseKey}
      />
      <ConfirmWithPassword
        id="license-password"
        action="Save license key"
        pendingLabel="Saving…"
        ready={licenseKey.trim() !== ''}
        onConfirm={(password) => saveLicense(password, licenseKey)}
        onDone={onSaved}
        onCancel={onCancel}
      />
    </>
  )
}

export function ModulesConnectScreen({ setup }: { setup: ModuleSetup }) {
  const router = useRouter()
  const showToast = useToast()
  const saved = (title: string, close: () => void) => () => {
    close()
    showToast({ title })
    router.refresh()
  }
  return (
    <ModulesPage back={{ href: '/manage/modules', label: 'Modules' }} title="Set up modules">
      <Text>
        Helpthread installs modules into your own Vercel team. Both of these are encrypted and never
        shown again.
      </Text>
      <Credential
        id="hosting"
        title="Vercel"
        current={
          setup.hosting === null
            ? null
            : `Connected to ${setup.hosting.teamId} since ${setup.hosting.connectedAt.slice(0, 10)}.`
        }
        removeLabel="Disconnect"
        removeNote="Modules you already have keep running, but Helpthread can no longer install modules or delete their projects. Delete the token in Vercel too."
        onRemove={disconnectHosting}
        form={(close) => (
          <HostingForm
            onSaved={saved('Vercel connected', close)}
            onCancel={setup.hosting === null ? undefined : close}
          />
        )}
      />
      <Credential
        id="license"
        title="License key"
        current={setup.license === null ? null : `Key ending ${setup.license.lastFour}.`}
        removeLabel="Remove key"
        removeNote="Modules you already have keep running, but you can’t install more."
        onRemove={removeLicense}
        form={(close) => (
          <LicenseForm
            onSaved={saved('License key saved', close)}
            onCancel={setup.license === null ? undefined : close}
          />
        )}
      />
    </ModulesPage>
  )
}
