import { describe, expect, it } from 'vitest'
import { buildDraftEdit, plainTextDiffers } from '../../web/src/lib/draft-edit.js'

describe('buildDraftEdit', () => {
  it('sends no edit when nothing changed', () => {
    const body = { text: 'Hello', html: 'Hello' }
    expect(
      buildDraftEdit({ bodyHtml: null }, body, { ...body, hasFormatting: false }),
    ).toBeUndefined()
  })

  it('sends text only for a plain-text draft', () => {
    expect(
      buildDraftEdit(
        { bodyHtml: null },
        { text: 'Hello', html: 'Hello' },
        { text: 'Hello there', html: 'Hello there', hasFormatting: false },
      ),
    ).toEqual({ bodyText: 'Hello there' })
  })

  // The engine keeps the stored HTML when an edit leaves it out, so a text-only
  // edit here would email the customer the version the Agent just changed.
  it('always sends HTML when the draft has an HTML body', () => {
    expect(
      buildDraftEdit(
        { bodyHtml: '<p>Hello</p>' },
        { text: 'Hello', html: '<p>Hello</p>' },
        { text: 'Hello there', html: '<p>Hello there</p>', hasFormatting: false },
      ),
    ).toEqual({ bodyText: 'Hello there', bodyHtml: '<p>Hello there</p>' })
  })

  it('counts a formatting-only change as an edit', () => {
    expect(
      buildDraftEdit(
        { bodyHtml: null },
        { text: 'Hello', html: 'Hello' },
        { text: 'Hello', html: '<b>Hello</b>', hasFormatting: true },
      ),
    ).toEqual({ bodyText: 'Hello', bodyHtml: '<b>Hello</b>' })
  })

  it('sends what the editor showed when the draft has content it could not show', () => {
    expect(
      buildDraftEdit(
        { bodyHtml: '<p>Hello</p><img src="https://x.test/a.png">' },
        { text: 'Hello', html: '<p>Hello</p>', incomplete: true },
        { text: 'Hello', html: '<p>Hello</p>', hasFormatting: false },
      ),
    ).toEqual({ bodyText: 'Hello', bodyHtml: '<p>Hello</p>' })
  })
})

describe('plainTextDiffers', () => {
  it('ignores spacing and list markers', () => {
    expect(plainTextDiffers('Hi Sam,Do this:OneTwo', 'Hi Sam,\n\nDo this:\n\n- One\n- Two\n')).toBe(
      false,
    )
    expect(plainTextDiffers('OneTwo', '1. One\n2. Two')).toBe(false)
  })

  it('stays fast on a long run of blank lines', () => {
    const blank = `Intro${'\n'.repeat(40_000)}Hello`
    const start = performance.now()
    expect(plainTextDiffers(blank, 'Intro\nHello')).toBe(false)
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('notices different wording, amounts and extra lines', () => {
    expect(plainTextDiffers('Your refund is $5.00', 'Your refund is $500')).toBe(true)
    expect(plainTextDiffers('Hello', 'Hello\nAlso, your account is closed.')).toBe(true)
  })

  it('has nothing to compare when there is no plain-text copy', () => {
    expect(plainTextDiffers('Hello', null)).toBe(false)
  })
})
