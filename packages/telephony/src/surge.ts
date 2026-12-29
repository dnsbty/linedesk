import { type OwnedNumber, type SipRouteOptions, TelephonyError, type TelephonyProvider } from './provider.ts'
import type { OutboundSip } from './telnyx-outbound.ts'
import { TEXT_SEND_TIMEOUT_MS, TextMessageError, type TextMessageProvider } from './text-messages.ts'

type Account = { apiKey: string; accountId: string; fetch?: typeof fetch }
type Voice = Account & { trunkId: string }
type NumberRow = { id: string; number: string; city?: string; region?: string }
type Trunk = {
  id: string
  encrypted: boolean
  origination: { uris: { sip_uri: string }[] }
  termination: { sip_uri: string; credential_lists: { credentials: { username: string }[] }[] }
}
type Page<T> = { data: T[]; pagination?: { next_cursor?: string | null } }
const fail = (reason: string) => new TelephonyError('surge', reason)

function client(options: Account) {
  if (!options.apiKey || !/^acct_[a-z0-9]+$/i.test(options.accountId)) throw fail('invalid account configuration')
  const account = `/accounts/${options.accountId}`
  async function request<T>(path: string, method = 'GET', body?: object, sms = false): Promise<T> {
    const response = await (options.fetch ?? fetch)(`https://api.surge.app${path}`, {
      method,
      redirect: 'error',
      headers: { authorization: `Bearer ${options.apiKey}`, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(sms ? TEXT_SEND_TIMEOUT_MS : 15000),
    })
    if (!response.ok) {
      if (sms) {
        const error = await response.json().catch(() => null)
        throw new TextMessageError(
          error?.error?.type === 'opted_out' ? 'opted_out' : 'failed',
          'surge: SMS rejected',
          response.status,
        )
      }
      throw new TelephonyError('surge', `HTTP ${response.status}`, response.status)
    }
    return response.status === 204 ? (undefined as T) : ((await response.json()) as T)
  }

  async function* rows<T>(path: string) {
    let cursor: string | null | undefined
    const seen = new Set<string>()
    do {
      const page: Page<T> = await request(path + (cursor ? `?after=${encodeURIComponent(cursor)}` : ''))
      yield* page.data
      cursor = page.pagination?.next_cursor
      if (cursor && seen.has(cursor)) throw fail('repeated pagination cursor')
      if (cursor) seen.add(cursor)
    } while (cursor)
  }
  return { request, rows, account }
}

// Resolve within the configured account, even when a project key can see multiple accounts.
async function trunk(options: Voice, secure: boolean) {
  const { rows, account } = client(options)
  for await (const item of rows<Trunk>(`/private${account}/sip_trunks`)) {
    if (item.id !== options.trunkId) continue
    if (item.encrypted !== secure) throw fail('SIP encryption mismatch')
    return item
  }
  throw fail('SIP trunk not found in account')
}

export async function surgeOutbound(
  options: Voice,
  username: string,
  password: string,
  secure: boolean,
): Promise<OutboundSip> {
  const { termination } = await trunk(options, secure)
  const address = termination.sip_uri.replace(/^sips?:/i, '')
  if (
    !/^[a-z0-9.-]+(:\d+)?$/i.test(address) ||
    !username ||
    !password ||
    !termination.credential_lists.some(list => list.credentials.some(c => c.username === username))
  )
    throw fail('invalid SIP termination settings')
  return { address, username, password, secure, headers: {} }
}

function owned(row: NumberRow): OwnedNumber {
  if (!/^pn_[a-z0-9]+$/i.test(row.id) || !/^\+[1-9]\d{6,14}$/.test(row.number))
    throw fail('invalid phone number response')
  return { e164: row.number, providerRef: row.id }
}

export function createSurgeProvider(options: Voice): TelephonyProvider {
  const { request, rows, account } = client(options)
  if (!/^trnk_[a-z0-9]+$/i.test(options.trunkId)) throw fail('missing SIP trunk')
  const numbers = `${account}/phone_numbers`
  async function findNumber(e164: string) {
    for await (const row of rows<NumberRow>(numbers)) if (row.number === e164) return owned(row)
    return null
  }
  async function numberPath(number: OwnedNumber) {
    if ((await findNumber(number.e164))?.providerRef !== number.providerRef)
      throw fail('number does not belong to account')
    return `/phone_numbers/${number.providerRef}`
  }
  async function checkSipRoute(endpoint: string, { secure = false }: SipRouteOptions = {}) {
    const { origination } = await trunk(options, secure)
    const host = secure && !endpoint.includes(':') ? `${endpoint}:5061` : endpoint
    const uri = `sip:${host};transport=${secure ? 'tls' : 'tcp'}`
    if (origination.uris.length !== 1 || origination.uris[0]?.sip_uri !== uri) throw fail('SIP destination mismatch')
  }
  return {
    name: 'surge',
    checkSipRoute,
    async searchNumbers({ country, numberType = 'local', areaCode, limit }) {
      if (!['US', 'CA'].includes(country) || !['local', 'toll_free'].includes(numberType)) return []
      const query = new URLSearchParams({ country, type: numberType })
      if (areaCode) query.set('area_code', areaCode)
      const page = await request<Page<NumberRow>>(`${account}/available_phone_numbers?${query}`)
      return page.data
        .slice(0, limit)
        .map(row => ({ e164: row.number, locality: row.city ?? undefined, region: row.region ?? undefined }))
    },
    async listNumbers(limit = 100) {
      const result: OwnedNumber[] = []
      for await (const row of rows<NumberRow>(numbers)) {
        if (!row.number.startsWith('+')) continue
        result.push(owned(row))
        if (result.length >= limit) break
      }
      return result
    },
    findNumber,
    async buyNumber(e164) {
      const number = owned(await request<NumberRow>(numbers, 'POST', { phone_number: e164 }))
      if (number.e164 !== e164) throw fail('unexpected purchased number')
      return number
    },
    async routeToSip(number, endpoint, { secure = false } = {}) {
      await checkSipRoute(endpoint, { secure })
      await request(`/private${await numberPath(number)}/call_handling`, 'PATCH', {
        call_handling_method: 'sip_trunk',
        sip_trunk_id: options.trunkId,
      })
    },
    async unrouteNumber(number) {
      await request(`/private${await numberPath(number)}/call_handling`, 'PATCH', {
        call_handling_method: 'ignore',
      })
    },
    async releaseNumber(number) {
      await request(await numberPath(number), 'DELETE')
    },
    async lookupNumber(e164) {
      return { e164, lineType: 'unknown', carrier: null }
    },
    // LiveKit owns the call lifecycle. Never accept unsigned carrier events.
    parseWebhook() {
      throw fail('webhooks unsupported')
    },
  }
}

export function createSurgeTextProvider(options: Account): TextMessageProvider {
  return {
    name: 'surge',
    async send({ from, to, text }) {
      try {
        const { request, account } = client(options)
        const result = await request<{ id: string }>(
          `${account}/messages`,
          'POST',
          { from, to, body: text, settings: { link_shortening: 'disabled' } },
          true,
        )
        if (!result?.id || typeof result.id !== 'string') throw fail('missing message id')
        return { id: result.id }
      } catch (e) {
        if (e instanceof TextMessageError) throw e
        throw new TextMessageError('failed', 'surge: SMS failed')
      }
    },
  }
}
