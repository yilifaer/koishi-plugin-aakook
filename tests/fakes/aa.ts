// A fake AA server: a real HTTP server on 127.0.0.1 that checks signatures like API.md section 2.3 and
// answers `groups` / `check` / `events`. Split out of koishi-plugin-aaqqbot's tests/harness.ts and reworked:
//   - judgements are set per (AA group, QQ),
//   - failures / 404 / delays can be injected per endpoint or per group,
//   - every request body is recorded (tests assert that `full_roster` never appears).

import { createHash, createHmac } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'

export const KEY_ID = 'koishi-test'
export const SECRET = 'test-secret-0123456789-abcdefghijklmnopqrstuvwxyz'

export interface FakeVerdict {
  decision: string
  reason: string
  card: string | null
}

export interface Override {
  status: number
  body: string
  headers?: Record<string, string>
  /** Drop the connection without answering. */
  destroy?: boolean
  delayMs?: number
}

export interface RecordedRequest {
  name: string
  body: any
  headers: http.IncomingHttpHeaders
  at: number
}

export class FakeAA {
  server!: http.Server
  baseUrl = ''
  requests: RecordedRequest[] = []
  /** Groups `groups` returns; `check` answers 404 `unknown_group` for any other group. */
  groups: Array<{ group_id: string; name: string; kind: string }> = []
  /** `groupId:qq` -> judgement. */
  private verdicts = new Map<string, FakeVerdict>()
  /** Judgement for a QQ nobody set (default: NOT_BOUND deny). */
  defaultVerdict: FakeVerdict = { decision: 'deny', reason: 'NOT_BOUND', card: null }
  events: Array<{ id: number; kind: string; qq: string }> = []
  /** Endpoint name -> fixed answer for the next `times` calls. */
  private overrides = new Map<string, Override & { times: number }>()
  /** `check` for these groups fails with this answer (`times` calls, Infinity = always). */
  private groupFailures = new Map<string, Override & { times: number }>()
  /** Runs before AA answers (tests can change judgements "just now"). */
  beforeResponse: ((name: string, body: any) => void) | null = null
  private nonces = new Set<string>()

  addGroup(groupId: string, kind: 'fixed' | 'role', name = `群${groupId}`) {
    this.groups.push({ group_id: groupId, name, kind })
  }

  removeGroup(groupId: string) {
    this.groups = this.groups.filter((g) => g.group_id !== groupId)
  }

  set(groupId: string, qq: string, verdict: FakeVerdict) {
    this.verdicts.set(`${groupId}:${qq}`, verdict)
  }

  allow(groupId: string, qq: string, card: string | null = `[IGC] 玩家${qq}`) {
    this.set(groupId, qq, { decision: 'allow', reason: 'OK', card })
  }

  deny(groupId: string, qq: string, reason = 'NOT_BOUND') {
    this.set(groupId, qq, { decision: 'deny', reason, card: null })
  }

  review(groupId: string, qq: string, reason = 'CONFLICT') {
    this.set(groupId, qq, { decision: 'review', reason, card: null })
  }

  /** Apply one judgement to many QQs in a group. */
  setMany(groupId: string, qqs: string[], verdict: FakeVerdict) {
    for (const qq of qqs) this.set(groupId, qq, verdict)
  }

  override(name: string, response: Override, times = Infinity) {
    this.overrides.set(name, { ...response, times })
  }

  /** Make `check` fail for one group: e.g. `{ status: 404, body: '{"ok":false,"error":"unknown_group"}' }`. */
  failGroup(groupId: string, response: Override, times = Infinity) {
    this.groupFailures.set(groupId, { ...response, times })
  }

  clearFailures() {
    this.overrides.clear()
    this.groupFailures.clear()
  }

  count(name: string) {
    return this.requests.filter((r) => r.name === name).length
  }

  last(name: string) {
    return [...this.requests].reverse().find((r) => r.name === name)
  }

  /** Bodies of all `check` requests, optionally for one group. */
  checkBodies(groupId?: string): Array<{ group_id: string; qqs: string[] }> {
    return this.requests.filter((r) => r.name === 'check' && (!groupId || String(r.body?.group_id) === groupId)).map((r) => r.body)
  }

  addEvent(kind: string, qq = '') {
    const id = (this.events[this.events.length - 1]?.id ?? 0) + 1
    this.events.push({ id, kind, qq })
    return id
  }

  async start() {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => void this.handle(req, res, Buffer.concat(chunks).toString('utf8')))
    })
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve))
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  stop() {
    this.server.closeAllConnections?.()
    return new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  private verdictFor(groupId: string, qq: string): FakeVerdict {
    return this.verdicts.get(`${groupId}:${qq}`) ?? this.defaultVerdict
  }

  private async answer(res: http.ServerResponse, req: http.IncomingMessage, override: Override) {
    if (override.delayMs) await new Promise((r) => setTimeout(r, override.delayMs))
    if (override.destroy) return req.socket.destroy()
    res.statusCode = override.status
    for (const [k, v] of Object.entries(override.headers ?? {})) res.setHeader(k, v)
    res.end(override.body)
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, raw: string) {
    const send = (status: number, body: unknown) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    }
    const match = /\/qqbot\/api\/v1\/(\w+)\/$/.exec(req.url ?? '')
    const name = match?.[1] ?? '?'
    let body: any = null
    try {
      body = raw ? JSON.parse(raw) : {}
    } catch {}
    this.requests.push({ name, body, headers: req.headers, at: Date.now() })

    const override = this.overrides.get(name)
    if (override) {
      if (--override.times <= 0) this.overrides.delete(name)
      return this.answer(res, req, override)
    }
    if (name === 'check') {
      const failure = this.groupFailures.get(String(body?.group_id))
      if (failure) {
        if (--failure.times <= 0) this.groupFailures.delete(String(body?.group_id))
        return this.answer(res, req, failure)
      }
    }

    // Validation in the order of API.md 2.3
    if (req.method !== 'POST') return send(405, { ok: false, error: 'method_not_allowed' })
    const key = req.headers['x-qqbot-key']
    const ts = req.headers['x-qqbot-timestamp']
    const nonce = req.headers['x-qqbot-nonce']
    const signature = req.headers['x-qqbot-signature']
    if (typeof key !== 'string' || typeof ts !== 'string' || typeof nonce !== 'string' || typeof signature !== 'string'
      || !/^\d{1,16}$/.test(ts) || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)
      || req.headers['content-type'] !== 'application/json') {
      return send(401, { ok: false, error: 'missing_headers' })
    }
    if (key !== KEY_ID) return send(401, { ok: false, error: 'unknown_key' })
    if (Math.abs(Number(ts) - Date.now() / 1000) > 300) return send(401, { ok: false, error: 'stale_timestamp' })
    const hash = createHash('sha256').update(raw, 'utf8').digest('hex')
    const expected = createHmac('sha256', SECRET).update(['POST', req.url, ts, nonce, hash].join('\n'), 'utf8').digest('hex')
    if (expected !== signature) return send(401, { ok: false, error: 'bad_signature' })
    if (this.nonces.has(nonce)) return send(401, { ok: false, error: 'replayed_nonce' })
    this.nonces.add(nonce)

    this.beforeResponse?.(name, body)
    const server_time = new Date().toISOString()
    switch (name) {
      case 'groups':
        return send(200, { ok: true, server_time, groups: this.groups })
      case 'check': {
        const groupId = String(body.group_id)
        if (!this.groups.some((g) => g.group_id === groupId)) return send(404, { ok: false, error: 'unknown_group', message: '群不存在' })
        if (!Array.isArray(body.qqs) || body.qqs.length > 3000) return send(400, { ok: false, error: 'bad_request' })
        // Sending full_roster would rewrite the real group's roster in AA; the fake refuses so a regression is loud
        if ('full_roster' in body) return send(400, { ok: false, error: 'bad_request', message: 'full_roster 不应该出现' })
        const results = body.qqs.map((qq: string) => ({ qq, ...this.verdictFor(groupId, qq) }))
        return send(200, { ok: true, server_time, group_id: groupId, results, roster: null })
      }
      case 'events': {
        const after = body.after
        const limit = body.limit ?? 200
        const newer = this.events.filter((e) => e.id > after)
        const page = newer.slice(0, limit)
        const last_id = page.length ? page[page.length - 1].id : Math.max(after, this.events[this.events.length - 1]?.id ?? 0)
        return send(200, { ok: true, server_time, events: page.map((e) => ({ ...e, created_at: server_time })), last_id, has_more: newer.length > page.length })
      }
    }
    return send(404, { ok: false, error: 'not_found' })
  }
}
