import { Context } from 'koishi'
import { Config } from './config'
import { registerCommands } from './commands'
import { Guard } from './guard'
import { extendModels } from './store'

export const name = 'aakook'

// Database: countdowns, links, cursor and pause state must survive reloads. http: calls AA.
export const inject = { required: ['database', 'http'] }

export { Config }

export const usage = `
配合 AllianceAuth 插件 **aa-qqbot** 给 KOOK 服务器把门：成员在 KOOK 里拿验证码、用自己的 QQ 发出，机器人按 AA 的判定发放身份组、同步昵称，到期未通过的人会被移出。

默认是 **report（只报告）** 模式，不会改动服务器里的任何东西。详细说明见 [README](https://github.com/yilifaer/koishi-plugin-aakook#readme)。
`

export function apply(ctx: Context, config: Config) {
  extendModels(ctx)
  const guard = new Guard(ctx, config)
  guard.install() // with a config error it only logs and alerts: nothing else is started
  registerCommands(ctx, config, guard)
  ctx.on('dispose', () => guard.dispose())
}
