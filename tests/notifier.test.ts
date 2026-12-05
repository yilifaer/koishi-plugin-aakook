import { Logger } from 'koishi'
import { describe, expect, it } from 'vitest'
import { maskQq, MAX_MESSAGES_PER_HOUR, Notifier, pack, type ReportTarget } from '../src/notifier'

const logger = new Logger('aakook-test')

function setup(reportTo = 'onebot:70001') {
  const sent: Array<{ target: ReportTarget; text: string }> = []
  let ok = true
  const clock = { now: 1_000_000 }
  const notifier = new Notifier(async (target, text) => {
    sent.push({ target, text })
    return ok
  }, logger, () => reportTo, () => clock.now)
  return { notifier, sent, clock, setOk: (value: boolean) => { ok = value } }
}

describe('Notifier', () => {
  it('QQ 号打码', () => {
    expect(maskQq('12345678')).toBe('12****78')
  })

  it('几条报告合并成一条；重复的只发一次', async () => {
    const { notifier, sent } = setup()
    notifier.push('⚠️ 一')
    notifier.push('⚠️ 二')
    notifier.push('⚠️ 一')
    await notifier.flush()
    expect(sent).toHaveLength(1)
    expect(sent[0].text).toBe('⚠️ 一\n\n⚠️ 二')
    expect(sent[0].target).toEqual({ platform: 'onebot', channelId: '70001' })
    notifier.dispose()
  })

  it('reportTo 可以是 KOOK 频道；留空或写错只写日志', async () => {
    const kook = setup('kook:3000000001')
    kook.notifier.push('hi')
    await kook.notifier.flush()
    expect(kook.sent[0].target).toEqual({ platform: 'kook', channelId: '3000000001' })
    const none = setup('')
    none.notifier.push('hi')
    await none.notifier.flush()
    expect(none.sent).toHaveLength(0)
    none.notifier.dispose()
  })

  it(`每小时最多 ${MAX_MESSAGES_PER_HOUR} 条，超出的只写日志，下一条带「之前有 N 条」`, async () => {
    const { notifier, sent, clock } = setup()
    for (let i = 0; i < MAX_MESSAGES_PER_HOUR + 2; i++) {
      notifier.push(`第${i}条`)
      await notifier.flush()
    }
    expect(sent).toHaveLength(MAX_MESSAGES_PER_HOUR)
    clock.now += 3600_001
    notifier.push('新的一条')
    await notifier.flush()
    expect(sent).toHaveLength(MAX_MESSAGES_PER_HOUR + 1)
    expect(sent[MAX_MESSAGES_PER_HOUR].text).toContain('之前有 2 条')
  })

  it('发送失败不重发，下一条会提示漏发', async () => {
    const { notifier, sent, setOk } = setup()
    setOk(false)
    notifier.push('第一条')
    await notifier.flush()
    setOk(true)
    notifier.push('第二条')
    await notifier.flush()
    expect(sent).toHaveLength(2)
    expect(sent[1].text).toContain('之前有 1 条')
    expect(sent[1].text.match(/第一条/g)).toBeNull()
  })

  it('pack：太长的单条报告切开并带序号', () => {
    const long = Array.from({ length: 40 }, (_, i) => `第${i}行${'字'.repeat(30)}`).join('\n')
    const parts = pack([long], 300)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts[0]).toMatch(/^（1\/\d+）/)
  })
})
