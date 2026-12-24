import { describe, expect, it } from 'vitest'
import type { StoredThread } from '../store/conversations.js'
import { withForwardedConversation } from './forward.js'

/** What a forward makes of one HTML-only customer message. */
function quoted(bodyHtml: string): string {
  const thread = {
    direction: 'inbound',
    fromAddress: 'sam@customer.test',
    createdAt: new Date('2026-01-02T03:04:05Z'),
    bodyText: null,
    bodyHtml,
  } as StoredThread
  const { text } = withForwardedConversation(
    { text: 'x' },
    { subject: 's', customerEmail: 'Sam@Customer.test', threads: [thread] },
  )
  return text.slice(text.indexOf('GMT') + 3).trim()
}

describe('withForwardedConversation', () => {
  it('turns HTML into readable text', () => {
    expect(
      quoted(
        '<html><head><title>T</title><style>p { color: red }</style></head><body><p>Hi&nbsp;there,</p><div>a &amp; b<br>c &#39;d&#39; &#x41; &euro;10 &Eacute; &unknown;</div><script>x()</script></body></html>',
      ),
    ).toBe("Hi there,\na & b\nc 'd' A €10 É &unknown;")
  })

  it('never produces a character the database refuses', () => {
    expect(quoted('a&#0;b&#xd800;c&#x110000;d')).toBe('a\ufffdb\ufffdc\ufffdd')
  })

  it.each(['<', '<style', '<br', ' <b> ', '&', '\n<br>', '</style'])(
    'stays fast on a large message made of %j',
    (piece) => {
      const started = performance.now()
      quoted(piece.repeat(200_000))
      expect(performance.now() - started).toBeLessThan(2000)
    },
  )
})
