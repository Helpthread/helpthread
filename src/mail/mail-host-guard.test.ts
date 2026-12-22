import { describe, expect, it } from 'vitest'
import { allowAnyMailHost, MailHostRefusedError, resolvePublicMailHost } from './mail-host-guard.js'

const answering =
  (...addresses: string[]) =>
  async () =>
    addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))

describe('resolvePublicMailHost', () => {
  it.each(['127.0.0.1', '10.0.0.5', '172.16.3.4', '192.168.1.10', '169.254.169.254', '::1'])(
    'refuses the literal address %s, using the real resolver',
    async (host) => {
      await expect(resolvePublicMailHost(host)).rejects.toBeInstanceOf(MailHostRefusedError)
    },
  )

  it('refuses a public-looking name that resolves to a private address, without revealing it', async () => {
    const attempt = resolvePublicMailHost('mail.example.test', answering('10.0.0.5'))
    await expect(attempt).rejects.toBeInstanceOf(MailHostRefusedError)
    await expect(attempt).rejects.toThrow(/private or local network/)
    await expect(attempt).rejects.not.toThrow(/10\.0\.0\.5/)
  })

  it('refuses when only one of several addresses is private', async () => {
    await expect(
      resolvePublicMailHost('mail.example.test', answering('8.8.8.8', '192.168.0.9')),
    ).rejects.toBeInstanceOf(MailHostRefusedError)
  })

  it('pins the checked address and keeps the name for certificate checks, preferring IPv4', async () => {
    expect(
      await resolvePublicMailHost('mail.example.test', answering('2606:4700::1111', '8.8.8.8')),
    ).toEqual({ host: '8.8.8.8', servername: 'mail.example.test' })
  })

  it('sends no server name for a bare public address', async () => {
    expect(await resolvePublicMailHost('8.8.8.8', answering('8.8.8.8'))).toEqual({
      host: '8.8.8.8',
    })
  })

  it('passes a DNS failure through as an ordinary error, not a refusal', async () => {
    const attempt = resolvePublicMailHost('typo.example.test', async () => {
      throw new Error('getaddrinfo ENOTFOUND typo.example.test')
    })
    await expect(attempt).rejects.toThrow('ENOTFOUND')
    await expect(attempt).rejects.not.toBeInstanceOf(MailHostRefusedError)
  })
})

describe('allowAnyMailHost', () => {
  it('leaves the host exactly as typed', async () => {
    expect(await allowAnyMailHost('10.0.0.5')).toEqual({ host: '10.0.0.5' })
  })
})
