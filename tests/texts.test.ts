import { describe, expect, it } from 'vitest'
import { DEFAULT_TEXTS } from '../src/config'
import { errorHint, reasonShort, renderCode, renderReminder } from '../src/texts'

describe('文案', () => {
  it('原因说明：AA 的原因码 + 本插件新增的两条', () => {
    expect(reasonShort('NOT_BOUND')).toBe('没有在 AA 绑定 QQ')
    expect(reasonShort('NOT_LINKED')).toBe('KOOK 账号还没有关联 QQ')
    expect(reasonShort('PENDING_VERIFY')).toContain('QQ 绑定卡片')
    expect(reasonShort('SOMETHING_NEW')).toBe('不满足条件（SOMETHING_NEW）')
  })

  it('提醒模板填入北京时间的截止时间和原因', () => {
    const deadline = Date.UTC(2026, 8, 27, 11, 30) // 19:30 Beijing
    const denied = renderReminder(DEFAULT_TEXTS, 'denied', { deadline, reason: 'NO_ACCESS' })
    expect(denied).toContain('AA 账号没有成员资格')
    expect(denied).toContain('9月27日 19:30（北京时间）')
    const last = renderReminder(DEFAULT_TEXTS, 'last', { deadline, hours: 0 })
    expect(last).toContain('还剩 1 小时')
    const fresh = renderReminder(DEFAULT_TEXTS, 'new', { deadline, bindUrl: 'https://auth.example.com/services/' })
    expect(fresh).toContain('https://auth.example.com/services/')
  })

  it('验证码模板', () => {
    expect(renderCode(DEFAULT_TEXTS.codeTemplate, 'KOOK-ABC234', 10)).toContain('KOOK-ABC234（10 分钟内有效）')
  })

  it('AA 错误提示：302 到登录页要说明怎么修', () => {
    expect(errorHint(undefined, 302, '/account/login/')).toContain('APPS_WITH_PUBLIC_VIEWS')
  })
})
