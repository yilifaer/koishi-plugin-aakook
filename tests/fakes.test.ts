// Smoke test: the fakes work (FakeAA, FakeKook, bots and sessions), so later stages can build on them.

import { Context } from 'koishi'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AaClient } from '../src/aa'
import { KookClient } from '../src/kook'
import { createFakeEnv, FakeEnv, IDS, KEY_ID, SECRET, TEST } from './fakes'

let env: FakeEnv
beforeEach(async () => {
  env = await createFakeEnv()
})
afterEach(async () => {
  await env.stop()
})

describe('FakeAA', () => {
  it('按（群, QQ）给判定，并记录每个请求体', async () => {
    env.aa.addGroup(TEST.memberGroup, 'fixed')
    env.aa.addGroup(TEST.groupA, 'role')
    env.aa.allow(TEST.memberGroup, '10001', '[IGC] 甲')
    env.aa.deny(TEST.groupA, '10001', 'GROUP_ROLE_MISSING')
    const client = new AaClient(env.app, { baseUrl: env.aa.baseUrl, keyId: KEY_ID, secret: SECRET, timeoutMs: 2000 })
    const member = await client.check(TEST.memberGroup, ['10001', '10002'])
    const role = await client.check(TEST.groupA, ['10001'])
    expect(member.ok && member.verdicts.get('10001')?.decision).toBe('allow')
    expect(member.ok && member.verdicts.get('10002')?.reason).toBe('NOT_BOUND')
    expect(role.ok && role.verdicts.get('10001')?.reason).toBe('GROUP_ROLE_MISSING')
    expect(env.aa.checkBodies()).toEqual([
      { group_id: TEST.memberGroup, qqs: ['10001', '10002'] },
      { group_id: TEST.groupA, qqs: ['10001'] },
    ])
  })

  it('可以让某个群的 check 失败 / 404 / 延迟', async () => {
    env.aa.addGroup(TEST.memberGroup, 'fixed')
    env.aa.addGroup(TEST.groupA, 'role')
    env.aa.failGroup(TEST.groupA, { status: 500, body: '{"ok":false,"error":"internal_error"}' })
    const client = new AaClient(env.app, { baseUrl: env.aa.baseUrl, keyId: KEY_ID, secret: SECRET, timeoutMs: 2000 })
    expect((await client.check(TEST.memberGroup, ['10001'])).ok).toBe(true)
    expect((await client.check(TEST.groupA, ['10001'], { retryDelays: [] })).ok).toBe(false)
    env.aa.removeGroup(TEST.memberGroup)
    const gone = await client.check(TEST.memberGroup, ['10001'])
    expect(!gone.ok && gone.status).toBe(404)
  })

  it('如果有人传了 full_roster，假 AA 直接 400（回归会很响）', async () => {
    env.aa.addGroup(TEST.memberGroup, 'fixed')
    const client = new AaClient(env.app, { baseUrl: env.aa.baseUrl, keyId: KEY_ID, secret: SECRET, timeoutMs: 2000 })
    const result = await client.call('check', { group_id: TEST.memberGroup, qqs: [], full_roster: true })
    expect(result.ok).toBe(false)
  })
})

describe('FakeKook', () => {
  it('记录调用、改变成员数据、可注入失败', async () => {
    env.kook.addMember({ id: '1000000001', roles: [] })
    const client = new KookClient({ getBot: () => env.kook })
    await client.grantRole(IDS.guild, '1000000001', TEST.memberRole)
    expect(env.kook.rolesOf('1000000001')).toEqual([Number(TEST.memberRole)])
    env.kook.fail('kickoutGuildUser', '权限不足')
    await expect(client.kick(IDS.guild, '1000000001')).rejects.toThrow('权限不足')
    await client.kick(IDS.guild, '1000000001')
    expect(env.kook.members.size).toBe(0)
  })
})

describe('假机器人和 session', () => {
  it('KOOK 频道消息触发 Koishi 命令，回复被记录', async () => {
    env.app.plugin({
      name: 'cmd',
      apply(ctx: Context) {
        ctx.platform('kook').command('ping').action(() => 'pong')
      },
    })
    await env.settle()
    await env.kookMessage('1000000001', 'ping')
    expect(env.kookBot.textsTo(IDS.channel)).toEqual(['pong'])
    // the same word on QQ does not trigger a command registered under platform('kook')
    await env.qqGroupMessage('10001', 'ping')
    expect(env.qqBot.sent).toHaveLength(0)
  })

  it('KOOK 私聊、QQ 群消息、QQ 私聊都能派发，session 字段正确', async () => {
    const seen: Array<{ platform?: string; selfId?: string; userId?: string; guildId?: string; isDirect: boolean; content?: string }> = []
    env.app.on('message', (session) => {
      seen.push({ platform: session.platform, selfId: session.selfId, userId: session.userId, guildId: session.guildId, isDirect: !!session.isDirect, content: session.content })
    })
    await env.kookMessage('1000000001', '绑定')
    await env.kookDirect('1000000001', '状态')
    await env.qqGroupMessage('10001', 'KOOK-ABC234')
    await env.qqPrivate('10001', '确认 KOOK-ABC234')
    expect(seen).toEqual([
      { platform: 'kook', selfId: IDS.kookBot, userId: '1000000001', guildId: IDS.guild, isDirect: false, content: '绑定' },
      { platform: 'kook', selfId: IDS.kookBot, userId: '1000000001', guildId: undefined, isDirect: true, content: '状态' },
      { platform: 'onebot', selfId: IDS.qqBot, userId: '10001', guildId: IDS.qqGroup, isDirect: false, content: 'KOOK-ABC234' },
      { platform: 'onebot', selfId: IDS.qqBot, userId: '10001', guildId: undefined, isDirect: true, content: '确认 KOOK-ABC234' },
    ])
  })

  it('进服 / 离服 / 机器人被移出事件，带 session.kook.extra.body.joined_at', async () => {
    const events: Array<{ type: string; guildId?: string; userId?: string; joinedAt?: unknown }> = []
    for (const type of ['guild-member-added', 'guild-member-deleted', 'guild-deleted'] as const) {
      env.app.on(type as any, (session: any) => {
        events.push({ type, guildId: session.guildId, userId: session.userId, joinedAt: session.kook?.extra?.body?.joined_at })
      })
    }
    await env.kookJoin('1000000001', { joinedAt: 123 })
    await env.kookLeave('1000000001')
    await env.kookBotRemoved('2999999999')
    expect(events).toEqual([
      { type: 'guild-member-added', guildId: IDS.guild, userId: '1000000001', joinedAt: 123 },
      { type: 'guild-member-deleted', guildId: IDS.guild, userId: '1000000001', joinedAt: undefined },
      { type: 'guild-deleted', guildId: IDS.kookBot, userId: IDS.kookBot, joinedAt: undefined }, // the adapter puts the bot's own id in guildId
    ])
  })

  it('FakeBot 把 at 元素和纯文本区分开（测转义用）', async () => {
    const { h } = await import('koishi')
    await env.qqBot.sendMessage('70001', h.text('<at type="all"/>'))
    await env.qqBot.sendMessage('70001', [h.at('10001')])
    expect(env.qqBot.sent.map((m) => m.elements)).toEqual([[], ['at']])
  })
})
