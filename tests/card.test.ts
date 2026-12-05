// The bind card: `kookaa.card` posts a card with buttons into the verify channel; clicks work in every mode.

import { afterEach, describe, expect, it } from 'vitest'
import { buildCard } from '../src/card'
import { registerCommands } from '../src/commands'
import type { Config } from '../src/config'
import { Guard } from '../src/guard'
import { KookRunner } from '../src/kook'
import { extendModels } from '../src/store'
import { createFakeEnv, FakeEnv, IDS, makeConfig, TEST } from './fakes'

const OPERATOR = '10777'
const A = '1000000001'

let env: FakeEnv
let guard: Guard

async function setup(patch: Partial<Config> = {}) {
  env = await createFakeEnv()
  extendModels(env.app)
  env.aa.addGroup(TEST.memberGroup, 'fixed')
  env.aa.addGroup(TEST.groupA, 'role')
  env.aa.addGroup(TEST.groupB, 'role')
  const config = makeConfig(env.aa.baseUrl, {
    mode: 'report', bindUrl: 'https://auth.example.com/bind', reportTo: `onebot:${TEST.reportGroup}`, operators: [`onebot:${OPERATOR}`], ...patch,
  })
  guard = new Guard(env.app, config, { now: () => env.clock.now, timers: false, runner: new KookRunner({ minWriteGapMs: 0, sleep: async () => {} }), aaRetryDelays: [] })
  registerCommands(env.app, config, guard, () => env.clock.now)
  guard.install()
  await guard.ready
  return config
}

afterEach(async () => {
  guard.dispose()
  await env.stop()
})

const replies = () => env.qqBot.sent.map((m) => m.text)

describe('buildCard', () => {
  it('三个按钮，value 和样式对；bindUrl 空时只有两个', async () => {
    const config = await setup()
    const [card] = JSON.parse(buildCard(config))
    expect(card.type).toBe('card')
    const [section, group] = card.modules
    expect(section.type).toBe('section')
    expect(section.text).toMatchObject({ type: 'kmarkdown' })
    expect(section.text.content).toContain('点「获取验证码」')
    // `{bindUrl}` is filled, the rest of the owner's KMarkdown is left as it is
    const custom = JSON.parse(buildCard({ ...config, cardTemplate: '**去** (met)all(met) {bindUrl}' }))[0].modules[0].text.content
    expect(custom).toBe('**去** (met)all(met) https://auth.example.com/bind')
    expect(group.type).toBe('action-group')
    expect(group.elements.map((e: any) => [e.text.content, e.theme, e.click, e.value])).toEqual([
      ['获取验证码', 'primary', 'return-val', 'aakook:bind'],
      ['查看我的状态', 'info', 'return-val', 'aakook:status'],
      ['去 AA 绑定 QQ', 'secondary', 'link', 'https://auth.example.com/bind'],
    ])
    const noUrl = JSON.parse(buildCard({ ...config, bindUrl: '' }))[0].modules[1].elements
    expect(noUrl.map((e: any) => e.value)).toEqual(['aakook:bind', 'aakook:status'])
  })
})

describe('kookaa.card', () => {
  it('运维在私聊发 → 验证频道出现一张卡片（type 10），回复带消息 ID 和置顶提示', async () => {
    await setup()
    await env.qqPrivate(OPERATOR, 'kookaa.card')
    expect(env.kook.channel).toHaveLength(1)
    expect(env.kook.channel[0]).toMatchObject({ channelId: IDS.verifyChannel, type: 10 })
    expect(env.kook.channel[0].tempUserId).toBeUndefined()
    expect(JSON.parse(env.kook.channel[0].content)[0].type).toBe('card')
    expect(replies()).toHaveLength(1)
    expect(replies()[0]).toContain('已在验证频道发出卡片，请手动置顶；旧卡片可以删掉')
    expect(replies()[0]).toContain('c1')
  })

  it('非运维、不在 reportTo 的群 → 不回应也不发卡片；reportTo 群里可以', async () => {
    await setup()
    await env.qqPrivate('10555', 'kookaa.card')
    await env.qqGroupMessage(OPERATOR, 'kookaa.card', { groupId: '55555' })
    expect(replies()).toEqual([])
    expect(env.kook.channel).toEqual([])
    await env.qqGroupMessage(OPERATOR, 'kookaa.card', { groupId: TEST.reportGroup })
    expect(env.kook.channel).toHaveLength(1)
  })

  it('verifyChannelId 为空 → 不发，说明原因和怎么改', async () => {
    await setup({ verifyChannelId: '' })
    await env.qqPrivate(OPERATOR, 'kookaa.card')
    expect(env.kook.channel).toEqual([])
    expect(replies()[0]).toContain('verifyChannelId')
    expect(replies()[0]).toContain('配置')
  })

  it('KOOK 不在线 → 不发，说明原因', async () => {
    await setup()
    env.kookBot.offline()
    await env.qqPrivate(OPERATOR, 'kookaa.card')
    expect(env.kook.channel).toEqual([])
    expect(replies()[0]).toContain('KOOK 机器人不在线')
  })

  it('KOOK 拒绝发送 → 回复失败原因', async () => {
    await setup()
    env.kook.fail('createMessage', '没有权限')
    await env.qqPrivate(OPERATOR, 'kookaa.card')
    expect(replies()[0]).toContain('没有发出')
    expect(replies()[0]).toContain('没有权限')
  })

  it('mode 是 off 也能发（运维显式命令）', async () => {
    await setup({ mode: 'off' })
    await env.qqPrivate(OPERATOR, 'kookaa.card')
    expect(env.kook.channel).toHaveLength(1)
    expect(replies()[0]).toContain('已在验证频道发出卡片')
  })
})

describe('off 模式下按钮和文字命令一样', () => {
  it('「绑定」文字能拿码，按钮也能', async () => {
    await setup({ mode: 'off' })
    await env.kookMessage(A, '绑定')
    await env.kookButton(A, 'aakook:bind')
    const codes = env.kook.directTo(A).filter((t) => /KOOK-[A-Z0-9]{6}/.test(t))
    expect(codes).toHaveLength(2)
  })
})
