// The real delivery (makeDeliver): external text is never parsed as message elements / KMarkdown.

import { Logger } from 'koishi'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KookClient } from '../src/kook'
import { makeDeliver } from '../src/notifier'
import { createFakeEnv, FakeEnv, IDS } from './fakes'

let env: FakeEnv
beforeEach(async () => {
  env = await createFakeEnv()
})
afterEach(async () => {
  await env.stop()
})

const logger = new Logger('aakook-test')

describe('makeDeliver', () => {
  it('QQ 群：<at type="all"/> 这样的外部文字是纯文本，不会变成 at 元素', async () => {
    const kook = new KookClient({ getBot: () => env.kook })
    const deliver = makeDeliver(env.app, IDS.qqBot, () => kook, logger)
    const ok = await deliver({ platform: 'onebot', channelId: '70001' }, '新人 <at type="all"/> 来了')
    expect(ok).toBe(true)
    const message = env.qqBot.sent[0]
    expect(message.target).toBe('70001')
    expect(message.elements).toEqual([])
    expect(message.ats).toEqual([])
    expect(message.text).toBe('新人 <at type="all"/> 来了')
  })

  it('KOOK 频道：KMarkdown 特殊字符被转义，(met)all(met) 不会生效', async () => {
    const kook = new KookClient({ getBot: () => env.kook })
    const deliver = makeDeliver(env.app, IDS.qqBot, () => kook, logger)
    const ok = await deliver({ platform: 'kook', channelId: IDS.verifyChannel }, '名字 (met)all(met) *粗体* [链接](http://x)')
    expect(ok).toBe(true)
    expect(env.kook.channel[0].content).toBe(String.raw`名字 \(met\)all\(met\) \*粗体\* \[链接\]\(http://x\)`)
  })

  it('QQ 机器人不在线 / KOOK 机器人不在线：返回 false，不抛错', async () => {
    const deliver = makeDeliver(env.app, '10088', () => null, logger)
    expect(await deliver({ platform: 'onebot', channelId: '70001' }, 'x')).toBe(false)
    expect(await deliver({ platform: 'kook', channelId: IDS.verifyChannel }, 'x')).toBe(false)
  })

  it('发送失败：返回 false', async () => {
    env.qqBot.failSend = true
    const deliver = makeDeliver(env.app, IDS.qqBot, () => null, logger)
    expect(await deliver({ platform: 'onebot', channelId: '70001' }, 'x')).toBe(false)
  })
})
