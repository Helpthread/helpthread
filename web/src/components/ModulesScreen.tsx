'use client'

/**
 * `/manage/modules` (specs/ui/admin-ia.md §2): what is installed, and a
 * searchable directory of what the marketplace offers.
 */

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState } from 'react'
import type { CatalogModule, ModuleInstall, ModuleSetup } from '../lib/api-types'
import { failureText, INSTALL_STATUS, stepText } from '../lib/module-text'
import { Button } from './ds/core/Button'
import { EmptyState } from './ds/core/EmptyState'
import { StatusPill } from './ds/core/StatusPill'
import { TextInput } from './ds/core/TextInput'
import { CARD, ModulesPage, Text } from './ModuleFormParts'

const SECTION_HEADING = { margin: '8px 0 0', fontSize: 13.5, fontWeight: 700 }
const LINK = { color: 'var(--ht-accent)' }
const NAME = { fontSize: 13.5, fontWeight: 700, color: 'var(--ht-ink)' }

function InstalledRow({
  install,
  name,
  latestVersion,
}: {
  install: ModuleInstall
  name: string
  latestVersion: string | null
}) {
  const status = INSTALL_STATUS[install.status]
  let detail = `Version ${install.version}`
  if (install.status === 'installing') detail = `${stepText(install.step)}…`
  if (install.status === 'failed') detail = failureText(install.failureReason)
  if (install.status === 'active' && latestVersion !== null && latestVersion !== install.version) {
    detail += `. Version ${latestVersion} is available`
  }
  return (
    <Link
      href={`/manage/modules/installs/${install.id}`}
      style={{ ...CARD, display: 'flex', alignItems: 'center', gap: 12, textDecoration: 'none' }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={NAME}>{name}</div>
        <Text>{detail}</Text>
      </div>
      <StatusPill status={status.pill} label={status.label} />
    </Link>
  )
}

function DirectoryRow({
  module,
  installed,
  cleaningUp,
  ready,
}: {
  module: CatalogModule
  installed: boolean
  cleaningUp: boolean
  ready: boolean
}) {
  const router = useRouter()
  const price =
    module.priceUsd === null
      ? null
      : `$${module.priceUsd}${module.billingInterval === null ? '' : ` a ${module.billingInterval}`}`
  return (
    <div style={{ ...CARD, display: 'flex', alignItems: 'center', gap: 16 }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={NAME}>{module.name}</div>
        <Text>{module.summary}</Text>
        <div
          style={{
            marginTop: 6,
            display: 'flex',
            gap: 12,
            flexWrap: 'wrap',
            fontSize: 12,
            color: 'var(--ht-ink-dim)',
          }}
        >
          {module.category !== null && <span>{module.category}</span>}
          {price !== null && <span>{price}</span>}
          {module.docsUrl !== null && (
            <a href={module.docsUrl} target="_blank" rel="noreferrer" style={LINK}>
              Documentation
            </a>
          )}
          {module.changelogUrl !== null && module.latestVersion !== null && (
            <a href={module.changelogUrl} target="_blank" rel="noreferrer" style={LINK}>
              Changelog
            </a>
          )}
        </div>
      </div>
      {installed ? (
        <span style={{ fontSize: 12.5, color: 'var(--ht-ink-dim)' }}>Installed</span>
      ) : cleaningUp ? (
        <span style={{ fontSize: 12.5, color: 'var(--ht-ink-dim)' }}>
          Turning off a failed install
        </span>
      ) : module.latestVersion === null ? (
        <span style={{ fontSize: 12.5, color: 'var(--ht-ink-dim)' }}>Not released yet</span>
      ) : (
        <Button
          variant="outline"
          disabled={!ready}
          style={ready ? undefined : { opacity: 0.5 }}
          title={ready ? undefined : 'Connect Vercel and add a license key first'}
          onClick={() =>
            router.push(`/manage/modules/install/${module.slug}/${module.latestVersion}`)
          }
        >
          Install
        </Button>
      )}
    </div>
  )
}

export function ModulesScreen({
  setup,
  installs,
  catalog,
}: {
  setup: ModuleSetup
  installs: ModuleInstall[]
  /** `null` when the marketplace couldn't be reached. What is installed still shows. */
  catalog: CatalogModule[] | null
}) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')

  if (!setup.available) {
    return (
      <ModulesPage back={{ href: '/inbox/open', label: 'Inbox' }} title="Modules" width={720}>
        <Text>
          This helpdesk isn&rsquo;t set up to install modules yet. Whoever runs its deployment needs
          to add <code>HELPTHREAD_VERCEL_TOKEN_ENC_KEY</code> and{' '}
          <code>HELPTHREAD_MODULE_LICENSE_ENC_KEY</code>, then redeploy.{' '}
          <a
            href="https://github.com/Helpthread/helpthread/blob/main/docs/modules/hosting-and-license.md"
            target="_blank"
            rel="noreferrer"
            style={LINK}
          >
            Read how
          </a>
        </Text>
      </ModulesPage>
    )
  }

  const current = installs.filter(
    (install) => install.status !== 'removed' || install.projectLeftBehind,
  )
  const occupied = new Set(
    installs
      .filter((install) => install.status === 'installing' || install.status === 'active')
      .map((install) => install.module),
  )
  // The engine refuses a new install until a failed one's access is off. One that is `removing`
  // may already be there and only waiting on Vercel, so that one still offers Install.
  const cleaningUp = new Set(
    installs
      .filter((install) => install.status === 'failed' && install.step === 'cleanup_pending')
      .map((install) => install.module),
  )
  const ready = setup.hosting !== null && setup.license !== null
  const categories = [...new Set((catalog ?? []).flatMap((m) => m.category ?? []))].sort()
  const needle = query.trim().toLowerCase()
  const shown = (catalog ?? []).filter(
    (m) =>
      (category === '' || m.category === category) &&
      `${m.name} ${m.summary}`.toLowerCase().includes(needle),
  )

  return (
    <ModulesPage back={{ href: '/inbox/open', label: 'Inbox' }} title="Modules" width={720}>
      <div style={{ ...CARD, display: 'flex', alignItems: 'center', gap: 16 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Text>
            {setup.hosting === null ? 'No Vercel team connected' : `Vercel ${setup.hosting.teamId}`}
          </Text>
          <Text>
            {setup.license === null
              ? 'No license key'
              : `License key ending ${setup.license.lastFour}`}
          </Text>
        </div>
        <Link href="/manage/modules/connect" style={{ ...LINK, fontSize: 13, fontWeight: 600 }}>
          {ready ? 'Change' : 'Set up'}
        </Link>
      </div>

      <h2 style={SECTION_HEADING}>Installed</h2>
      {current.length === 0 ? (
        <Text>
          Nothing installed yet.{' '}
          {ready ? 'Pick one below.' : 'Set up Vercel and a license key first.'}
        </Text>
      ) : (
        current.map((install) => {
          const entry = catalog?.find((m) => m.slug === install.module)
          return (
            <InstalledRow
              key={install.id}
              install={install}
              name={entry?.name ?? install.module}
              latestVersion={entry?.latestVersion ?? null}
            />
          )
        })
      )}

      <h2 style={SECTION_HEADING}>Directory</h2>
      {catalog === null ? (
        <Text tone="critical">
          Could not reach the marketplace. Modules you already have keep running. Reload to try
          again.
        </Text>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 8 }}>
            <label htmlFor="module-search" style={{ flex: 1 }}>
              <TextInput
                id="module-search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Search modules"
              />
            </label>
            <select
              aria-label="Category"
              value={category}
              onChange={(event) => setCategory(event.target.value)}
              style={{
                fontFamily: 'var(--ht-sans)',
                fontSize: 12.5,
                color: 'var(--ht-ink)',
                background: 'var(--ht-bg)',
                border: '1px solid var(--ht-divider)',
                borderRadius: 'var(--ht-radius-sm)',
                padding: '6px 10px',
              }}
            >
              <option value="">All categories</option>
              {categories.map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </div>
          {shown.length === 0 ? (
            <EmptyState title="No modules match" />
          ) : (
            shown.map((module) => (
              <DirectoryRow
                key={module.slug}
                module={module}
                installed={occupied.has(module.slug)}
                cleaningUp={cleaningUp.has(module.slug)}
                ready={ready}
              />
            ))
          )}
        </>
      )}
    </ModulesPage>
  )
}
