import { describe, expect, it } from 'vitest'
import {
  cleanName, fillTemplate, formatBeijing, kookTag, maskId, normalizeId, normalizeKookId, parseTarget, sleep, splitMessage, toHalfWidth,
} from '../src/util'

describe('号码规范化', () => {
  it('QQ 号：数字、全角、空白都接受，不合法返回 null', () => {
    expect(normalizeId(10001)).toBe('10001')
    expect(normalizeId(' １２３４５６ ')).toBe('123456')
    expect(normalizeId('0123456')).toBeNull()
    expect(normalizeId('1234')).toBeNull()
    expect(normalizeId('abc12345')).toBeNull()
    expect(normalizeId(null)).toBeNull()
  })

  it('KOOK ID：纯数字字符串；数字类型转成字符串', () => {
    expect(normalizeKookId('1000000001')).toBe('1000000001')
    expect(normalizeKookId(4000000002)).toBe('4000000002')
    expect(normalizeKookId(' 12 ')).toBe('12')
    expect(normalizeKookId('12a')).toBeNull()
    expect(normalizeKookId('')).toBeNull()
    expect(normalizeKookId(-1)).toBeNull()
  })

  it('打码：保留前 2 后 2', () => {
    expect(maskId('12345678')).toBe('12****78')
    expect(maskId('1234')).toBe('****')
  })

  it('全角转半角', () => {
    expect(toHalfWidth('ＫＯＯＫ－ＡＢ　')).toBe('KOOK-AB')
  })
})

describe('其他小工具', () => {
  it('北京时间显示，与本机时区无关', () => {
    expect(formatBeijing(Date.UTC(2026, 0, 1, 16, 5))).toBe('1月2日 00:05')
    expect(formatBeijing(Date.UTC(2026, 8, 27, 11, 30))).toBe('9月27日 19:30')
  })

  it('模板占位符：缺的保留原样', () => {
    expect(fillTemplate('{a}-{b}', { a: '1' })).toBe('1-{b}')
  })

  it('名字去掉零宽字符；kookTag 带识别号', () => {
    expect(cleanName('\u200Bab\u3164 ')).toBe('ab')
    expect(kookTag({ id: '1', username: 'Bob', identify_num: '0042' })).toBe('Bob#0042')
    expect(kookTag({ id: '1', username: '' })).toBe('1')
  })

  it('目标必须带前缀', () => {
    expect(parseTarget('kook:1000000001')).toEqual({ kind: 'kook', id: '1000000001' })
    expect(parseTarget('QQ:10001')).toEqual({ kind: 'qq', id: '10001' })
    expect(parseTarget('10001')).toBeNull()
    expect(parseTarget('kook:abc')).toBeNull()
  })

  it('长消息在空行 / 换行处切开，每条不超过上限', () => {
    const text = Array.from({ length: 10 }, (_, i) => `第${i}段${'字'.repeat(30)}`).join('\n\n')
    const parts = splitMessage(text, 100)
    expect(parts.length).toBeGreaterThan(1)
    for (const part of parts) expect(Array.from(part).length).toBeLessThanOrEqual(100)
    expect(parts.join('\n\n').replace(/\n+/g, '')).toBe(text.replace(/\n+/g, ''))
  })

  it('sleep 可以被中止', async () => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)
    await expect(sleep(5000, controller.signal)).rejects.toThrow('aborted')
  })
})
