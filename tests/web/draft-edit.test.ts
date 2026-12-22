import { describe, expect, it } from 'vitest'
import { buildDraftEdit } from '../../web/src/lib/draft-edit.js'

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
