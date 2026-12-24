'use client'

/**
 * The top bar's bell: what happened in the signed-in Agent's conversations,
 * and how much of it is new (specs/api/agent-inbox-v1.md §4i).
 *
 * The first list comes from the server with the page. After that the bell
 * asks again every minute while the tab is visible, and whenever it is opened
 * or the Agent comes back to the tab. Opening it marks what it shows as read;
 * those rows keep their dot until it closes, so the Agent can see which were
 * new.
 */

import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { markNotificationsSeenAction } from '../lib/actions'
import type { Notification, NotificationFeed } from '../lib/api-types'
import { initialsFromName, nameFromEmail, relativeTime } from '../lib/format'
import { Avatar } from './ds/core/Avatar'
import { DropdownMenu } from './ds/core/DropdownMenu'
import { EmptyState } from './ds/core/EmptyState'
import { IconButton } from './ds/core/IconButton'

const POLL_INTERVAL_MS = 60_000

function BellIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12 22c1.1 0 2-.9 2-2h-4c0 1.1.89 2 2 2zm6-6v-5c0-3.07-1.64-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5s-1.5.67-1.5 1.5v.68C7.63 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z"
      />
    </svg>
  )
}

/** What happened, in words. */
function headline({ kind, actorName, conversation }: Notification): string {
  if (kind === 'customer_message') return `${nameFromEmail(conversation.customerEmail)} wrote`
  if (kind === 'note') return `${actorName ?? 'Someone'} added a note`
  return `${actorName ?? 'Someone'} assigned you a conversation`
}

function NotificationRow({
  notification,
  onNavigate,
}: {
  notification: Notification
  onNavigate: () => void
}) {
  const { kind, actorName, conversation, unread, at } = notification
  return (
    <button
      type="button"
      onClick={onNavigate}
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 10,
        width: '100%',
        boxSizing: 'border-box',
        textAlign: 'left',
        border: 'none',
        background: 'none',
        padding: '8px 8px',
        borderRadius: 'var(--ht-radius-sm)',
        cursor: 'pointer',
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = 'var(--ht-surface-2)'
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = 'transparent'
      }}
    >
      {kind === 'customer_message' || actorName === null ? (
        <Avatar email={conversation.customerEmail} size={28} />
      ) : (
        <Avatar initials={initialsFromName(actorName)} size={28} />
      )}
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontSize: 12.5, fontWeight: unread ? 700 : 500, color: 'var(--ht-ink)' }}>
          {headline(notification)}
        </div>
        <div
          style={{
            marginTop: 1,
            fontSize: 11.5,
            color: 'var(--ht-ink-dim)',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          #{conversation.number} {conversation.subject}
        </div>
      </div>
      <span
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          fontSize: 11,
          color: 'var(--ht-ink-dim)',
          flexShrink: 0,
          marginTop: 1,
        }}
      >
        {relativeTime(at)}
        {unread && (
          <span
            role="img"
            aria-label="Unread"
            style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--ht-accent)' }}
          />
        )}
      </span>
    </button>
  )
}

export function NotificationsBell({
  initial,
  signedIn,
  open,
  onToggle,
  onClose,
}: {
  initial: NotificationFeed
  /** No polling on the login and setup pages, which show this bar too. */
  signedIn: boolean
  open: boolean
  onToggle: () => void
  onClose: () => void
}) {
  const router = useRouter()
  const [feed, setFeed] = useState(initial)
  const openRef = useRef(open)
  openRef.current = open
  const feedRef = useRef(feed)
  feedRef.current = feed
  // Counts openings, so a check that started before one can't undo its result.
  const openings = useRef(0)

  useEffect(() => {
    if (!openRef.current) setFeed(initial)
  }, [initial])

  const refresh = useCallback(async (): Promise<NotificationFeed | null> => {
    try {
      const response = await fetch('/notifications', { redirect: 'error' })
      return response.ok ? ((await response.json()) as NotificationFeed) : null
    } catch {
      // Offline, or logged out. Keep the last list; the page itself reports it.
      return null
    }
  }, [])

  useEffect(() => {
    if (!signedIn) return
    async function poll(): Promise<void> {
      // Not while the list is open: rows must not move under the pointer.
      if (document.visibilityState !== 'visible' || openRef.current) return
      const startedAt = openings.current
      const next = await refresh()
      if (next !== null && !openRef.current && openings.current === startedAt) setFeed(next)
    }
    const timer = setInterval(() => void poll(), POLL_INTERVAL_MS)
    const onVisible = () => void poll()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [signedIn, refresh])

  useEffect(() => {
    if (!open || !signedIn) return
    openings.current += 1
    let stillOpen = true
    let refreshed = false
    function markSeen(shown: NotificationFeed): void {
      const newest = shown.notifications[0]
      if (shown.unreadCount === 0 || newest === undefined) return
      // If this fails the next poll brings the count back, which is right.
      markNotificationsSeenAction(newest.at).catch(() => {})
    }
    void (async () => {
      const next = await refresh()
      if (!stillOpen || next === null) return
      refreshed = true
      setFeed({ ...next, unreadCount: 0 })
      markSeen(next)
    })()
    return () => {
      stillOpen = false
      // Closed before the new list arrived: the one from before was still seen.
      if (!refreshed) markSeen(feedRef.current)
      setFeed((current) => ({
        unreadCount: 0,
        notifications: current.notifications.map((item) => ({ ...item, unread: false })),
      }))
    }
  }, [open, signedIn, refresh])

  const { notifications, unreadCount } = feed
  return (
    <div style={{ position: 'relative' }}>
      <IconButton
        title={unreadCount > 0 ? `Notifications (${unreadCount} unread)` : 'Notifications'}
        tone="header"
        active={open}
        onClick={onToggle}
      >
        <BellIcon />
      </IconButton>
      {unreadCount > 0 && (
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            top: -1,
            right: -2,
            minWidth: 15,
            height: 15,
            boxSizing: 'border-box',
            padding: '0 4px',
            borderRadius: 999,
            background: 'var(--ht-header-fg)',
            color: 'var(--ht-header-bg)',
            fontSize: 9.5,
            fontWeight: 700,
            lineHeight: '15px',
            textAlign: 'center',
            pointerEvents: 'none',
          }}
        >
          {unreadCount > 9 ? '9+' : unreadCount}
        </span>
      )}
      <DropdownMenu open={open} onClose={onClose} align="right" minWidth={360}>
        <div
          style={{
            padding: '6px 8px 8px',
            fontSize: 12.5,
            fontWeight: 700,
            color: 'var(--ht-ink)',
          }}
        >
          Notifications
        </div>
        {notifications.length === 0 ? (
          <div style={{ padding: '6px 4px 10px' }}>
            <EmptyState title="Nothing new right now." />
          </div>
        ) : (
          <div style={{ maxHeight: 420, overflowY: 'auto' }}>
            {notifications.map((notification) => (
              <NotificationRow
                key={notification.conversation.id}
                notification={notification}
                onNavigate={() => {
                  onClose()
                  router.push(`/conversations/${notification.conversation.id}`)
                }}
              />
            ))}
          </div>
        )}
      </DropdownMenu>
    </div>
  )
}
