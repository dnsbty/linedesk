import { expect, test, vi } from 'vitest'
import { describeProviderContract } from './contract.ts'
import {
  createSurgeProvider,
  createSurgeTextProvider,
  transferOutboundSipFromEnv,
  telephonyProviderFromEnv,
} from './index.ts'

const config = { apiKey: 'test-key', accountId: 'acct_test', trunkId: 'trnk_test' }
const number = { number: '+15035550123', id: 'pn_test' }
const owned = { e164: number.number, providerRef: number.id }
const trunk = {
  id: config.trunkId,
  encrypted: false,
  origination: { uris: [{ sip_uri: 'sip:sip.linedesk.test;transport=tcp' }] },
  termination: { sip_uri: 'sip:outbound.example.org', credential_lists: [{ credentials: [{ username: 'agent' }] }] },
}
const env = {
  TELEPHONY_PROVIDER: 'surge',
  SURGE_API_KEY: config.apiKey,
  SURGE_ACCOUNT_ID: config.accountId,
  SURGE_TRUNK_ID: config.trunkId,
  SURGE_SIP_USERNAME: 'agent',
  SURGE_SIP_PASSWORD: 'test-only',
}

function mock() {
  let purchased = false
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    expect(url.origin).toBe('https://api.surge.app')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key')
    const body = init?.body && JSON.parse(String(init.body))
    switch (`${init?.method} ${url.pathname}`) {
      case 'GET /accounts/acct_test/available_phone_numbers':
        expect(Object.fromEntries(url.searchParams)).toEqual({ area_code: '503', type: 'local', country: 'US' })
        return Response.json({ data: [number] })
      case 'POST /accounts/acct_test/phone_numbers':
        expect(body).toEqual({ phone_number: number.number })
        purchased = true
        return Response.json(number, { status: 201 })
      case 'GET /accounts/acct_test/phone_numbers':
        return Response.json({ data: purchased ? [number] : [] })
      case 'GET /private/accounts/acct_test/sip_trunks':
        return Response.json({ data: [trunk] })
      case 'PATCH /private/phone_numbers/pn_test/call_handling':
        expect(body).toEqual(
          body.call_handling_method === 'ignore'
            ? { call_handling_method: 'ignore' }
            : { call_handling_method: 'sip_trunk', sip_trunk_id: 'trnk_test' },
        )
        return Response.json(body)
      case 'DELETE /phone_numbers/pn_test':
        purchased = false
        return new Response(null, { status: 204 })
      default:
        throw new Error('Unexpected Surge request')
    }
  })
}
describeProviderContract('surge', () => createSurgeProvider({ ...config, fetch: mock() }))

test('install provider, outbound authentication and TLS mismatch', async () => {
  expect(telephonyProviderFromEnv(env).name).toBe('surge')
  expect(await transferOutboundSipFromEnv(env, mock())).toEqual({
    address: 'outbound.example.org',
    username: 'agent',
    password: 'test-only',
    headers: {},
    secure: false,
  })
  await expect(transferOutboundSipFromEnv({ ...env, LIVEKIT_SIP_TLS: 'require' }, mock())).rejects.toThrow(
    'encryption mismatch',
  )
  await expect(transferOutboundSipFromEnv({ ...env, SURGE_SIP_USERNAME: 'unknown' }, mock())).rejects.toThrow(
    'termination',
  )
})

test('rejects a different destination, account or trunk before mutating routing', async () => {
  const fetch = mock()
  const provider = createSurgeProvider({ ...config, fetch })
  await expect(provider.checkSipRoute!('other.test')).rejects.toThrow('destination mismatch')
  await expect(provider.routeToSip(owned, 'other.test')).rejects.toThrow('destination mismatch')
  await expect(provider.releaseNumber(owned)).rejects.toThrow('belong')
  await expect(
    createSurgeProvider({ ...config, trunkId: 'trnk_other', fetch }).routeToSip(owned, 'sip.linedesk.test'),
  ).rejects.toThrow('not found')
  expect(fetch.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true)
  expect(() => provider.parseWebhook({ headers: {}, rawBody: '{}' })).toThrow()
})

test('finds numbers on later pages with opaque cursors', async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ data: [], pagination: { next_cursor: 'a+b=' } }))
    .mockResolvedValueOnce(Response.json({ data: [number] }))
  expect(await createSurgeProvider({ ...config, fetch }).findNumber(number.number)).toEqual(owned)
  expect(fetch.mock.calls[1]?.[0]).toContain('?after=a%2Bb%3D')
})

const message = { from: number.number, to: '+15035550199', text: 'Booking link' }
test('texts from the call number without rewriting links', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ id: 'msg_test' }, { status: 202 }))
  expect(await createSurgeTextProvider({ ...config, fetch }).send(message)).toEqual({ id: 'msg_test' })
  expect(fetch).toHaveBeenCalledWith(
    'https://api.surge.app/accounts/acct_test/messages',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        from: message.from,
        to: message.to,
        body: message.text,
        settings: { link_shortening: 'disabled' },
      }),
    }),
  )
})
test.each([
  [422, 'opted_out', 'opted_out'],
  [429, 'rate_limited', 'failed'],
  [200, 'missing', 'failed'],
] as const)('maps %s SMS errors without exposing the response', async (status, type, code) => {
  const fetch = vi.fn().mockResolvedValue(Response.json({ error: { type, message: 'sensitive' } }, { status }))
  await expect(createSurgeTextProvider({ ...config, fetch }).send(message)).rejects.toMatchObject({
    code,
    message: expect.not.stringContaining('sensitive'),
  })
})
