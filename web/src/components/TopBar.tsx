'use client'

/**
 * The app shell's top bar — the accent-filled surface, the design system's
 * ONE colored surface. The wordmark and folder rail are the persistent
 * anchors; everything on the right (Manage, Notifications, the Agent
 * avatar) is a dropdown menu, and only one is open at a time.
 *
 * The bell keeps its own list up to date: see `NotificationsBell`.
 *
 * ## The three-scope rule (HT-54 fidelity correction, the maintainer's 2026-07-18
 * admin-IA review)
 *
 * `Manage ▾` is the **global-admin scope's** entry point — admins only, the
 * whole trigger, not just its entries (a non-admin reaches per-mailbox
 * settings via the folder rail's gear icon instead). It carries Settings,
 * Team (Agents), and Mailboxes (HT-101: the connected-mailbox LIST —
 * per-mailbox connection settings are Mailbox-scoped instead, the folder
 * rail's gear, never here — specs/ui/admin-ia.md §1). Keyboard shortcuts
 * lives under Settings now (`SettingsScreen`), not here. The avatar menu is
 * **personal scope, and personal scope only** — Your Profile and Log out,
 * nothing else, ever. Team management is global admin scope and belongs
 * under `Manage ▾`, never here.
 */

import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { useEffect, useState, useTransition } from 'react'
import type { NotificationFeed, SelfAgent } from '../lib/api-types'
import { logoutAction } from '../lib/auth-actions'
import { initialsFromName } from '../lib/format'
import { Avatar } from './ds/core/Avatar'
import { DropdownMenu } from './ds/core/DropdownMenu'
import { MenuItem } from './ds/core/MenuItem'
import { NotificationsBell } from './NotificationsBell'
import { useToast } from './Toaster'

type MenuKey = 'manage' | 'notifications' | 'avatar'

function ChevronDownIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true" style={{ opacity: 0.85 }}>
      <polyline
        points="6 9 12 15 18 9"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function TopBar({
  notifications,
  me,
}: {
  notifications: NotificationFeed
  /** The signed-in Agent (`getMe()`, HT-54), or `null` on public routes / a momentary session hiccup — see `app/layout.tsx`. */
  me: SelfAgent | null
}) {
  const pathname = usePathname()
  const router = useRouter()
  const showToast = useToast()
  const [openMenu, setOpenMenu] = useState<MenuKey | null>(null)
  const [, startLogoutTransition] = useTransition()

  useEffect(() => {
    if (openMenu === null) return
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOpenMenu(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [openMenu])

  function toggle(key: MenuKey): void {
    setOpenMenu((current) => (current === key ? null : key))
  }

  function stubToast(feature: string): void {
    showToast({
      title: `${feature} isn't wired yet`,
      detail: "Designed for v1 — the endpoint is spec'd, not wired.",
    })
  }

  const mailboxActive = pathname.startsWith('/inbox') || pathname.startsWith('/conversations')

  return (
    <header
      style={{
        background: 'var(--ht-header-bg)',
        color: 'var(--ht-header-fg)',
        padding: '10px 18px',
        display: 'flex',
        alignItems: 'center',
        gap: 6,
      }}
    >
      <Link
        href="/dashboard"
        style={{
          fontFamily: "var(--ht-serif, 'Source Serif 4', serif)",
          fontSize: 18,
          fontWeight: 600,
          letterSpacing: '0.01em',
          color: 'inherit',
          textDecoration: 'none',
        }}
      >
        helpthread<span style={{ opacity: 0.55 }}>.</span>
      </Link>

      <span
        aria-hidden="true"
        style={{
          width: 1,
          height: 18,
          background: 'var(--ht-header-fg)',
          opacity: 0.25,
        }}
      />

      <button
        type="button"
        onClick={() => router.push('/inbox/open')}
        style={{
          border: 'none',
          cursor: 'pointer',
          fontSize: 13,
          fontWeight: 600,
          color: 'inherit',
          padding: '6px 12px',
          borderRadius: 'var(--ht-radius-md)',
          background: mailboxActive
            ? 'color-mix(in oklab, var(--ht-header-fg) 16%, transparent)'
            : 'none',
        }}
      >
        Mailbox
      </button>

      {me?.role === 'admin' && (
        <div style={{ position: 'relative' }}>
          <button
            type="button"
            onClick={() => toggle('manage')}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              border: 'none',
              cursor: 'pointer',
              fontSize: 13,
              fontWeight: 600,
              color: 'inherit',
              padding: '6px 10px',
              borderRadius: 'var(--ht-radius-md)',
              background:
                openMenu === 'manage'
                  ? 'color-mix(in oklab, var(--ht-header-fg) 16%, transparent)'
                  : 'none',
            }}
          >
            Manage
            <ChevronDownIcon />
          </button>
          <DropdownMenu open={openMenu === 'manage'} onClose={() => setOpenMenu(null)}>
            <MenuItem
              onClick={() => {
                setOpenMenu(null)
                router.push('/settings')
              }}
            >
              Settings
            </MenuItem>
            <MenuItem
              onClick={() => {
                setOpenMenu(null)
                router.push('/manage/agents')
              }}
            >
              Team
            </MenuItem>
            <MenuItem
              onClick={() => {
                setOpenMenu(null)
                router.push('/manage/mailboxes')
              }}
            >
              Mailboxes
            </MenuItem>
          </DropdownMenu>
        </div>
      )}

      <span style={{ flex: 1 }} />

      <NotificationsBell
        initial={notifications}
        signedIn={me !== null}
        open={openMenu === 'notifications'}
        onToggle={() => toggle('notifications')}
        onClose={() => setOpenMenu(null)}
      />

      <div style={{ position: 'relative' }}>
        <button
          type="button"
          onClick={() => toggle('avatar')}
          style={{
            border: 'none',
            background: 'none',
            padding: 0,
            display: 'flex',
            cursor: 'pointer',
          }}
        >
          {me !== null ? (
            <Avatar email={me.email} initials={initialsFromName(me.name)} size={28} />
          ) : (
            <Avatar agent size={28} />
          )}
        </button>
        <DropdownMenu open={openMenu === 'avatar'} onClose={() => setOpenMenu(null)} align="right">
          {me !== null && (
            <div style={{ padding: '4px 8px 8px' }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--ht-ink)' }}>
                {me.name}
              </div>
              <div
                style={{
                  marginTop: 1,
                  fontSize: 11.5,
                  color: 'var(--ht-ink-dim)',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {me.email}
              </div>
            </div>
          )}
          <MenuItem
            onClick={() => {
              setOpenMenu(null)
              if (me !== null) {
                router.push(`/manage/agents/${me.id}`)
              } else {
                stubToast('Your profile')
              }
            }}
          >
            Your profile
          </MenuItem>
          <div style={{ height: 1, background: 'var(--ht-divider)', margin: '4px 2px' }} />
          <MenuItem
            destructive
            onClick={() => {
              setOpenMenu(null)
              // logoutAction clears the session cookie and redirects to
              // /login server-side (HT-51) — nothing left to do here.
              startLogoutTransition(async () => {
                await logoutAction()
              })
            }}
          >
            Log out
          </MenuItem>
        </DropdownMenu>
      </div>
    </header>
  )
}
