'use client'

/**
 * The top bar's conversation search. Enter goes to `/search?q=`, so results
 * have a URL to share or come back to; `/` focuses the box from any screen.
 */

import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useRef, useState } from 'react'
import { IconSearch } from './ds/core/primitives-support'
import { useShortcutsOverlay } from './ShortcutsProvider'

/** The API's own limit on `q`. */
const MAX_QUERY_LENGTH = 200

export function SearchBox() {
  const router = useRouter()
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const current = pathname === '/search' ? (searchParams.get('q') ?? '') : ''
  const [value, setValue] = useState(current)
  const inputRef = useRef<HTMLInputElement>(null)
  const { isOpen: isShortcutsOverlayOpen } = useShortcutsOverlay()

  // Follow the URL: back and forward change the search, and leaving it clears the box.
  useEffect(() => setValue(current), [current])

  useEffect(() => {
    if (isShortcutsOverlayOpen) return
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target as HTMLElement | null
      const typing =
        target !== null &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      if (typing) return
      event.preventDefault()
      inputRef.current?.select()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isShortcutsOverlayOpen])

  return (
    <search style={{ position: 'relative', flex: '0 1 260px', minWidth: 90, marginRight: 6 }}>
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const query = value.trim()
          if (query === '') return
          inputRef.current?.blur()
          router.push(`/search?${new URLSearchParams({ q: query })}`)
        }}
      >
        <span
          aria-hidden="true"
          style={{
            position: 'absolute',
            left: 9,
            top: 0,
            bottom: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            fontSize: 13,
            opacity: 0.8,
            pointerEvents: 'none',
          }}
        >
          {IconSearch(14)}
          {/* Drawn here, not as a `placeholder`, whose default gray is unreadable on the accent bar. */}
          {value === '' && 'Search  /'}
        </span>
        <input
          ref={inputRef}
          type="text"
          enterKeyHint="search"
          aria-label="Search conversations"
          maxLength={MAX_QUERY_LENGTH}
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            // Leave the box only, not the screen behind it.
            event.stopPropagation()
            setValue(current)
            event.currentTarget.blur()
          }}
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '4px 10px 4px 29px',
            border: '1px solid transparent',
            borderRadius: 'var(--ht-radius-md)',
            background: 'color-mix(in oklab, var(--ht-header-fg) 16%, transparent)',
            color: 'inherit',
            font: 'inherit',
            fontSize: 13,
          }}
        />
      </form>
    </search>
  )
}
