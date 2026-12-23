'use client'

/** `/manage/modules/installs/{id}`: one install, every step it has been through, and removing it. */

import { useRouter } from 'next/navigation'
import { useEffect, useState } from 'react'
import type { ModuleInstall, ModuleInstallEvent } from '../lib/api-types'
import { relativeTime } from '../lib/format'
import { removeModule } from '../lib/module-actions'
import { failureText, INSTALL_STATUS, stepText } from '../lib/module-text'
import { Button } from './ds/core/Button'
import { StatusPill } from './ds/core/StatusPill'
import { CARD, ConfirmWithPassword, ModulesPage, Text } from './ModuleFormParts'
import { useToast } from './Toaster'

/** The install moves on an every-minute job, so checking more often than this shows nothing new. */
const REFRESH_MS = 10_000

const REMOVE_LABEL = {
  installing: 'Cancel install',
  active: 'Remove module',
  failed: 'Clear up',
  removed: '',
}

export function ModuleInstallDetailScreen({
  name,
  latestVersion,
  install,
  events,
  agentNames,
}: {
  name: string
  latestVersion: string | null
  install: ModuleInstall
  events: ModuleInstallEvent[]
  agentNames: Record<string, string>
}) {
  const router = useRouter()
  const showToast = useToast()
  const [confirming, setConfirming] = useState(false)
  // The install only says "removing" once the background job picks the request up.
  const [requested, setRequested] = useState(false)
  const shown = requested && install.status !== 'removed' ? 'removing' : install.status
  const status = INSTALL_STATUS[shown]
  const moving =
    shown === 'installing' ||
    shown === 'removing' ||
    (shown === 'failed' && install.step === 'cleanup_pending')

  useEffect(() => {
    if (!moving) return
    const timer = setInterval(() => router.refresh(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [moving, router])

  const removeLabel = shown === 'removing' ? 'Try removing again' : REMOVE_LABEL[shown]

  return (
    <ModulesPage back={{ href: '/manage/modules', label: 'Modules' }} title={name}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <StatusPill status={status.pill} label={status.label} />
        <Text>Version {install.version}</Text>
      </div>

      {shown === 'failed' && (
        <Text tone="critical">
          {failureText(install.failureReason)}{' '}
          {install.step === 'cleanup_pending'
            ? 'Helpthread is still turning off its access.'
            : 'It receives nothing from Helpthread.'}{' '}
          Clear it up to delete its Vercel project, then install it again.
        </Text>
      )}
      {shown === 'active' && latestVersion !== null && latestVersion !== install.version && (
        <Text>
          Version {latestVersion} is available. To update, remove this version and install the new
          one. You will need to enter its settings again.
        </Text>
      )}
      {install.projectLeftBehind && (
        <Text tone="critical">
          Helpthread could not make sure its Vercel project is gone. Look in Vercel for one named
          ht-module-{install.module}-{install.id.slice(0, 8)}. If it was created when this install
          started, delete it there.
        </Text>
      )}

      <section style={CARD}>
        <h2 style={{ margin: '0 0 10px', fontSize: 13.5, fontWeight: 700 }}>Log</h2>
        <ol style={{ margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 8 }}>
          {events.map((event) => (
            <li
              key={`${event.at}-${event.step}`}
              style={{ display: 'flex', gap: 12, fontSize: 13, color: 'var(--ht-ink)' }}
            >
              <span style={{ flex: 1 }}>
                {stepText(event.step)}
                {event.agentId !== null && ` by ${agentNames[event.agentId] ?? 'an Agent'}`}
              </span>
              <time
                dateTime={event.at}
                title={event.at}
                suppressHydrationWarning
                style={{ fontSize: 12, color: 'var(--ht-ink-dim)', whiteSpace: 'nowrap' }}
              >
                {relativeTime(event.at)}
              </time>
            </li>
          ))}
        </ol>
      </section>

      {shown !== 'removed' &&
        (confirming ? (
          <section style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <Text>
              This turns off the module&rsquo;s access and permanently deletes its Vercel project,
              including its settings and logs. Your conversations stay as they are. If Helpthread
              can&rsquo;t delete the project, this page will say so.
            </Text>
            <ConfirmWithPassword
              id="remove-password"
              action={removeLabel}
              pendingLabel="Removing…"
              destructive
              onConfirm={(password) => removeModule(password, install.id)}
              onDone={() => {
                setConfirming(false)
                setRequested(true)
                showToast({ title: 'Removing', detail: 'This can take a minute.' })
                router.refresh()
              }}
              onCancel={() => setConfirming(false)}
            />
          </section>
        ) : (
          <div>
            <Button variant="destructive" onClick={() => setConfirming(true)}>
              {removeLabel}
            </Button>
          </div>
        ))}
    </ModulesPage>
  )
}
