// K2: linking (spec section 9, items 1-10). Real Koishi + memory database + fake KOOK / QQ bots.

import { Context } from 'koishi'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { escapeKmd, KookClient, KookRunner } from '../src/kook'
import { describeStatus, generateCode, LinkService, parseCode, parseConfirm } from '../src/link'
import { extendModels, newMemberRecord, Store } from '../src/store'
import type { Config } from '../src/config'
import type { LinkChange, LinkHooks, StoredResult } from '../src/types'
import { createFakeEnv, FakeBot, FakeEnv, IDS, makeConfig, TEST } from './fakes'

const A = '1000000001'
const B = '1000000002'
const MIN = 60_000

let env: FakeEnv
let store: Store
let service: LinkService
let changes: LinkChange[]
let alerts: string[]
let names: Record<string, string>
let inGuild: Set<string>

async function setup(patch: Partial<Config> = {}) {
  env = await createFakeEnv()
  extendModels(env.app)
  store = new Store(env.app, () => env.clock.now)
  changes = []
  alerts = []
  names = {}
  inGuild = new Set([A, B])
  const hooks: LinkHooks = {
    onLinkChange: async (change) => { changes.push(change) },
    isInGuild: async (id) => inGuild.has(id),
    displayName: async (id) => names[id] ?? `用户${id}#0001`,
    alert: (text) => { alerts.push(text) },
  }
  const kook = new KookClient({ getBot: () => env.kook, runner: new KookRunner({ minWriteGapMs: 0 }) })
  service = new LinkService({
    ctx: env.app as Context,
    config: makeConfig(env.aa.baseUrl, patch),
    store,
    kook: () => kook,
    hooks,
    now: () => env.clock.now,
  })
  service.install()
}

beforeEach(async () => {
  await setup()
})

afterEach(async () => {
  service.dispose()
  await env.stop()
})

/** Ask for a code in the KOOK channel and read it from the private message. */
async function bind(kookId = A): Promise<string> {
  const before = env.kook.directTo(kookId).length
  await env.kookMessage(kookId, '绑定')
  const messages = env.kook.directTo(kookId)
  expect(messages.length).toBe(before + 1)
  const match = /KOOK-[A-Z0-9]{6}/.exec(messages[messages.length - 1])
  expect(match).not.toBeNull()
  return match![0]
}

const qqTexts = () => env.qqBot.sent.map((m) => m.text)

describe('验证码文字', () => {
  it('generateCode 只用规定字母表，6 位', () => {
    for (let i = 0; i < 200; i++) expect(generateCode()).toMatch(/^KOOK-[23456789A-HJKMNP-Z]{6}$/)
  })

  it('parseCode：全角、小写、没有 -、各种破折号都认，前后带字不认', () => {
    expect(parseCode('KOOK-ABC234')).toBe('KOOK-ABC234')
    expect(parseCode('kook-abc234')).toBe('KOOK-ABC234')
    expect(parseCode('KOOKABC234')).toBe('KOOK-ABC234')
    expect(parseCode('ＫＯＯＫ－ＡＢＣ２３４')).toBe('KOOK-ABC234')
    expect(parseCode('KOOK—ABC234')).toBe('KOOK-ABC234')
    expect(parseCode('KOOK–ABC234')).toBe('KOOK-ABC234')
    expect(parseCode('  KOOK-ABC234 \n')).toBe('KOOK-ABC234')
    expect(parseCode('我的码 KOOK-ABC234')).toBeNull()
    expect(parseCode('KOOK-ABC234 谢谢')).toBeNull()
    expect(parseCode('KOOK-ABC23')).toBeNull()
    expect(parseCode('KOOK-ABC2340')).toBeNull()
    expect(parseCode('KOOK-ABC10O')).toBeNull() // 0 1 O are not in the alphabet
  })

  it('parseConfirm', () => {
    expect(parseConfirm('确认 KOOK-ABC234')).toBe('KOOK-ABC234')
    expect(parseConfirm('确认：kook-abc234')).toBe('KOOK-ABC234')
    expect(parseConfirm('确认KOOKABC234')).toBe('KOOK-ABC234')
    expect(parseConfirm('KOOK-ABC234')).toBeNull()
    expect(parseConfirm('确认 KOOK-ABC234 吧')).toBeNull()
  })
})

describe('1. 绑定 → 拿码 → QQ 发码', () => {
  it('KOOK 发「绑定」私聊收到码；QQ 群里用 10001 发 → 关联，码作废，再发无效', async () => {
    const code = await bind()
    await env.qqGroupMessage('10001', code)
    expect(await store.linkByKook(A)).toMatchObject({ qq: '10001' })
    expect(await store.codeOf(code)).toBeNull()
    expect(qqTexts()[0]).toContain('已关联 KOOK 账号 用户1000000001#0001')
    expect(env.kook.directTo(A).at(-1)).toContain(`已关联 QQ ${escapeKmd('10****01')}`)
    expect(changes).toEqual([{ kind: 'created', kookId: A, oldQq: null, newQq: '10001', actor: 'qq' }])
    expect((await store.member(IDS.guild, A))?.everLinked).toBe(true)
    expect((await store.recentAudit(5))[0]).toMatchObject({ action: 'link', kookId: A, qq: '10001' })

    env.qqBot.sent.length = 0
    await env.qqGroupMessage('10001', code)
    expect(qqTexts()).toEqual(['验证码无效或已过期，请在 KOOK 里重新发送「绑定」'])
    expect(changes.length).toBe(1)
  })

  it('码的格式：同一人再发「绑定」，旧码作废', async () => {
    const first = await bind()
    const second = await bind()
    expect(second).not.toBe(first)
    await env.qqGroupMessage('10001', first)
    expect(await store.linkByKook(A)).toBeNull()
    await env.qqGroupMessage('10001', second)
    expect(await store.linkByKook(A)).toMatchObject({ qq: '10001' })
  })

  it('私聊里发「绑定」也行（在服务器里的人）', async () => {
    await env.kookDirect(A, '绑定')
    expect(env.kook.directTo(A).length).toBe(1)
    expect(env.kook.directTo(A)[0]).toMatch(/KOOK-[A-Z0-9]{6}/)
  })

  it('私聊里发「绑定」，但这个人不在服务器里 → 不回应', async () => {
    inGuild.delete(A)
    await env.kookDirect(A, '绑定')
    expect(env.kook.directTo(A)).toEqual([])
    expect(await store.codeOf('x')).toBeNull()
  })

  it('在频道里发「绑定」，私聊成功时频道里只有一条只给他看的提示，没有验证码', async () => {
    const code = await bind()
    expect(env.kook.channel.every((m) => !m.content.includes(code))).toBe(true)
    expect(env.kook.channel.every((m) => m.tempUserId === A)).toBe(true)
  })
})

describe('2. 过期与格式', () => {
  it('码过期 → 无效', async () => {
    const code = await bind()
    env.clock.now += 10 * MIN + 1
    await env.qqGroupMessage('10001', code)
    expect(await store.linkByKook(A)).toBeNull()
    expect(qqTexts()).toEqual(['验证码无效或已过期，请在 KOOK 里重新发送「绑定」'])
  })

  it('全角、小写、没有 -、破折号都能认', async () => {
    for (const [qq, shape] of [['10001', (c: string) => c.toLowerCase()], ['10002', (c: string) => c.replace('-', '')], ['10003', (c: string) => c.replace('-', '—')], ['10004', (c: string) => c.replace(/[A-Z0-9-]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xFEE0))]] as const) {
      const kookId = `100000010${qq.slice(-1)}`
      inGuild.add(kookId)
      const code = await bind(kookId)
      await env.qqGroupMessage(qq, shape(code))
      expect(await store.linkByKook(kookId), `形状 ${qq}`).toMatchObject({ qq })
    }
  })

  it('前后带别的字 → 不认、不回复、不拦截别的插件', async () => {
    const code = await bind()
    const seen: string[] = []
    env.app.middleware((session, next) => {
      seen.push(session.content ?? '')
      return next()
    })
    await env.qqGroupMessage('10001', `我的码是 ${code} 谢谢`)
    await env.qqGroupMessage('10001', `${code}。`)
    expect(env.qqBot.sent).toEqual([])
    expect(seen).toEqual([`我的码是 ${code} 谢谢`, `${code}。`])
    expect(await store.codeOf(code)).not.toBeNull()
  })

  it('真正的码也不会拦截别的插件：它们照样收到消息', async () => {
    const code = await bind()
    const seen: string[] = []
    env.app.middleware((session, next) => {
      seen.push(session.content ?? '')
      return next()
    })
    await env.qqGroupMessage('10001', code)
    expect(seen).toEqual([code])
  })
})

describe('3. 谁的消息被认', () => {
  it('不在 qqAcceptGroups 的群不认，私聊认', async () => {
    service.dispose()
    await env.stop()
    await setup({ qqAcceptGroups: ['40001'] })
    const code = await bind()
    await env.qqGroupMessage('10001', code, { groupId: '40002' })
    expect(await store.linkByKook(A)).toBeNull()
    expect(env.qqBot.sent).toEqual([])
    await env.qqGroupMessage('10001', code, { groupId: '40001' })
    expect(await store.linkByKook(A)).not.toBeNull()
    // private
    const code2 = await bind(B)
    await env.qqPrivate('10002', code2)
    expect(await store.linkByKook(B)).toMatchObject({ qq: '10002' })
  })

  it('别的 QQ 机器人收到的、匿名消息、qqIgnoreUsers、机器人自己 → 不认', async () => {
    service.dispose()
    await env.stop()
    await setup({ qqIgnoreUsers: ['10005'] })
    const code = await bind()
    // another bot (different selfId) receiving the same code
    const other = new FakeBot(env.app as Context, 'onebot', '10098')
    other.online()
    const session = other.session({
      type: 'message', timestamp: env.clock.now, user: { id: '10001' },
      channel: { id: IDS.qqGroup, type: 0 }, guild: { id: IDS.qqGroup }, message: { id: 'o1' },
    })
    session.content = code
    other.dispatch(session)
    await env.settle()
    expect(other.sent).toEqual([])
    await env.qqGroupMessage('10001', code, { anonymous: true })
    await env.qqGroupMessage('10005', code)
    await env.qqGroupMessage(IDS.qqBot, code)
    expect(await store.linkByKook(A)).toBeNull()
    expect(env.qqBot.sent).toEqual([])
    expect(await store.codeOf(code)).not.toBeNull()
  })
})

describe('4. 换绑（QQ 已经关联了另一个 KOOK 账号）', () => {
  it('先不替换，提示私聊确认；确认后替换、通知 A、审计和报告', async () => {
    names[A] = '甲#0001'
    names[B] = '乙#0002'
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(B)
    await env.qqGroupMessage('10001', code)
    expect(await store.linkByKook(A)).toMatchObject({ qq: '10001' })
    expect(await store.linkByKook(B)).toBeNull()
    expect(await store.codeOf(code)).toBeNull() // the code is spent: nobody else can reuse it
    expect(await store.pendingOf(code)).toMatchObject({ kookId: B, qq: '10001' }) // only this QQ can confirm
    expect(qqTexts()).toEqual([`这个 QQ 已关联 KOOK 账号 甲#0001。要改成 乙#0002，请在 10 分钟内私聊 QQ 机器人发送：确认 ${code}`])
    expect(changes).toEqual([])

    // in a group "确认" does nothing
    env.qqBot.sent.length = 0
    await env.qqGroupMessage('10001', `确认 ${code}`)
    expect(env.qqBot.sent).toEqual([])
    expect(await store.linkByKook(B)).toBeNull()

    await env.qqPrivate('10001', `确认 ${code}`)
    expect(await store.linkByKook(B)).toMatchObject({ qq: '10001' })
    expect(await store.linkByKook(A)).toBeNull()
    expect(await store.codeOf(code)).toBeNull()
    expect(env.kook.directTo(A).at(-1)).toContain('已被转到别的 KOOK 账号')
    expect(env.kook.directTo(A).at(-1)).toContain(escapeKmd('10****01'))
    expect(env.kook.directTo(B).at(-1)).toContain('已关联 QQ')
    expect(alerts.length).toBe(1)
    expect(alerts[0]).toContain('甲#0001')
    expect(alerts[0]).toContain('乙#0002')
    expect(alerts[0]).not.toContain('10001')
    const audit = (await store.recentAudit(5)).find((r) => r.action === 'transfer')
    expect(audit).toMatchObject({ kookId: B, qq: '10001', actor: 'qq' })
    expect(changes).toEqual([
      { kind: 'transferred-away', kookId: A, oldQq: '10001', newQq: null, actor: 'qq' },
      { kind: 'created', kookId: B, oldQq: null, newQq: '10001', actor: 'qq' },
    ])
    expect((await store.member(IDS.guild, A))?.everLinked).toBe(true)
  })

  it('确认必须来自同一个 QQ，并且先有过待确认', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(B)
    // never asked: a private "确认" from 10001 is refused
    await env.qqPrivate('10001', `确认 ${code}`)
    expect(env.qqBot.sent.at(-1)!.text).toContain('没有待确认的换绑')
    expect(await store.linkByKook(B)).toBeNull()
    await env.qqGroupMessage('10001', code) // now pending for 10001
    env.qqBot.sent.length = 0
    await env.qqPrivate('10002', `确认 ${code}`) // somebody else
    expect(env.qqBot.sent.at(-1)!.text).toContain('没有待确认的换绑')
    expect(await store.linkByKook(B)).toBeNull()
    expect(await store.linkByKook(A)).toMatchObject({ qq: '10001' })
  })

  it('F4 码作废：别的 QQ 抄下群里的码发出去无效，也不会烧掉待确认；只有同一 QQ 私聊确认有效；重载后待确认仍在', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(B)
    await env.qqGroupMessage('10001', code)
    expect(qqTexts().at(-1)).toContain(`确认 ${code}`)
    env.qqBot.sent.length = 0
    // 10777 sees the code in the group and sends it
    await env.qqGroupMessage('10777', code)
    expect(qqTexts().at(-1)).toContain('无效')
    expect(await store.linkByKook(B)).toBeNull()
    expect(await store.linkByQq('10777')).toBeNull()
    expect(await store.linkByKook(A)).toMatchObject({ qq: '10001' })
    // ... and tries to confirm it in private: refused, and the pending record survives
    await env.qqPrivate('10777', `确认 ${code}`)
    expect(qqTexts().at(-1)).toContain('没有待确认的换绑')
    expect(await store.pendingOf(code)).not.toBeNull()
    // reload: pending lives in the database
    service.dispose()
    service.install()
    await env.qqPrivate('10001', `确认 ${code}`)
    expect(await store.linkByKook(B)).toMatchObject({ qq: '10001' })
    expect(await store.linkByKook(A)).toBeNull()
    expect(await store.pendingOf(code)).toBeNull()
    // the confirmation works once
    await env.qqPrivate('10001', `确认 ${code}`)
    expect(qqTexts().at(-1)).toContain('没有待确认的换绑')
  })

  it('F4 B 重新发「绑定」拿新码：旧码的待确认一起作废', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(B)
    await env.qqGroupMessage('10001', code)
    await bind(B)
    expect(await store.pendingOf(code)).toBeNull()
    await env.qqPrivate('10001', `确认 ${code}`)
    expect(await store.linkByKook(B)).toBeNull()
  })

  it('确认时码已过期 → 无效，不替换', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(B)
    await env.qqGroupMessage('10001', code)
    env.clock.now += 10 * MIN + 1
    await env.qqPrivate('10001', `确认 ${code}`)
    expect(await store.linkByKook(B)).toBeNull()
    expect(await store.linkByKook(A)).not.toBeNull()
  })

  it('同一个 QQ 发自己已关联账号的新码 → 不换，不重复', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(A)
    await env.qqGroupMessage('10001', code)
    expect(qqTexts()[0]).toContain('已经关联')
    expect(changes).toEqual([])
    expect(await store.codeOf(code)).toBeNull()
  })
})

describe('5. KOOK 账号换 QQ', () => {
  it('KOOK A 已关联 10001，再用 10002 发 A 的新码 → 直接换成 10002', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(A)
    await env.qqGroupMessage('10002', code)
    expect(await store.linkByKook(A)).toMatchObject({ qq: '10002' })
    expect(await store.linkByQq('10001')).toBeNull()
    expect(changes).toEqual([{ kind: 'qq-changed', kookId: A, oldQq: '10001', newQq: '10002', actor: 'qq' }])
    expect((await store.recentAudit(5))[0]).toMatchObject({ action: 'relink', kookId: A, qq: '10002' })
    expect(alerts).toEqual([])
  })
})

describe('6. 同一个码并发两次', () => {
  it('只有一个成功', async () => {
    const code = await bind()
    await Promise.all([env.qqGroupMessage('10001', code), env.qqGroupMessage('10002', code)])
    const links = await store.allLinks()
    expect(links.length).toBe(1)
    const texts = qqTexts()
    expect(texts.filter((t) => t.startsWith('✅')).length).toBe(1)
    expect(texts.filter((t) => t.startsWith('验证码无效')).length).toBe(1)
    expect(changes.length).toBe(1)
  })
})

describe('7. 频率限制', () => {
  it('第 6 次「绑定」被拒', async () => {
    for (let i = 0; i < 5; i++) await bind()
    const before = env.kook.directTo(A).length
    await env.kookMessage(A, '绑定')
    const messages = env.kook.directTo(A)
    expect(messages.length).toBe(before + 1)
    expect(messages.at(-1)).toContain('10 分钟后再试')
    expect(messages.at(-1)).not.toMatch(/KOOK-[A-Z0-9]{6}/)
    // after the window it works again
    env.clock.now += 10 * MIN + 1
    await bind()
  })

  it('同一 QQ 第 11 次试码不回复', async () => {
    for (let i = 0; i < 10; i++) await env.qqGroupMessage('10001', 'KOOK-AAAAAA')
    expect(env.qqBot.sent.length).toBe(10)
    await env.qqGroupMessage('10001', 'KOOK-AAAAAA')
    expect(env.qqBot.sent.length).toBe(10)
    // other QQs are not affected
    await env.qqGroupMessage('10002', 'KOOK-AAAAAA')
    expect(env.qqBot.sent.length).toBe(11)
  })

  it('「状态」连发 20 次：只回答 1 次，不调 AA', async () => {
    for (let i = 0; i < 20; i++) await env.kookMessage(A, '状态')
    const replies = env.kook.directTo(A)
    expect(replies.length).toBe(20)
    expect(replies.filter((t) => t.includes('关联的 QQ')).length).toBe(1)
    expect(replies.filter((t) => t.includes('请稍后再试')).length).toBe(19)
    expect(env.aa.checkBodies()).toEqual([])
    env.clock.now += MIN + 1
    await env.kookMessage(A, '状态')
    expect(env.kook.directTo(A).at(-1)).toContain('关联的 QQ')
  })
})

describe('8. 私聊失败', () => {
  it('在频道里发起、私聊失败 → 临时消息；验证码从不出现在普通频道消息里', async () => {
    env.kook.dmBlocked.add(A)
    await env.kookMessage(A, '绑定')
    expect(env.kook.directTo(A)).toEqual([])
    const temp = env.kook.channel.filter((m) => m.tempUserId === A)
    expect(temp.length).toBe(1)
    expect(temp[0].channelId).toBe(IDS.channel)
    const code = /KOOK-[A-Z0-9]{6}/.exec(temp[0].content)![0]
    expect(env.kook.channel.filter((m) => !m.tempUserId).some((m) => m.content.includes(code))).toBe(false)
    // and it works
    await env.qqGroupMessage('10001', code)
    expect(await store.linkByKook(A)).not.toBeNull()
  })

  it('私聊里发起、私聊又失败 → 不发码，码也不留在库里', async () => {
    env.kook.dmBlocked.add(A)
    await env.kookDirect(A, '绑定')
    expect(env.kook.channel).toEqual([])
    expect(env.kook.directTo(A)).toEqual([])
    expect((env.kook.calls.filter((c) => c.method === 'createMessage')).length).toBe(0)
    const rows = await env.app.database.get('aakook_code', {})
    expect(rows).toEqual([])
  })

  it('「状态」私聊失败 → 临时消息', async () => {
    env.kook.dmBlocked.add(A)
    await env.kookMessage(A, '状态')
    expect(env.kook.channel.filter((m) => m.tempUserId === A).length).toBe(1)
  })
})

describe('9. 只认自己的平台和服务器', () => {
  it('onebot 平台发「绑定」「解绑」「状态」不生效', async () => {
    await env.qqGroupMessage('10001', '绑定')
    await env.qqGroupMessage('10001', '解绑')
    await env.qqGroupMessage('10001', '状态')
    await env.qqPrivate('10001', '绑定')
    expect(env.qqBot.sent).toEqual([])
    expect(env.kook.calls).toEqual([])
    expect(await env.app.database.get('aakook_code', {})).toEqual([])
  })

  it('别的 KOOK 服务器、别的机器人、机器人发的消息被忽略', async () => {
    await env.kookMessage(A, '绑定', { guildId: '2999999999' })
    await env.kookMessage(A, '绑定', { isBot: true })
    await env.kookMessage(IDS.kookBot, '绑定')
    expect(env.kook.calls).toEqual([])
    expect(await env.app.database.get('aakook_code', {})).toEqual([])
  })
})

describe('10. 外部输入转义', () => {
  it('KOOK 用户名是 <at type="all"/> → QQ 回复里没有 at 元素', async () => {
    names[A] = '<at type="all"/>'
    const code = await bind()
    await env.qqGroupMessage('10001', code)
    const reply = env.qqBot.sent[0]
    expect(reply.elements).not.toContain('at')
    expect(reply.ats).toEqual([])
    expect(reply.text).toContain('<at type="all"/>')
  })

  it('换绑提示里的名字同样不会变成 at', async () => {
    names[A] = '<at type="all"/>'
    names[B] = '<at id="10002"/>'
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(B)
    await env.qqGroupMessage('10001', code)
    const reply = env.qqBot.sent[0]
    expect(reply.ats).toEqual([])
    expect(reply.text).toContain('<at type="all"/>')
  })

  it('KMarkdown 特殊字符被转义（「状态」里的身份组名）', async () => {
    service.dispose()
    await env.stop()
    await setup({ roleMap: [{ roleId: TEST.roleA, aaGroup: TEST.groupA, note: '**[x](y)**' }] })
    await store.setLink(A, '10001', env.clock.now)
    const result: StoredResult = {
      at: env.clock.now, qq: '10001',
      member: { decision: 'allow', reason: 'OK', card: null },
      roles: { [TEST.roleA]: { decision: 'allow', reason: 'OK', card: null } },
    }
    await store.saveMembers([{ ...newMemberRecord(IDS.guild, A, env.clock.now), lastResult: result }])
    await env.kookMessage(A, '状态')
    const text = env.kook.directTo(A)[0]
    expect(text).toContain(escapeKmd('**[x](y)**'))
    expect(text).toContain('\\*\\*\\[x\\]\\(y\\)\\*\\*')
    expect(text).not.toMatch(/(?<!\\)\*\*/)
  })
})

describe('解绑与运维强制解绑', () => {
  it('「解绑」删除关联、写审计、通知 guard；没有关联时提示', async () => {
    await env.kookMessage(A, '解绑')
    expect(env.kook.directTo(A).at(-1)).toContain('还没有关联')
    expect(changes).toEqual([])

    await store.setLink(A, '10001', env.clock.now)
    await env.kookMessage(A, '解绑')
    expect(await store.linkByKook(A)).toBeNull()
    expect(env.kook.directTo(A).at(-1)).toContain(escapeKmd('10****01'))
    expect(changes).toEqual([{ kind: 'removed', kookId: A, oldQq: '10001', newQq: null, actor: 'self' }])
    expect((await store.recentAudit(5))[0]).toMatchObject({ action: 'unlink', kookId: A, qq: '10001', actor: 'self' })
    expect((await store.member(IDS.guild, A))?.everLinked).toBe(true)
  })

  it('forceUnlink：删关联、审计、触发 hook；没有关联返回 null', async () => {
    expect(await service.forceUnlink(A, 'operator:onebot:10099')).toBeNull()
    await store.setLink(A, '10001', env.clock.now)
    const removed = await service.forceUnlink(A, 'operator:onebot:10099')
    expect(removed).toMatchObject({ kookId: A, qq: '10001' })
    expect(await store.linkByKook(A)).toBeNull()
    expect(changes).toEqual([{ kind: 'removed', kookId: A, oldQq: '10001', newQq: null, actor: 'operator:onebot:10099' }])
    expect((await store.recentAudit(5))[0]).toMatchObject({ action: 'unlink', actor: 'operator:onebot:10099' })
    expect((await store.member(IDS.guild, A))?.everLinked).toBe(true)
  })

  it('onLinkChange 抛错不影响关联', async () => {
    service.dispose()
    await env.stop()
    await setup()
    ;(service as any).deps.hooks.onLinkChange = async () => { throw new Error('boom') }
    const code = await bind()
    await env.qqGroupMessage('10001', code)
    expect(await store.linkByKook(A)).not.toBeNull()
  })
})

describe('describeStatus', () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0)
  const roleNames = { [TEST.memberRole]: '成员', [TEST.roleA]: '身份组 A' }

  it('没有关联：打码、不合格、没有倒计时', () => {
    const text = describeStatus({ link: null, record: null, roleNames })
    expect(text).toContain('还没有关联')
    expect(text).toContain('KOOK 账号还没有关联 QQ')
    expect(text).toContain('倒计时：没有')
  })

  it('已关联、合格、各身份组、倒计时（北京时间）', () => {
    const record = {
      ...newMemberRecord(IDS.guild, A, now), deadline: now + 3600_000, deadlineWhy: 'denied' as const, reason: 'NO_ACCESS',
      lastResult: {
        at: now, qq: '12345678',
        member: { decision: 'deny' as const, reason: 'NO_ACCESS', card: null },
        roles: { [TEST.roleA]: { decision: 'allow' as const, reason: 'OK', card: null } },
      },
    }
    const text = describeStatus({ link: { kookId: A, qq: '12345678', linkedAt: now }, record, roleNames })
    expect(text).toContain('12****78')
    expect(text).not.toContain('12345678')
    expect(text).toContain('不合格（AA 账号没有成员资格）')
    expect(text).toContain('身份组 A：合格')
    expect(text).toContain('1月1日 21:00（北京时间）到期')
  })

  it('判定是给别的 QQ 做的 → 不显示', () => {
    const record = { ...newMemberRecord(IDS.guild, A, now), lastResult: { at: now, qq: '10009', member: { decision: 'allow' as const, reason: 'OK', card: null }, roles: {} } }
    const text = describeStatus({ link: { kookId: A, qq: '10001', linkedAt: now }, record, roleNames })
    expect(text).toContain('还没有判定结果')
  })

  it('AA 无法判断 → 说「暂时无法判断」，不露出内部代码', () => {
    const record = { ...newMemberRecord(IDS.guild, A, now), lastResult: { at: now, qq: '10001', member: { decision: 'unknown' as const, reason: 'AA_FAILED', card: null }, roles: {} } }
    const text = describeStatus({ link: { kookId: A, qq: '10001', linkedAt: now }, record, roleNames })
    expect(text).toContain('暂时无法判断')
    expect(text).not.toContain('AA_FAILED')
  })
})

describe('11. 卡片按钮', () => {
  const BIND = 'aakook:bind'
  const STATUS = 'aakook:status'

  it('点「获取验证码」→ 私聊收到验证码，和文字命令一样；频道里只有一条只给他看的提示；码能用', async () => {
    await env.kookButton(A, BIND)
    const messages = env.kook.directTo(A)
    expect(messages).toHaveLength(1)
    const code = /KOOK-[A-Z0-9]{6}/.exec(messages[0])![0]
    expect(env.kook.channel.every((m) => m.tempUserId === A && !m.content.includes(code))).toBe(true)
    expect(env.kook.channel).toHaveLength(1)
    expect(env.kook.channel[0].content).toContain('验证码已私聊发给你')
    expect(env.kook.channel[0].channelId).toBe(IDS.verifyChannel)

    // the same text as the typed command
    const typed = await bind(B)
    expect(messages[0].replace(/KOOK-[A-Z0-9]{6}/, 'X')).toBe(env.kook.directTo(B).at(-1)!.replace(typed, 'X'))

    await env.qqGroupMessage('10001', code)
    expect(await store.linkByKook(A)).toMatchObject({ qq: '10001' })
  })

  it('点击里只有 body 有服务器和频道（session 上没有）也认', async () => {
    await env.kookButton(A, BIND, { bare: true })
    expect(env.kook.directTo(A)).toHaveLength(1)
    expect(env.kook.channel[0].channelId).toBe(IDS.verifyChannel)
  })

  it('点「获取验证码」私聊失败 → 临时消息只给点击者，没有频道公开消息', async () => {
    env.kook.dmBlocked.add(A)
    await env.kookButton(A, BIND)
    expect(env.kook.directTo(A)).toEqual([])
    expect(env.kook.channel).toHaveLength(1)
    expect(env.kook.channel[0]).toMatchObject({ tempUserId: A, channelId: IDS.verifyChannel })
    expect(env.kook.channel[0].content).toMatch(/KOOK-[A-Z0-9]{6}/)
  })

  it('点「查看我的状态」→ 私聊状态，频道里没有公开消息；私聊失败 → 临时消息', async () => {
    await env.kookButton(A, STATUS)
    expect(env.kook.directTo(A)).toHaveLength(1)
    expect(env.kook.directTo(A)[0]).toContain('关联的 QQ')
    expect(env.kook.channel).toEqual([])

    env.kook.dmBlocked.add(B)
    await env.kookButton(B, STATUS)
    expect(env.kook.channel).toHaveLength(1)
    expect(env.kook.channel[0]).toMatchObject({ tempUserId: B, channelId: IDS.verifyChannel })
  })

  it('别的服务器的点击、机器人的点击、未知按钮 → 忽略，不报错', async () => {
    await env.kookButton(A, BIND, { guildId: '2999999999' })
    await env.kookButton(A, BIND, { isBot: true })
    await env.kookButton(A, 'something:else')
    await env.kookButton(A, '')
    expect(env.kook.calls).toEqual([])
    expect(await env.app.database.get('aakook_code', {})).toEqual([])
  })

  it('按钮和文字命令共用限流：5 次「绑定」（混合）后第 6 次被拒', async () => {
    await env.kookMessage(A, '绑定')
    await env.kookButton(A, BIND)
    await env.kookMessage(A, '绑定')
    await env.kookButton(A, BIND)
    await env.kookButton(A, BIND)
    expect(env.kook.directTo(A).filter((t) => /KOOK-[A-Z0-9]{6}/.test(t))).toHaveLength(5)
    await env.kookButton(A, BIND)
    expect(env.kook.directTo(A).at(-1)).toContain('10 分钟后再试')
    await env.kookMessage(A, '绑定')
    expect(env.kook.directTo(A).at(-1)).toContain('10 分钟后再试')
  })

  it('「状态」按钮和文字命令共用 1 分钟限流', async () => {
    await env.kookButton(A, STATUS)
    await env.kookMessage(A, '状态')
    await env.kookButton(A, STATUS)
    const replies = env.kook.directTo(A)
    expect(replies.filter((t) => t.includes('关联的 QQ'))).toHaveLength(1)
    expect(replies.filter((t) => t.includes('请稍后再试'))).toHaveLength(2)
  })
})

describe('12. QQ 确认消息没发出去：补发一次', () => {
  const FALLBACK = '✅ 关联成功。如果不是你本人操作，请联系管理员'
  const warnings = () => (warn.mock.calls as unknown[][]).map((call) => call.map(String).join(' '))
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn((service as any).logger, 'warn')
  })

  it('关联成功，第一次返回 []：记一行 warn（不含验证码、只有后 3 位），群里补发一次并 @ 对方', async () => {
    const code = await bind()
    env.qqBot.emptySends = 1
    await env.qqGroupMessage('10001', code)
    expect(env.qqBot.attempts).toBe(2)
    expect(env.qqBot.sent).toHaveLength(1)
    expect(env.qqBot.sent[0]).toMatchObject({ text: `@10001 ${FALLBACK}`, ats: ['10001'] })
    const lines = warnings().filter((line) => line.includes('QQ 回复'))
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('001') // group 40001 and QQ 10001 end with 001
    expect(lines[0]).not.toContain(code)
    expect(lines[0]).not.toContain('10001')
    expect(lines[0]).not.toContain('40001')
    expect(await store.linkByKook(A)).toMatchObject({ qq: '10001' }) // the rest still happened
    expect(changes).toHaveLength(1)
  })

  it('第一次发出去了（返回消息 ID）→ 不补发', async () => {
    const code = await bind()
    await env.qqGroupMessage('10001', code)
    expect(env.qqBot.attempts).toBe(1)
    expect(qqTexts()).toHaveLength(1)
    expect(qqTexts()[0]).toContain('已关联 KOOK 账号')
  })

  it('换绑成功（私聊确认）第一次失败：补发一次，私聊里不 @', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(B)
    await env.qqGroupMessage('10001', code)
    env.qqBot.sent.length = 0
    env.qqBot.attempts = 0
    env.qqBot.emptySends = 1
    await env.qqPrivate('10001', `确认 ${code}`)
    expect(await store.linkByKook(B)).toMatchObject({ qq: '10001' })
    expect(env.qqBot.attempts).toBe(2)
    expect(env.qqBot.sent).toEqual([expect.objectContaining({ text: FALLBACK, ats: [] })])
  })

  it('关联成功，验证码是在 QQ 私聊里发的：补发不 @', async () => {
    const code = await bind()
    env.qqBot.emptySends = 1
    await env.qqPrivate('10001', code)
    expect(env.qqBot.attempts).toBe(2)
    expect(env.qqBot.sent).toEqual([expect.objectContaining({ text: FALLBACK, ats: [] })])
  })

  it('补发也失败 → 不再重试，只记日志', async () => {
    const code = await bind()
    env.qqBot.emptySends = 5
    await env.qqGroupMessage('10001', code)
    expect(env.qqBot.attempts).toBe(2)
    expect(env.qqBot.sent).toEqual([])
    expect(warnings().filter((line) => line.includes('没发出去'))).toHaveLength(2)
  })

  it('码无效：回复失败只记日志，不补发', async () => {
    env.qqBot.emptySends = 5
    await env.qqGroupMessage('10001', 'KOOK-ABC234')
    expect(env.qqBot.attempts).toBe(1)
    expect(env.qqBot.sent).toEqual([])
    expect(warnings().filter((line) => line.includes('QQ 回复'))).toHaveLength(1)
  })

  it('need-confirm：回复失败只记日志，不补发', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(B)
    env.qqBot.emptySends = 5
    await env.qqGroupMessage('10001', code)
    expect(env.qqBot.attempts).toBe(1)
  })

  it('同一个 KOOK 账号重复关联（same）：回复失败只记日志，不补发', async () => {
    await store.setLink(A, '10001', env.clock.now)
    const code = await bind(A)
    env.qqBot.emptySends = 5
    await env.qqGroupMessage('10001', code)
    expect(env.qqBot.attempts).toBe(1)
  })

  it('失败发生在首次发送 5 秒之后（可能是超时、其实已发出）→ 不补发', async () => {
    const code = await bind()
    env.qqBot.beforeSend = () => { env.clock.now += 6_000 }
    env.qqBot.emptySends = 5
    await env.qqGroupMessage('10001', code)
    expect(env.qqBot.attempts).toBe(1)
    expect(warnings().filter((line) => line.includes('QQ 回复'))).toHaveLength(1)
  })

  it('send 直接抛异常：当作发送失败，记 warn 并补发一次（不向外抛，关联后面的通知照常）', async () => {
    const send = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(['m1'])
    const session = { isDirect: false, guildId: '40001', userId: '10001', send }
    await expect((service as any).qqReply(session, '✅ 已关联', true)).resolves.toBeUndefined()
    expect(send).toHaveBeenCalledTimes(2)
    expect(warnings().filter((line) => line.includes('QQ 回复'))).toHaveLength(1)
    expect(warnings().join(' ')).not.toContain('boom')
  })

  it('send 抛异常、补发也抛异常：不向外抛，只记日志', async () => {
    const send = vi.fn().mockRejectedValue(new Error('boom'))
    const session = { isDirect: true, guildId: undefined, userId: '10001', send }
    await expect((service as any).qqReply(session, '✅ 已关联', true)).resolves.toBeUndefined()
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('Koishi 吞掉发送异常（返回 []）也算失败：补发一次', async () => {
    const code = await bind()
    env.qqBot.failSend = true
    let calls = 0
    env.qqBot.beforeSend = () => { if (++calls === 2) env.qqBot.failSend = false }
    await env.qqGroupMessage('10001', code)
    expect(calls).toBe(2)
    expect(env.qqBot.sent).toEqual([expect.objectContaining({ text: `@10001 ${FALLBACK}` })])
  })
})
