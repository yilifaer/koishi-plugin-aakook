// K7: operator commands `kookaa.*` (spec 8.2). Only people in `operators`, and only in the `reportTo` channel or a
// private chat with a bot of ours; everybody else gets no answer at all.

import { Context, h, Session } from 'koishi'
import type { Config } from './config'
import { isOperator, parseReportTo } from './config'
import type { GuardControl } from './types'
import { parseTarget, splitMessage } from './util'

const UNLINK_CONFIRM_MS = 60_000
const TARGET_HINT = '参数要带前缀：kook:<KOOK 用户 ID> 或 qq:<QQ 号>（两种 ID 都是数字，不带前缀会撞）'

export function registerCommands(ctx: Context, config: Config, guard: GuardControl, now: () => number = Date.now) {
  const pendingUnlink = new Map<string, { target: string; until: number }>()

  /** Our bots only; private chat, or the channel named in `reportTo`. */
  const allowedPlace = (session: Session): boolean => {
    if (session.platform === 'onebot' ? session.selfId !== config.qqBotId : session.platform === 'kook' ? session.selfId !== config.kookBotId : true) return false
    if (session.platform !== 'onebot' && session.platform !== 'kook') return false
    if (session.isDirect) return true
    const report = parseReportTo(config.reportTo)
    if (!report || report.platform !== session.platform) return false
    const place = session.platform === 'onebot' ? session.guildId ?? session.channelId : session.channelId
    return place === report.channelId
  }

  const allowed = (session?: Session): session is Session =>
    !!session && !!session.userId && isOperator(config, session.platform, session.userId) && allowedPlace(session)

  const reply = (text: string) => {
    const parts = splitMessage(text, 1500)
    return h.text(parts.length > 1 ? parts.map((part, i) => `（${i + 1}/${parts.length}）${part}`).join('\n\n') : text)
  }

  const root = ctx.command('kookaa', 'KOOK 把门：运维命令')
    .action(({ session }) => {
      if (!allowed(session)) return ''
      return reply('kookaa.status 状态｜kookaa.patrol 马上巡检｜kookaa.check <kook:ID|qq:号> 只看不改｜kookaa.unlink <kook:ID|qq:号> 解除关联｜kookaa.pause / kookaa.resume 暂停 / 恢复｜kookaa.kicknow 放行熔断冷静期｜kookaa.card 在验证频道发绑定卡片')
    })

  root.subcommand('.status', '看模式、配置核对、上次巡检')
    .action(async ({ session }) => (allowed(session) ? reply(await guard.statusReport()) : ''))

  root.subcommand('.patrol', '马上巡检一次')
    .action(async ({ session }) => (allowed(session) ? reply(await guard.patrolNow()) : ''))

  root.subcommand('.check <target:string>', '看一个人的关联、判定和倒计时（只看不改）')
    .action(async ({ session }, target) => {
      if (!allowed(session)) return ''
      const parsed = parseTarget(target ?? '')
      if (!parsed) return reply(TARGET_HINT)
      return reply(await guard.inspect(parsed, { full: session.isDirect }))
    })

  root.subcommand('.unlink <target:string>', '解除一个人的关联（要在 60 秒内加 -y 再发一次）')
    .option('yes', '-y 确认执行')
    .action(async ({ session, options }, target) => {
      if (!allowed(session)) return ''
      const parsed = parseTarget(target ?? '')
      if (!parsed) return reply(TARGET_HINT)
      const key = `${session.platform}:${session.userId}`
      const normalized = `${parsed.kind}:${parsed.id}`
      const pending = pendingUnlink.get(key)
      if (!options?.yes) {
        const line = await guard.describeLink(parsed)
        if (!line) return reply('没有找到这个关联。')
        pendingUnlink.set(key, { target: normalized, until: now() + UNLINK_CONFIRM_MS })
        return reply(`要解除：${line}\n确认的话，60 秒内再发一次同样的命令并加 -y：kookaa.unlink ${normalized} -y`)
      }
      if (!pending || pending.target !== normalized || pending.until < now()) {
        return reply(`请先发 kookaa.unlink ${normalized}（不加 -y）看一眼要解除的是谁，60 秒内再加 -y 确认。`)
      }
      pendingUnlink.delete(key)
      return reply(await guard.unlink(parsed, `operator:${session.platform}:${session.userId}`))
    })

  root.subcommand('.pause', '暂停：不再改任何东西')
    .action(async ({ session }) => (allowed(session) ? reply(await guard.pause(`operator:${session.platform}:${session.userId}`)) : ''))

  root.subcommand('.resume', '恢复')
    .action(async ({ session }) => (allowed(session) ? reply(await guard.resume(`operator:${session.platform}:${session.userId}`)) : ''))

  root.subcommand('.card', '在验证频道发一张带按钮的卡片（发完请手动置顶）')
    .action(async ({ session }) => (allowed(session) ? reply(await guard.postCard(`operator:${session.platform}:${session.userId}`)) : ''))

  root.subcommand('.kicknow', '放行熔断冷静期：被拦的人不再顺延，按每小时上限（kickPerHour）立即开始移出')
    .action(async ({ session }) => (allowed(session) ? reply(await guard.kickNow(`operator:${session.platform}:${session.userId}`)) : ''))
}
