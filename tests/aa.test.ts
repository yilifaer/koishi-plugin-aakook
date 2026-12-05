// AA client: every kind of failure means "cannot tell"; only network errors, timeouts and 5xx are retried
// (API.md sections 3 and 6). Adapted from koishi-plugin-aaqqbot's tests.

import { Context } from 'koishi'
import HTTP from '@koishijs/plugin-http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AaClient } from '../src/aa'
import { FakeAA, KEY_ID, SECRET } from './fakes'

const GROUP = '60001'

let app: Context
let aa: FakeAA

beforeEach(async () => {
  aa = new FakeAA()
  await aa.start()
  aa.addGroup(GROUP, 'fixed', '联盟聊天群')
  app = new Context()
  app.plugin(HTTP as any)
  await app.start()
})

afterEach(async () => {
  await app.stop()
  await aa.stop()
})

function client(options: { baseUrl?: string; secret?: string; timeoutMs?: number; perMinute?: number; windowMs?: number } = {}) {
  return new AaClient(app, {
    baseUrl: options.baseUrl ?? aa.baseUrl,
    keyId: KEY_ID,
    secret: options.secret ?? SECRET,
    timeoutMs: options.timeoutMs ?? 2000,
    perMinute: options.perMinute,
    windowMs: options.windowMs,
  })
}

describe('AA 客户端：成功', () => {
  it('签名被 AA 接受，groups 能解析', async () => {
    const result = await client().groups()
    expect(result.ok && result.groups).toEqual([{ groupId: GROUP, name: '联盟聊天群', kind: 'fixed' }])
  })

  it('请求头和请求体符合 API.md 2.1；请求体只有 group_id 和 qqs，没有 full_roster', async () => {
    await client().check(GROUP, ['40001'])
    const request = aa.last('check')!
    expect(request.headers['content-type']).toBe('application/json')
    expect(request.headers['x-qqbot-key']).toBe(KEY_ID)
    expect(request.headers['x-qqbot-timestamp']).toMatch(/^\d{10}$/) // seconds, not ms
    expect(request.headers['x-qqbot-nonce']).toMatch(/^[A-Za-z0-9_-]{16,64}$/)
    expect(request.body).toEqual({ group_id: GROUP, qqs: ['40001'] })
    expect(Object.keys(request.body)).not.toContain('full_roster')
  })

  it('check 的类型签名里没有第三个布尔参数：传 true 会被 TypeScript 拒绝', async () => {
    // @ts-expect-error check(groupId, qqs, opts?) — a boolean (the old fullRoster flag) is not an option object
    await client().check(GROUP, ['40001'], true)
    expect(Object.keys(aa.last('check')!.body)).toEqual(['group_id', 'qqs'])
  })

  it('AA 装在子路径下时，签名用带前缀的路径', async () => {
    const result = await client({ baseUrl: `${aa.baseUrl}/auth/` }).groups()
    expect(result.ok).toBe(true)
  })

  it('密钥不对：401 bad_signature，不重试，给出中文提示', async () => {
    const result = await client({ secret: 'wrong-secret-wrong-secret-wrong-secret' }).groups({ retryDelays: [10, 10] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.status).toBe(401)
    expect(result.error).toBe('bad_signature')
    expect(result.hint).toContain('密钥')
    expect(aa.count('groups')).toBe(1)
  })

  it('判定按群给：同一个 QQ 在不同群结果不同', async () => {
    aa.addGroup('60002', 'role')
    aa.allow(GROUP, '40001', '[IGC] 甲')
    aa.deny('60002', '40001', 'GROUP_ROLE_MISSING')
    const member = await client().check(GROUP, ['40001'])
    const role = await client().check('60002', ['40001'])
    expect(member.ok && member.verdicts.get('40001')).toEqual({ qq: '40001', decision: 'allow', reason: 'OK', card: '[IGC] 甲' })
    expect(role.ok && role.verdicts.get('40001')?.reason).toBe('GROUP_ROLE_MISSING')
  })
})

describe('AA 客户端：失败一律是「无法判断」', () => {
  it('302 跳到登录页：不跟随、不重试，提示怎么修', async () => {
    aa.override('check', { status: 302, body: '', headers: { Location: '/account/login/?next=/qqbot/api/v1/check/' } })
    const result = await client().check(GROUP, ['40001'], { retryDelays: [10, 10] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.status).toBe(302)
    expect(result.retryable).toBe(false)
    expect(result.hint).toContain('APPS_WITH_PUBLIC_VIEWS')
    expect(aa.count('check')).toBe(1)
  })

  it('200 但是网页：无法判断，不重试', async () => {
    aa.override('check', { status: 200, body: '<html><body>登录</body></html>', headers: { 'Content-Type': 'text/html' } })
    const result = await client().check(GROUP, ['40001'], { retryDelays: [10] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('invalid')
    expect(aa.count('check')).toBe(1)
  })

  it('200 JSON 但 ok 不是 true：无法判断', async () => {
    aa.override('check', { status: 200, body: '{"ok":"yes","results":[]}', headers: { 'Content-Type': 'application/json' } })
    const result = await client().check(GROUP, [])
    expect(result.ok).toBe(false)
  })

  it('500：重试，每次都重新签名（随机数不同）', async () => {
    aa.override('groups', { status: 500, body: '{"ok":false,"error":"internal_error"}' }, 2)
    const result = await client().groups({ retryDelays: [10, 10] })
    expect(result.ok).toBe(true)
    const nonces = aa.requests.filter((r) => r.name === 'groups').map((r) => r.headers['x-qqbot-nonce'])
    expect(nonces).toHaveLength(3)
    expect(new Set(nonces).size).toBe(3)
  })

  it('503 misconfigured：不重试', async () => {
    aa.override('groups', { status: 503, body: '{"ok":false,"error":"misconfigured","message":"没有配置密钥"}' })
    const result = await client().groups({ retryDelays: [10, 10] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.hint).toContain('QQBOT_API_KEYS')
    expect(aa.count('groups')).toBe(1)
  })

  it('404 unknown_group：不重试，说明群在 AA 上不存在', async () => {
    const result = await client().check('99999', ['40001'], { retryDelays: [10] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.status).toBe(404)
    expect(result.error).toBe('unknown_group')
    expect(aa.count('check')).toBe(1)
  })

  it('网关 502 网页：重试后仍失败 → 无法判断', async () => {
    aa.override('groups', { status: 502, body: '<html>Bad Gateway</html>', headers: { 'Content-Type': 'text/html' } })
    const result = await client().groups({ retryDelays: [10] })
    expect(result.ok).toBe(false)
    expect(aa.count('groups')).toBe(2)
  })

  it('连接被断开：网络错误，重试', async () => {
    aa.override('groups', { status: 0, body: '', destroy: true })
    const result = await client().groups({ retryDelays: [10] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('network')
    expect(aa.count('groups')).toBe(2)
  })

  it('超时：无法判断', async () => {
    aa.override('groups', { status: 200, body: '{"ok":true}', delayMs: 1500 })
    const result = await client({ timeoutMs: 300 }).groups({ retryDelays: [] })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('timeout')
  })

  it('429：按 Retry-After 等待后重试', async () => {
    aa.override('groups', { status: 429, body: '{"ok":false,"error":"rate_limited"}', headers: { 'Retry-After': '1' } }, 1)
    const started = Date.now()
    const result = await client().groups({ retryDelays: [10] })
    expect(result.ok).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(900)
  })

  it('中止信号：立即结束', async () => {
    aa.override('groups', { status: 200, body: '{"ok":true}', delayMs: 1500 })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 100)
    const result = await client().groups({ signal: controller.signal })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.kind).toBe('aborted')
  })

  it('AA 网址不是 http(s)：直接失败', async () => {
    const result = await client({ baseUrl: 'ftp://example.com' }).groups()
    expect(result.ok).toBe(false)
  })
})

describe('AA 客户端：check 结果的结构校验', () => {
  const ok = (results: unknown) => ({ status: 200, body: JSON.stringify({ ok: true, server_time: new Date().toISOString(), group_id: GROUP, results, roster: null }) })

  it('结果数量对不上：整个请求无法判断', async () => {
    aa.override('check', ok([{ qq: '40001', decision: 'deny', reason: 'NOT_BOUND', card: null }]))
    const result = await client().check(GROUP, ['40001', '40002'])
    expect(result.ok).toBe(false)
  })

  it('回显的 QQ 和请求的不一致：这一项当作无法判断', async () => {
    aa.override('check', ok([{ qq: '49999', decision: 'deny', reason: 'NOT_BOUND', card: null }]))
    const result = await client().check(GROUP, ['40001'])
    expect(result.ok && result.verdicts.get('40001')?.decision).toBe('unknown')
  })

  it('不认识的 decision：当作无法判断', async () => {
    aa.override('check', ok([{ qq: '40001', decision: 'kick', reason: 'X', card: null }]))
    const result = await client().check(GROUP, ['40001'])
    expect(result.ok && result.verdicts.get('40001')?.decision).toBe('unknown')
  })

  it('不认识的 reason：按 decision 处理', async () => {
    aa.override('check', ok([{ qq: '40001', decision: 'deny', reason: 'SOMETHING_NEW', card: null }]))
    const result = await client().check(GROUP, ['40001'])
    expect(result.ok && result.verdicts.get('40001')).toEqual({ qq: '40001', decision: 'deny', reason: 'SOMETHING_NEW', card: null })
  })

  it('deny 时即使带了 card 也忽略', async () => {
    aa.override('check', ok([{ qq: '40001', decision: 'deny', reason: 'NOT_BOUND', card: 'x' }]))
    const result = await client().check(GROUP, ['40001'])
    expect(result.ok && result.verdicts.get('40001')?.card).toBeNull()
  })
})

describe('AA 客户端：批量和限速', () => {
  it('checkMany：3001 个 QQ 分两批，去重，请求体里没有 full_roster', async () => {
    const qqs = Array.from({ length: 3001 }, (_, i) => String(100000 + i))
    const result = await client().checkMany(GROUP, [...qqs, qqs[0]])
    expect(result.failed).toEqual([])
    expect(result.verdicts.size).toBe(3001)
    const bodies = aa.checkBodies(GROUP)
    expect(bodies.map((b) => b.qqs.length)).toEqual([3000, 1])
    for (const body of bodies) expect(Object.keys(body)).toEqual(['group_id', 'qqs'])
  })

  it('checkMany：一批失败不影响另一批，失败的 QQ 单独列出', async () => {
    const qqs = Array.from({ length: 3001 }, (_, i) => String(100000 + i))
    aa.override('check', { status: 500, body: '{"ok":false,"error":"internal_error"}' }, 1)
    const result = await client().checkMany(GROUP, qqs, { retryDelays: [] })
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0].qqs).toHaveLength(3000)
    expect(result.verdicts.size).toBe(1)
  })

  it('每分钟上限：超出的排队等到窗口过去，不丢', async () => {
    const throttled: number[] = []
    const limited = new AaClient(app, { baseUrl: aa.baseUrl, keyId: KEY_ID, secret: SECRET, timeoutMs: 2000, perMinute: 2, windowMs: 400, onThrottled: (ms) => throttled.push(ms) })
    const started = Date.now()
    const results = await Promise.all([limited.groups(), limited.groups(), limited.groups()])
    expect(results.every((r) => r.ok)).toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(350)
    expect(throttled).toHaveLength(1)
    expect(aa.count('groups')).toBe(3)
  })

  it('events 能解析，recheck 的 QQ 规范化', async () => {
    aa.addEvent('recheck', '40001')
    aa.addEvent('recheck_all')
    const result = await client().events(0, 200)
    expect(result.ok && result.events).toEqual([{ id: 1, kind: 'recheck', qq: '40001' }, { id: 2, kind: 'recheck_all', qq: '' }])
    expect(result.ok && result.lastId).toBe(2)
    expect(result.ok && result.hasMore).toBe(false)
  })
})
