import { Schema } from 'koishi'
import type { ManagedGroup } from './aa'
import type { PolicyConfig } from './types'
import { normalizeId, normalizeKookId } from './util'

export type Mode = 'off' | 'report' | 'sync' | 'enforce'

export interface RoleMapEntry {
  /** KOOK role id (string; the adapter returns numbers). */
  roleId: string
  /** AA role-group (kind `role`) QQ group number. */
  aaGroup: string
  /** For humans only. */
  note: string
}

export interface Config {
  // AA
  aaBaseUrl: string
  keyId: string
  secret: string
  timeoutSeconds: number
  aaPerMinute: number
  bindUrl: string
  // KOOK
  kookBotId: string
  guildId: string
  memberRoleId: string
  memberAaGroup: string
  roleMap: RoleMapEntry[]
  verifyChannelId: string
  whitelist: string[]
  nicknameSync: boolean
  keepUnlinkedRoles: boolean
  // QQ (only receives verification codes)
  qqBotId: string
  qqAcceptGroups: string[]
  qqIgnoreUsers: string[]
  // mode and timing
  mode: Mode
  graceHours: number
  remindBeforeHours: number
  codeMinutes: number
  patrolIntervalHours: number
  eventPollSeconds: number
  // breaker
  breakerCount: number
  breakerPercent: number
  breakerCooldownHours: number
  kickPerHour: number
  // ops
  reportTo: string
  operators: string[]
  // texts
  remindNewTemplate: string
  remindDeniedTemplate: string
  remindLastTemplate: string
  codeTemplate: string
  cardTemplate: string
}

export const DEFAULT_TEXTS = {
  remindNewTemplate:
    '欢迎！本服务器只对联盟成员开放，请在 {deadline}（北京时间）前完成验证：1. 在服务器任意频道发送「绑定」，机器人会私聊你一个验证码；2. 用你在 AA 上绑定的 QQ，在联盟 QQ 群里或私聊 QQ 机器人，单独发送这个验证码。验证码只能用你自己的 QQ 发，不要替别人发。还没在 AA 绑定 QQ 的，请先到 {bindUrl} 绑定。到期未完成会被移出服务器。',
  remindDeniedTemplate:
    '你的联盟身份已失效（{reason}），身份组已收回。请在 {deadline}（北京时间）前处理，否则会被移出服务器。发送「状态」查看详情。',
  remindLastTemplate:
    '还剩 {hours} 小时：请在 {deadline}（北京时间）前完成验证，否则会被移出服务器。验证方法：发送「绑定」拿验证码，再用你自己的 QQ 在联盟 QQ 群里发出。发送「状态」查看原因。',
  codeTemplate:
    '你的验证码：{code}（{minutes} 分钟内有效）。请用你在 AA 上绑定的 QQ，在联盟 QQ 群里或私聊 QQ 机器人，单独发送这一行。不要把验证码发给别人。',
  cardTemplate:
    '**加入联盟 KOOK 服务器**\n本服务器只对联盟成员开放。\n1. 点「获取验证码」，机器人会私聊你一个验证码。\n2. 用你在 AA 绑定的 QQ，把验证码发到联盟 QQ 群，或私聊 QQ 机器人。\n也可以在任意频道发送「绑定」。还没在 AA 绑定 QQ 的，先点「去 AA 绑定 QQ」。',
}

const modeSchema = Schema.union([
  Schema.const('off' as const).description('off：什么都不做'),
  Schema.const('report' as const).description('report：只报告「将会做什么」，不改 KOOK 里的任何东西'),
  Schema.const('sync' as const).description('sync：给 / 收身份组、改昵称、发提醒，不踢人'),
  Schema.const('enforce' as const).description('enforce：以上全部，并移出到期的人'),
])

export const Config: Schema<Config> = Schema.intersect([
  Schema.object({
    aaBaseUrl: Schema.string().role('link').required()
      .description('AA 的网址，例如 `https://auth.example.com`。AA 装在子路径下时连子路径一起写。正式环境必须用 https。'),
    keyId: Schema.string().pattern(/^[\x21-\x7e]{1,64}$/).required()
      .description('密钥编号：AA 的 `local.py` 里 `QQBOT_API_KEYS` 的键。只能用英文、数字和符号，不能有空格。'),
    secret: Schema.string().role('secret').required()
      .description('密钥：`QQBOT_API_KEYS` 里对应的值。可以和 aaqqbot 用同一把，但两边共用每分钟 120 次的额度。'),
    timeoutSeconds: Schema.natural().min(5).max(120).default(30)
      .description('每次请求 AA 最多等多少秒。'),
    aaPerMinute: Schema.natural().min(1).max(120).default(30)
      .description('本插件每分钟最多调用 AA 几次；超出的排队等待，日志里记一行。'),
    bindUrl: Schema.string().role('link').default('')
      .description('成员在 AA 上绑定 QQ 的页面地址，会写进提醒文案里。'),
  }).description('连接 AA'),

  Schema.object({
    kookBotId: Schema.string().default('')
      .description('机器人自己的 KOOK 用户 ID。'),
    guildId: Schema.string().default('')
      .description('要管理的 KOOK 服务器 ID（只管这一个）。'),
    memberRoleId: Schema.string().default('')
      .description('「成员」身份组的 ID。'),
    memberAaGroup: Schema.string().default('')
      .description('「成员」对应的 AA 群号，必须是 AA 里已启用的**固定群**。'),
    roleMap: Schema.array(Schema.object({
      roleId: Schema.string().required().description('KOOK 身份组 ID'),
      aaGroup: Schema.string().required().description('AA 身份组小群的群号'),
      note: Schema.string().default('').description('备注（只给人看）'),
    })).role('table').default([])
      .description('其他身份组：KOOK 身份组和 AA 身份组小群一一对应。AA 判定合格就给，明确不合格就收，其他情况不动。'),
    verifyChannelId: Schema.string().default('')
      .description('「验证」频道的 ID：私聊不通的人会在这里被 @ 提醒。'),
    whitelist: Schema.array(Schema.string()).role('table').default([])
      .description('白名单（KOOK 用户 ID）：永远不会被移出、不会被提醒；身份组照常按 AA 的判定发放。'),
    nicknameSync: Schema.boolean().default(true)
      .description('打开后，合格的人的服务器昵称会被改成 AA 给的名片。'),
    keepUnlinkedRoles: Schema.boolean().default(true)
      .description('打开后，从没关联过的人在倒计时期间保留现有身份组（插件第一次上线时用，否则全服会立刻看不到频道）。'),
  }).description('KOOK 服务器'),

  Schema.object({
    qqBotId: Schema.string().default('')
      .description('QQ 机器人的 QQ 号（只用来收验证码）。'),
    qqAcceptGroups: Schema.array(Schema.string()).role('table').default([])
      .description('在哪些 QQ 群里接受验证码；留空表示机器人所在的所有群。私聊一律接受。'),
    qqIgnoreUsers: Schema.array(Schema.string()).role('table').default([])
      .description('这些 QQ 发的验证码一律不认（例如群里别的机器人）。'),
  }).description('QQ'),

  Schema.object({
    mode: modeSchema.default('report')
      .description('运行模式。上线时按 report → sync → enforce 逐步打开。'),
    graceHours: Schema.natural().min(1).max(720).default(48)
      .description('倒计时长度（小时）：新人进服后、或身份失效后，这么久还没合格就移出。'),
    remindBeforeHours: Schema.natural().min(1).max(168).default(12)
      .description('到期前多少小时发最后一次提醒。'),
    codeMinutes: Schema.natural().min(1).max(120).default(10)
      .description('验证码有效期（分钟）。'),
    patrolIntervalHours: Schema.natural().min(1).max(24).default(6)
      .description('每隔几小时巡检一次整个服务器。'),
    eventPollSeconds: Schema.natural().min(30).max(600).default(60)
      .description('每隔几秒向 AA 拉取一次变化（解绑、退组等）。'),
  }).description('模式与时间'),

  Schema.object({
    breakerCount: Schema.natural().min(1).max(100).default(5)
      .description('熔断阈值人数：冷静期时间窗口内要移出（或首次收回「成员」）的人数超过它，或超过下面的比例（取较小者，至少为 1），这一次一个都不做，只报警。'),
    breakerPercent: Schema.natural().min(1).max(100).default(10)
      .description('熔断阈值比例（占服务器人数的百分比）。'),
    breakerCooldownHours: Schema.natural().min(1).max(72).default(6)
      .description('冷静期（小时），也是统计人数的时间窗口。冷静期满后如果还是那批人，自动放行。'),
    kickPerHour: Schema.natural().min(1).max(100).default(10)
      .description('每小时最多移出几个人，多的留到下一小时。'),
  }).description('熔断'),

  Schema.object({
    reportTo: Schema.string().default('')
      .description('运维报告发到哪里：`onebot:<QQ 群号>` 或 `kook:<频道 ID>`。留空只写日志。KOOK 频道必须只对运维可见。'),
    operators: Schema.array(Schema.string()).role('table').default([])
      .description('能用管理命令的人，写成 `平台:用户ID`，QQ 的写 `onebot:10001`，KOOK 的写 `kook:1000000001`。'),
  }).description('运维'),

  Schema.object({
    remindNewTemplate: Schema.string().role('textarea').default(DEFAULT_TEXTS.remindNewTemplate)
      .description('新人倒计时开始时的提醒。可用 `{deadline}`（北京时间）、`{bindUrl}`。'),
    remindDeniedTemplate: Schema.string().role('textarea').default(DEFAULT_TEXTS.remindDeniedTemplate)
      .description('身份失效时的提醒。可用 `{reason}`、`{deadline}`。'),
    remindLastTemplate: Schema.string().role('textarea').default(DEFAULT_TEXTS.remindLastTemplate)
      .description('到期前的最后提醒。可用 `{hours}`、`{deadline}`。'),
    codeTemplate: Schema.string().role('textarea').default(DEFAULT_TEXTS.codeTemplate)
      .description('发验证码的私聊。可用 `{code}`、`{minutes}`。'),
    cardTemplate: Schema.string().role('textarea').default(DEFAULT_TEXTS.cardTemplate)
      .description('「验证」频道里固定卡片的正文（KMarkdown，原样使用）。可用 `{bindUrl}`。运维发 `kookaa.card` 才会发出新卡片。'),
  }).description('文案'),
]) as Schema<Config>

// ---------------------------------------------------------------- validation (pure)

export interface ConfigProblem {
  /** Config key (or `roleMap[2].aaGroup`). */
  key: string
  message: string
  /** Fatal problems put the plugin into the "config error" state: it does nothing at all. */
  fatal: boolean
}

/** `platform:id` -> parts; null when malformed. */
export function parsePlatformId(value: string): { platform: string; id: string } | null {
  const match = /^([a-z][a-z0-9_-]*):(\S+)$/i.exec((value ?? '').trim())
  return match ? { platform: match[1].toLowerCase(), id: match[2] } : null
}

/** `reportTo` -> destination; null when empty or malformed. */
export function parseReportTo(value: string): { platform: 'onebot' | 'kook'; channelId: string } | null {
  const parsed = parsePlatformId(value)
  if (!parsed) return null
  if (parsed.platform === 'onebot') {
    const id = normalizeId(parsed.id)
    return id ? { platform: 'onebot', channelId: id } : null
  }
  if (parsed.platform === 'kook') {
    const id = normalizeKookId(parsed.id)
    return id ? { platform: 'kook', channelId: id } : null
  }
  return null
}

/** Normalised role map: ids as clean strings, entries with bad ids dropped (validateConfig reports them). */
export function normalizedRoleMap(config: Pick<Config, 'roleMap'>): RoleMapEntry[] {
  const result: RoleMapEntry[] = []
  for (const entry of config.roleMap ?? []) {
    const roleId = normalizeKookId(entry?.roleId)
    const aaGroup = normalizeId(entry?.aaGroup)
    if (roleId && aaGroup) result.push({ roleId, aaGroup, note: entry.note ?? '' })
  }
  return result
}

/** Does this `platform:id` operator list contain the given person? */
export function isOperator(config: Pick<Config, 'operators'>, platform: string, userId: string): boolean {
  return (config.operators ?? []).some((value) => {
    const parsed = parsePlatformId(value)
    return !!parsed && parsed.platform === platform && parsed.id === userId
  })
}

const REQUIRED: Array<[keyof Config, string]> = [
  ['aaBaseUrl', 'AA 的网址'],
  ['keyId', '密钥编号'],
  ['secret', '密钥'],
  ['kookBotId', '机器人的 KOOK 用户 ID'],
  ['guildId', 'KOOK 服务器 ID'],
  ['memberRoleId', '「成员」身份组 ID'],
  ['memberAaGroup', '「成员」对应的 AA 群号'],
  ['verifyChannelId', '「验证」频道 ID'],
  ['qqBotId', 'QQ 机器人的 QQ 号'],
]

/**
 * Check the config itself (no network). An empty list means fine. Fatal problems stop the plugin
 * (spec 2.2 "启动时核对配置"); non-fatal ones (a malformed whitelist entry, a bad `reportTo`) only drop that entry.
 */
export function validateConfig(config: Config): ConfigProblem[] {
  const problems: ConfigProblem[] = []
  const fatal = (key: string, message: string) => problems.push({ key, message, fatal: true })
  const warn = (key: string, message: string) => problems.push({ key, message, fatal: false })

  for (const [key, label] of REQUIRED) {
    const value = config[key]
    if (typeof value !== 'string' || !value.trim()) fatal(key, `缺少必填项：${label}`)
  }
  if (config.aaBaseUrl?.trim() && !/^https?:\/\//i.test(config.aaBaseUrl.trim())) fatal('aaBaseUrl', 'AA 的网址要以 https:// 开头')

  const kookIdKeys = ['kookBotId', 'guildId', 'memberRoleId', 'verifyChannelId'] as const
  for (const key of kookIdKeys) {
    if (config[key]?.trim() && !normalizeKookId(config[key])) fatal(key, `${key} 不是纯数字 ID`)
  }
  if (config.qqBotId?.trim() && !normalizeId(config.qqBotId)) fatal('qqBotId', 'qqBotId 不是合法的 QQ 号')
  if (config.memberAaGroup?.trim() && !normalizeId(config.memberAaGroup)) fatal('memberAaGroup', 'memberAaGroup 不是合法的群号')

  const memberRole = normalizeKookId(config.memberRoleId)
  const memberGroup = normalizeId(config.memberAaGroup)
  const seenRoles = new Set<string>()
  const seenGroups = new Set<string>()
  ;(config.roleMap ?? []).forEach((entry, index) => {
    const at = `roleMap[${index}]`
    const roleId = normalizeKookId(entry?.roleId)
    const aaGroup = normalizeId(entry?.aaGroup)
    if (!roleId) fatal(`${at}.roleId`, `${at} 的身份组 ID 不是纯数字`)
    if (!aaGroup) fatal(`${at}.aaGroup`, `${at} 的 AA 群号不合法`)
    if (roleId) {
      if (roleId === memberRole) fatal(`${at}.roleId`, `${at} 是「成员」身份组，不能放进 roleMap`)
      if (seenRoles.has(roleId)) fatal(`${at}.roleId`, `${at} 的身份组重复`)
      seenRoles.add(roleId)
    }
    if (aaGroup) {
      if (aaGroup === memberGroup) fatal(`${at}.aaGroup`, `${at} 的 AA 群号和「成员」对应的群相同`)
      if (seenGroups.has(aaGroup)) fatal(`${at}.aaGroup`, `${at} 的 AA 群号重复`)
      seenGroups.add(aaGroup)
    }
  })

  ;(config.whitelist ?? []).forEach((value, index) => {
    if (!normalizeKookId(value)) warn(`whitelist[${index}]`, `白名单第 ${index + 1} 项不是纯数字的 KOOK 用户 ID，已忽略`)
  })
  ;(config.qqAcceptGroups ?? []).forEach((value, index) => {
    if (!normalizeId(value)) warn(`qqAcceptGroups[${index}]`, `QQ 群列表第 ${index + 1} 项不是合法的群号，已忽略`)
  })
  ;(config.qqIgnoreUsers ?? []).forEach((value, index) => {
    if (!normalizeId(value)) warn(`qqIgnoreUsers[${index}]`, `QQ 忽略名单第 ${index + 1} 项不是合法的 QQ 号，已忽略`)
  })
  ;(config.operators ?? []).forEach((value, index) => {
    if (!parsePlatformId(value)) warn(`operators[${index}]`, `运维名单第 ${index + 1} 项要写成「平台:用户ID」，已忽略`)
  })
  if (config.reportTo?.trim() && !parseReportTo(config.reportTo)) {
    warn('reportTo', 'reportTo 要写成 onebot:<QQ 群号> 或 kook:<频道 ID>，现在只写日志')
  }
  if (config.remindBeforeHours >= config.graceHours) {
    warn('remindBeforeHours', '最后提醒的提前时间不小于倒计时长度：每个人开始倒计时时就会收到最后提醒')
  }
  return problems
}

export interface GroupCheck {
  /** `member` or the KOOK role id. */
  item: 'member' | string
  aaGroup: string
  ok: boolean
  message: string
}

/**
 * Check the config against AA's `groups` answer: `memberAaGroup` must be an enabled `fixed` group,
 * every `roleMap` group an enabled `role` group. Pure; the caller fetches the groups.
 * A bad member item means the whole plugin must stand still; a bad role item only freezes that role.
 */
export function checkAaGroups(config: Config, groups: ManagedGroup[]): GroupCheck[] {
  const byId = new Map(groups.map((g) => [g.groupId, g]))
  const result: GroupCheck[] = []
  const memberGroup = normalizeId(config.memberAaGroup) ?? ''
  const member = byId.get(memberGroup)
  result.push({
    item: 'member',
    aaGroup: memberGroup,
    ok: !!member && member.kind === 'fixed',
    message: !member ? 'AA 里没有这个群，或者已停用' : member.kind !== 'fixed' ? `这个群在 AA 里是「${member.kind}」类型，「成员」需要固定群（fixed）` : '正常',
  })
  for (const entry of normalizedRoleMap(config)) {
    const group = byId.get(entry.aaGroup)
    result.push({
      item: entry.roleId,
      aaGroup: entry.aaGroup,
      ok: !!group && group.kind === 'role',
      message: !group ? 'AA 里没有这个群，或者已停用' : group.kind !== 'role' ? `这个群在 AA 里是「${group.kind}」类型，身份组需要身份组小群（role）` : '正常',
    })
  }
  return result
}

/** The numbers and ids policy.ts needs, normalised (bad entries dropped; validateConfig reports them). */
export function toPolicyConfig(config: Config): PolicyConfig {
  return {
    mode: config.mode,
    graceMs: config.graceHours * 3600_000,
    remindBeforeMs: config.remindBeforeHours * 3600_000,
    memberRoleId: normalizeKookId(config.memberRoleId) ?? '',
    roleMap: normalizedRoleMap(config),
    whitelist: (config.whitelist ?? []).map((v) => normalizeKookId(v)).filter((v): v is string => !!v),
    nicknameSync: config.nicknameSync,
    keepUnlinkedRoles: config.keepUnlinkedRoles,
    breakerCount: config.breakerCount,
    breakerPercent: config.breakerPercent,
    breakerCooldownMs: config.breakerCooldownHours * 3600_000,
    kickPerHour: config.kickPerHour,
  }
}
