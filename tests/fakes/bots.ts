// Minimal fake bots and session builders. No adapter, no network: a FakeBot is a real Koishi `Bot`
// (so `session.send`, middleware, commands and `ctx.bots` behave for real) whose send methods record messages.
// Sessions are dispatched with `bot.dispatch(session)`, exactly like an adapter does.

import { Bot, Context, h, Universal } from 'koishi'
import HTTP from '@koishijs/plugin-http'
import Memory from '@koishijs/plugin-database-memory'
import { FakeAA } from './aa'
import { FakeKook } from './kook'

export interface SentMessage {
  /** `channel` = a message to a channel / group; `private` = a direct chat. */
  kind: 'channel' | 'private'
  /** Channel id, or the user id for private messages. */
  target: string
  /** Plain text with `<at>` shown as `@id` and other elements as `[type]`. */
  text: string
  /** Ids mentioned with at elements. */
  ats: string[]
  /** Element types other than text (e.g. `at`), to assert nothing got parsed out of plain text. */
  elements: string[]
}

export function flatten(content: h.Fragment): { text: string; ats: string[]; elements: string[] } {
  const ats: string[] = []
  const elements: string[] = []
  let text = ''
  const walk = (list: h[]) => {
    for (const el of list) {
      if (el.type === 'text') text += el.attrs.content ?? ''
      else if (el.type === 'at') {
        const id = String(el.attrs.id ?? el.attrs.type ?? '')
        ats.push(id)
        elements.push('at')
        text += `@${id}`
      } else {
        elements.push(el.type)
        if (el.children?.length) walk(el.children)
        else text += `[${el.type}]`
      }
    }
  }
  walk(h.normalize(content))
  return { text, ats, elements }
}

export class FakeBot extends Bot {
  sent: SentMessage[] = []
  /** Make every send fail. */
  failSend = false
  /** Called for each send before it is recorded (tests can throw to simulate failures per target). */
  beforeSend: ((target: string, text: string) => void) | null = null
  /** How many of the next sends are swallowed: nothing is recorded and `[]` comes back, like Koishi does for a failed send. */
  emptySends = 0
  /** Every send attempt, also the ones that failed. */
  attempts = 0
  private counter = 0

  constructor(ctx: Context, platform: string, selfId: string, public internalApi: any = null) {
    super(ctx as any, { selfId } as any, platform)
    this.selfId = selfId
    this.userId = selfId
    this.internal = internalApi
  }

  async getLogin() {
    return this.toJSON()
  }

  async sendMessage(channelId: string, content: h.Fragment) {
    return this.record('channel', channelId, content)
  }

  async sendPrivateMessage(userId: string, content: h.Fragment) {
    return this.record('private', userId, content)
  }

  async createDirectChannel(userId: string) {
    return { id: `chat-${userId}`, type: Universal.Channel.Type.DIRECT }
  }

  private async record(kind: SentMessage['kind'], target: string, content: h.Fragment) {
    const flat = flatten(content)
    this.attempts++
    this.beforeSend?.(target, flat.text)
    if (this.emptySends > 0) {
      this.emptySends--
      return []
    }
    if (this.failSend) throw new Error('send failed')
    // direct chats of the KOOK fake use channel ids like `chat-<userId>`: report them as private messages to <userId>
    const direct = /^(?:chat-|private:)(\d+)$/.exec(target)
    this.sent.push({ kind: direct ? 'private' : kind, target: direct ? direct[1] : target, ...flat })
    return [`msg-${++this.counter}`]
  }

  /** Text of everything sent to this target (channel id, group id or user id). */
  textsTo(target: string): string[] {
    return this.sent.filter((m) => m.target === target).map((m) => m.text)
  }
}

export interface EnvOptions {
  kookBotId?: string
  qqBotId?: string
  guildId?: string
}

export const IDS = {
  kookBot: '1000000099',
  qqBot: '10099',
  guild: '2000000001',
  channel: '3000000001',
  verifyChannel: '3000000002',
  qqGroup: '40001',
}

export interface FakeEnv {
  app: Context
  aa: FakeAA
  kook: FakeKook
  kookBot: FakeBot
  qqBot: FakeBot
  clock: { now: number }
  /** A guild text-channel message from a KOOK user. */
  kookMessage(userId: string, content: string, options?: { channelId?: string; guildId?: string; isBot?: boolean; username?: string }): Promise<void>
  /** A KOOK direct message to the bot. */
  kookDirect(userId: string, content: string, options?: { isBot?: boolean }): Promise<void>
  /**
   * A click on a card button, built like @satorijs/adapter-kook 4.8.1 does it: type `interaction/button`,
   * `session.event.button.id` = the button's value, `session.userId` is undefined (the click has no `author_id`),
   * the clicker is `session.event.user` (without id), the raw body is `session.kook.extra.body`.
   * `bare`: the session has no guild / channel at all (only the body has them).
   */
  kookButton(userId: string, value: string, options?: { guildId?: string; channelId?: string; isBot?: boolean; bare?: boolean }): Promise<void>
  /** A KOOK `guild-member-added` event; `joinedAt` ends up in `session.kook.extra.body.joined_at`. */
  kookJoin(userId: string, options?: { guildId?: string; joinedAt?: unknown }): Promise<void>
  /** A KOOK `guild-member-deleted` event (the adapter's name for `exited_guild`). */
  kookLeave(userId: string, options?: { guildId?: string }): Promise<void>
  /** The bot itself was removed from a server (`guild-deleted`). */
  kookBotRemoved(guildId: string, type?: string): Promise<void>
  /** A QQ group message. */
  qqGroupMessage(userId: string, content: string, options?: { groupId?: string; anonymous?: boolean }): Promise<void>
  /** A QQ private message to the bot. */
  qqPrivate(userId: string, content: string): Promise<void>
  /** Let pending async handlers finish. */
  settle(): Promise<void>
  stop(): Promise<void>
}

/** Build Koishi with HTTP + memory database + a FakeKook bot and a FakeBot for QQ, plus a FakeAA server. */
export async function createFakeEnv(options: EnvOptions = {}): Promise<FakeEnv> {
  const kookBotId = options.kookBotId ?? IDS.kookBot
  const qqBotId = options.qqBotId ?? IDS.qqBot
  const guildId = options.guildId ?? IDS.guild
  const aa = new FakeAA()
  await aa.start()
  const kook = new FakeKook()
  const clock = { now: Date.now() }

  const app = new Context()
  app.plugin(HTTP as any)
  app.plugin(Memory as any)
  let kookBot!: FakeBot
  let qqBot!: FakeBot
  app.plugin({
    name: 'fake-bots',
    apply(ctx: Context) {
      kookBot = new FakeBot(ctx, 'kook', kookBotId, kook.internal)
      qqBot = new FakeBot(ctx, 'onebot', qqBotId)
    },
  })
  await app.start()
  kookBot.online()
  qqBot.online()

  let messageId = 0
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 15))
  }

  const env: FakeEnv = {
    app, aa, kook, kookBot, qqBot, clock,
    async kookMessage(userId, content, opts = {}) {
      const session = kookBot.session({
        type: 'message',
        timestamp: clock.now,
        user: { id: userId, name: opts.username ?? `用户${userId}` },
        channel: { id: opts.channelId ?? IDS.channel, type: Universal.Channel.Type.TEXT },
        guild: { id: opts.guildId ?? guildId },
        member: { nick: undefined },
        message: { id: `k${++messageId}` },
      })
      session.content = content
      // like the real adapter: whether the author is a bot is only in the raw event (`extra.author.bot`)
      session.setInternal('kook', { extra: { guild_id: opts.guildId ?? guildId, author: { id: userId, bot: opts.isBot === true } } })
      kookBot.dispatch(session)
      await settle()
    },
    async kookDirect(userId, content, opts = {}) {
      const session = kookBot.session({
        type: 'message',
        timestamp: clock.now,
        user: { id: userId, name: `用户${userId}` },
        channel: { id: `chat-${userId}`, type: Universal.Channel.Type.DIRECT },
        message: { id: `k${++messageId}` },
      })
      session.content = content
      session.setInternal('kook', { extra: { author: { id: userId, bot: opts.isBot === true } } })
      kookBot.dispatch(session)
      await settle()
    },
    async kookButton(userId, value, opts = {}) {
      const gid = opts.guildId ?? guildId
      const cid = opts.channelId ?? IDS.verifyChannel
      const session = kookBot.session({
        type: 'interaction/button',
        timestamp: clock.now,
        user: { name: `用户${userId}`, isBot: opts.isBot === true },
        ...(opts.bare ? {} : { guild: { id: gid }, channel: { id: cid, type: Universal.Channel.Type.TEXT } }),
        button: { id: value },
      } as any)
      session.setInternal('kook', {
        target_id: cid,
        extra: {
          type: 'message_btn_click',
          body: {
            value, msg_id: 'card-1', user_id: userId, target_id: cid, channel_type: 'GROUP', guild_id: gid,
            user_info: { id: userId, username: `用户${userId}`, bot: opts.isBot === true },
          },
        },
      })
      kookBot.dispatch(session)
      await settle()
    },
    async kookJoin(userId, opts = {}) {
      const gid = opts.guildId ?? guildId
      const session = kookBot.session({
        type: 'guild-member-added',
        timestamp: clock.now,
        guild: { id: gid },
        user: { id: userId },
      })
      session.setInternal('kook', { target_id: gid, extra: { type: 'joined_guild', body: { user_id: userId, joined_at: opts.joinedAt ?? clock.now } } })
      kookBot.dispatch(session)
      await settle()
    },
    async kookLeave(userId, opts = {}) {
      const gid = opts.guildId ?? guildId
      const session = kookBot.session({
        type: 'guild-member-deleted',
        timestamp: clock.now,
        guild: { id: gid },
        user: { id: userId },
      })
      session.setInternal('kook', { target_id: gid, extra: { type: 'exited_guild', body: { user_id: userId, exited_at: clock.now } } })
      kookBot.dispatch(session)
      await settle()
    },
    async kookBotRemoved(gid, type = 'self_exited_guild') {
      // like the real adapter: `target_id` is the bot itself, so `session.guildId` is the bot's id; the server is in `body.guild_id`
      const session = kookBot.session({ type: 'guild-deleted', timestamp: clock.now, guild: { id: kookBotId }, user: { id: kookBotId } })
      session.setInternal('kook', { target_id: kookBotId, extra: { type, body: { guild_id: gid } } })
      kookBot.dispatch(session)
      await settle()
    },
    async qqGroupMessage(userId, content, opts = {}) {
      const groupId = opts.groupId ?? IDS.qqGroup
      const session = qqBot.session({
        type: 'message',
        timestamp: clock.now,
        user: { id: userId, name: `qq${userId}` },
        channel: { id: groupId, type: Universal.Channel.Type.TEXT },
        guild: { id: groupId },
        message: { id: `q${++messageId}` },
      })
      session.content = content
      if (opts.anonymous) session.setInternal('onebot', { anonymous: { id: 1, name: '匿名' }, sub_type: 'anonymous' })
      qqBot.dispatch(session)
      await settle()
    },
    async qqPrivate(userId, content) {
      const session = qqBot.session({
        type: 'message',
        timestamp: clock.now,
        user: { id: userId, name: `qq${userId}` },
        channel: { id: `private:${userId}`, type: Universal.Channel.Type.DIRECT },
        message: { id: `q${++messageId}` },
      })
      session.content = content
      qqBot.dispatch(session)
      await settle()
    },
    settle,
    async stop() {
      await app.stop()
      await aa.stop()
    },
  }
  return env
}
