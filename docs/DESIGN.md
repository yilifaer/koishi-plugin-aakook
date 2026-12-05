# koishi-plugin-aakook 设计与接口约定

> 这份文档是写给并行开发的几位实现者看的合同：`link.ts`（K2）和 `policy.ts`（K3–K5）可以同时写、互不冲突；`guard.ts`（K6）、`commands.ts`（K7）、`index.ts` 在它们之后接上。
> 业务规则的权威来源是 `改动清单-KOOK插件.md`（下称「规格」）。本文只定义**模块边界、数据类型、函数签名**，以及规格里没写清楚、这里替你定下来的几个细节。
> 所有共享类型都在 `src/types.ts`，这里的 TypeScript 片段只是摘要，**以 `src/types.ts` 为准**。

## 1. 模块划分

| 文件 | 阶段 | 状态 | 作用 |
|---|---|---|---|
| `src/aa.ts` `signing.ts` `util.ts` `texts.ts` | K1 | 已完成 | 复制自 aaqqbot：AA 客户端（只留 `groups` / `check` / `events`）、签名、小工具、中文文案。`check(groupId, qqs, opts?)`，请求体固定 `{ group_id, qqs }`，类型上传不进 `full_roster`。`checkMany` 自动去重、3000 一批 |
| `src/config.ts` | K1 | 已完成 | `Config` / Schema、`validateConfig()`、`checkAaGroups()`、`toPolicyConfig()`、`parseReportTo()`、`isOperator()` |
| `src/store.ts` | K1 | 已完成 | 五张表和读写函数（`Store`），`kvKeys`（所有 kv 键名） |
| `src/kook.ts` | K1 | 已完成 | `KookClient`（实现 `KookApi`）、`KookRunner`（写间隔、429 重试）、`FailureLog`（失败去重）、`escapeKmd`、`mentionKmd`、`markAdmins`、`sanitizeJoinedAt` |
| `src/notifier.ts` | K1 | 已完成 | `Notifier`（按 `平台:频道` 发运维报告）、`makeDeliver`、`maskQq` |
| `src/types.ts` | K1 | 已完成 | 本文的所有共享类型 |
| `tests/fakes/` | K1 | 已完成 | `FakeAA`、`FakeKook`、`FakeBot`、`createFakeEnv`、`makeConfig` |
| `src/link.ts` | **K2** | 待写 | KOOK 命令「绑定」「解绑」「状态」、QQ 收码、换绑确认 |
| `src/policy.ts` | **K3–K5** | 待写 | 纯函数：判定结果 + 当前状态 → 动作计划 |
| `src/guard.ts` | K6 | 待写 | 调度：巡检、事件轮询、10 分钟检查、进服 / 离服；调 AA、调 policy、执行计划 |
| `src/commands.ts` | K7 | 待写 | 运维管理命令 `kookaa.*` |
| `src/index.ts` | K6/K7 | 占位 | 现在只注册数据表并核对配置；最后接上上面所有模块 |

### 1.1 谁能改哪些文件（避免并行冲突）

- K2 的实现者只写：`src/link.ts`、`tests/link.test.ts`（可加 `tests/fakes/` 里**新的**文件）。
- K3–K5 的实现者只写：`src/policy.ts`、`tests/policy.test.ts`。
- 上表里标「已完成」的文件对并行实现者是**只读**的。需要改（比如缺一个字段、缺一个工具函数）时：只能**追加**新的导出，不改已有签名；并在最终回报里列出追加了什么。需要改已有类型 / 签名时，停下来在回报里提，不要自己改。
- `types.ts` 里的 `PlanInput` / `PlanResult` / `PersonPlan` 是 policy 与 guard 之间的合同；`LinkDeps` / `LinkHooks` / `LinkChange` 是 link 与 guard 之间的合同。

### 1.2 依赖方向

```
index.ts ─▶ guard.ts ─▶ policy.ts      (纯函数，只依赖 types / config / util / texts)
        │         └──▶ link.ts hooks   (guard 实现 LinkHooks)
        ├─▶ link.ts  ─▶ store / kook(KookApi) / notifier / texts
        └─▶ commands.ts ─▶ guard (GuardControl)
policy.ts 不 import koishi、不读时钟、不碰数据库、不发请求。
link.ts 不 import guard.ts / policy.ts。
```

## 2. 数据表与 kv 键（已在 store.ts）

六张表：`aakook_link`（kookId 主键，qq 唯一）、`aakook_code`、`aakook_pending`（换绑待确认：code、kookId、qq、expiresAt；码作废后只有这个 QQ 能私聊确认）、`aakook_member`（guildId + kookId 主键）、`aakook_kv`、`aakook_audit`。
`MemberRecord`（`types.ts`）比规格多几个字段，含义不能少：

- `deadlineStart`：这次倒计时的起点（「最后提醒晚于倒计时开始」这条踢人规则需要它）；
- `releasedKick` / `releasedRevoke`：已被踢人熔断 / 收回「成员」熔断放行，两个标记各管各的；
- `extendedAt`：这次倒计时最近一次顺延的时间（同一次倒计时只顺延一次，新的闸门之后可以再顺延）；
- `returnExtendedAt`：这次倒计时给「离开后又回来的人」的那一次顺延的时间（和 `extendedAt` 分开计，开始新倒计时时清空）；
- 其余字段同规格 2.3。`finalRemindedAt` / `newRemindedAt` **只在提醒真的送达后**才由 guard 写入，policy 不写。

kv 键名全部来自 `kvKeys`（带 `guildId` 的键换服务器后自然失效）：`cursor:<AA 网址>`、`paused:<guildId>`、`hold:<guildId>`（`HoldState`）、`activeSince:<guildId>`、`memberCount:<guildId>`、`lastPatrol:<guildId>`、`groups:<AA 网址>`、`failures:<guildId>`（`FailureLog.toJSON()`，每条带时间，24 小时过期）、`enforceSince:<guildId>`（切到 enforce 的时刻）、`resumedAt:<guildId>`（恢复的时刻）、`blockedAt:<guildId>`（配置错误 / 模式 off 期间留下，下一批变成 `resumedAt`）、`notes:<guildId>`（「人 + 原因」的提示去重，一天一次）。

审计动作名见 `types.ts` 的 `AuditAction`。**熔断只数两种审计**：`kick`（踢人）和 `revoke-member`（首次收回「成员」）；已放行的人记 `kick-released` / `revoke-member-released`，不进窗口（`kickPerHour` 数 `kick` + `kick-released`），窗口 = `breakerCooldownHours`，所有路径共用一个计数（用 `store.countAudit(['kick','revoke-member'], since)` 之类取得，分别数）。

## 3. link.ts（K2）

```ts
export const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
/** 全角转半角、各种破折号当 '-'、不分大小写；整条消息必须是 KOOK-?XXXXXX，返回 'KOOK-XXXXXX'，否则 null。 */
export function parseCode(text: string): string | null
/** crypto.randomInt，6 位，返回 'KOOK-XXXXXX'。 */
export function generateCode(): string
/** 'KOOK-ABC234' 之外的确认消息：「确认 KOOK-ABC234」→ 'KOOK-ABC234'，否则 null。 */
export function parseConfirm(text: string): string | null
/** 状态命令的文字（纯函数，方便测试）：QQ 打码、成员判定、各身份组、倒计时（北京时间）。 */
export function describeStatus(input: { link: LinkRecord | null; record: MemberRecord | null; roleNames: Record<string, string> }): string

export class LinkService {
  constructor(deps: LinkDeps)               // LinkDeps 在 types.ts
  /** 注册 ctx.platform('kook') 下的「绑定」「解绑」「状态」命令、卡片按钮监听（interaction/button），和 onebot 消息监听。返回前不做任何网络请求。 */
  install(): void
  dispose(): void
  /** 运维强制解绑（commands.ts 的 kookaa.unlink 调它）：删关联、写审计、触发 hooks.onLinkChange。返回被删的关联。 */
  forceUnlink(kookId: string, actor: string): Promise<LinkRecord | null>
}
```

K2 必须遵守的合同：

1. **只处理自己的平台和服务器**（规格 2.1）：KOOK 侧要求 `session.platform === 'kook' && session.selfId === config.kookBotId`；频道消息还要 `session.guildId === config.guildId`；私聊要 `await hooks.isInGuild(userId)`。QQ 侧 `platform === 'onebot' && selfId === config.qqBotId`。命令用 `ctx.platform('kook')` 注册。
2. **QQ 收码中间件不能拦截、不能影响别的插件**：不匹配的消息直接 `return next()`；匹配的消息处理后也要 `next()`（或者用 `ctx.on('message')` 而不是中间件）。测试里必须有「前后带别的字 → 不回复、其他插件照常收到」。
3. 收码串行（简单的 Promise 锁），先 `store.takeCode`，成功才继续。QQ = `session.userId`。
4. 关联建好 / 改 / 删之后：写审计（`link` / `relink` / `unlink` / `transfer`）、`store.ensureMember` 并把 `everLinked` 置 `true`（建立关联时）、调用 `await deps.hooks.onLinkChange(change)`（guard 会马上重判，**不受进服限频**）。换绑要发 `hooks.alert(...)`（进运维报告，QQ 打码）。
5. 所有发出的消息里，外部输入（KOOK 用户名、`name#识别号`）：QQ 回复用 `h.text()` 包裹后再和模板拼接；发给 KOOK 的（`kook.sendDirect` / `sendTemp`）用 `escapeKmd()`。验证码**只**走 `sendDirect`，失败才 `sendTemp`（仅限在频道里发起时）；私聊里发起且私聊失败 → 不发码，写一行日志。验证码不得出现在任何普通频道消息里。
6. 频率：同一 KOOK 用户 10 分钟 ≤ 5 次拿码；同一 QQ 10 分钟 ≤ 10 次试码（超了不再回复）；「状态」同一人每分钟 ≤ 1 次；「状态」用 `record.lastResult`，10 分钟内不触发 AA（K2 不调 AA，只读库）。
7. 时钟全部用 `deps.now()`，不要直接 `Date.now()`。
8. **卡片按钮**（`card.ts` 的 `buildCard`，`kookaa.card` 发出）：按钮的 `value` 是 `aakook:bind` / `aakook:status`。`ctx.on('interaction/button')` 只处理 kook 平台、本机器人、这两个 value，其他一律忽略。适配器 4.8.1 的事实：点击事件的 `session.userId` 是 `undefined`（点击没有 `author_id`），点击者在 `session.event.user`（和 `session.kook.extra.body.user_id`），服务器和频道取 `session.guildId || body.guild_id`、`session.channelId || body.target_id`；`body.user_info.bot === true` 忽略。点击者 ID 依次取 `session.userId`、`session.event.user.id`、`body.user_id`。文字命令和按钮共用同一个 `admit()`（平台、机器人、服务器、私聊在服务器里的检查）和同一组 `bind()` / `status()`，所以限流、私聊 → 临时消息兜底、文案完全相同；`mode` 为 `off` 时和文字命令一样（link 不看模式）。

## 4. policy.ts（K3–K5）

```ts
export function planBatch(input: PlanInput): PlanResult      // 类型 PlanBatchFn
/** threshold = max(1, min(breakerCount, floor(memberCount × breakerPercent / 100)))；memberCount 为 null 时返回 0（不放行任何踢人）。 */
export function breakerThreshold(memberCount: number | null, config: Pick<PolicyConfig, 'breakerCount' | 'breakerPercent'>): number
```

纯函数：同样的输入永远得到同样的输出。不读时钟（只用 `input.now`）、不碰数据库、不发请求、不 import koishi。`toPolicyConfig(config)` 在 `config.ts`。

### 4.1 输入输出（摘自 types.ts）

- **输入** `PlanInput { now, source, config: PolicyConfig, people: PersonInput[], guild: GuildContext }`
  - `PersonInput`：`kookId`、`member: KookMember | null`（`null` = 不在服务器，policy 不动他）、`record: MemberRecord | null`、`firstSeenAtHint`、`qq`、`memberResult`（成员群的 AA 答案，没关联为 `null`）、`roleResults`（roleMap 身份组 → 答案；缺 key = 没拿到，不动）、`fresh`（这一轮刚判定过，踢人要求为 true）。
  - `GroupResult { decision: 'allow' | 'deny' | 'unknown', reason, card }`：AA 的 `review`、调用失败、没拿到答案、这一项配置有错，**全部**是 `unknown`，**什么都不动**。guard 负责把 AA 的结果换成它。
  - `GuildContext`：`memberCount`（最近一次**完整**巡检的服务器人数，`null` = 从没有）、`listComplete`、`windowKicks`、`windowRevokes`、`kicksLastHour`、`hold`（冷静状态）、`activeSince`。
- **输出** `PlanResult { people: PersonPlan[], hold: HoldState | null, alerts: PlanAlert[], roundSkipped: string | null, counts }`
  - `PersonPlan`：`grant[]`、`revoke[]`（只会含「成员」身份组和 roleMap 里的身份组）、`nickname`（新昵称或 `null`）、`countdown`（`none | started | cleared | extended`）、`remind`（`new | denied | last | null`）、`kick`（布尔）、`record`（执行后要存的完整记录）、`withheld[]`（想做但被拦下的原因）、`note`（需要人处理时给报告的一行）。
  - `hold`：**总是返回**要存的冷静状态（`null` = 没有）。`roundSkipped` 非空 = 整轮不写（unknownHeavy 或成员列表不完整），此时每个 `PersonPlan` 都是空动作。

### 4.2 policy 的规则（对应规格 4.2、5、6，逐条要有单元测试）

1. **模式**：`off` → 全部空动作；`report` → 同样算出动作，但全部放进 `withheld: ['mode']`、不开始倒计时、不写 `deadline`（只补 `firstSeenAt`，其他字段不变）；`sync` → 给 / 收 / 昵称 / 倒计时 / 提醒，**不踢**（`kick` 恒为 `false`，`withheld` 里记 `mode`）；`enforce` → 全部。
2. **受保护的人**（机器人、服务器主、有管理员权限的身份组、白名单）：`outcome: 'protected'`；身份组照常按 AA 给 / 收（规格 2.2 `whitelist` 说明）；**永不踢、永不提醒**；是否开始倒计时：开始但永远不会踢也不会提醒是危险的，所以**不开始倒计时**。
3. **成员群 `allow`**：没有「成员」就给；roleMap 逐项 `allow` 给、`deny` 收、`unknown` / 没答案不动；`nicknameSync` 开、`card` 非空、与当前昵称不同（`nickname === null` 当作不同）、长度在 2–64 个字符 → `nickname`；清除倒计时（`countdown: 'cleared'`，两个放行标记也清掉）。
4. **成员群 `deny`（已关联）**：收回「成员」和 roleMap 全部身份组；没在倒计时 → 开始（`denied`，起点 = `now`，`deadline = now + graceMs`），发 `denied` 提醒；已在倒计时 → **保留原到期时间**，`deadlineWhy` 改成 `denied`，不重发提醒。
5. **没有关联**：`!record.everLinked` → `new`：`keepUnlinkedRoles` 开则不动身份组，关则全收；没在倒计时 → 开始，起点 = `max(firstSeenAt, activeSince)`，发 `new` 提醒。`record.everLinked`（解绑、被换绑、强制解绑）→ 马上收回全部身份组，倒计时：没有 → `denied` 起点 `now`；已经有 → **保留原到期时间**（规格 4.2 最后一行、测试 29c）。
6. **`unknown`（成员群）**：这个人**什么都不动**，不开始、不清除倒计时；`outcome: 'unknown'`，`note` 写原因（给报告）。
7. **起点**：`new` 的起点 = `max(firstSeenAt, activeSince)`；`guild.activeSince` 为 `null` 而模式是 `sync` / `enforce`（刚切换的第一批）时当作 `now`；`activeSince` 由 guard 在切换时写进 kv 再传进来，policy 只读不写。`denied` 的起点永远是 `now`。
8. **提醒与顺延**（规格 5.2、5.3「顺延规则」）：
   - 每次倒计时只发一次 `last` 提醒：条件 `remainingMs ≤ remindBeforeMs` 且这次倒计时还没有送达过「算数的」最后提醒。算数 = `finalRemindedAt ≥ max(deadlineStart, enforceSince, resumedAt, 回来的人的「现在」)`（`enforceSince` / `resumedAt` 来自 `GuildContext`；`leftAt` 有值又出现在服务器里的人，回来这一轮的闸门是 `now`）。
   - 要发 `last` 时剩余时间不足 `remindBeforeMs`（含已经过期）→ 先把 `deadline` 顺延到 `now + remindBeforeMs`（`countdown: 'extended'`，写 `extendedAt`）；**`releasedKick` 的人不顺延**（只发提醒，不改 `deadline`）；同一个闸门下只顺延一次（`extendedAt ≥ max(deadlineStart, 闸门)` 就不再顺延）。**离开后回来的人**用单独的额度：这次倒计时还没给过回来顺延（`returnExtendedAt` 为空或早于 `deadlineStart`）且剩余不足 `remindBeforeMs` 时顺延到 `now + remindBeforeMs` 并写 `returnExtendedAt`，不占用 `extendedAt`（正常流程里最后提醒常因 10 分钟粒度已顺延过几分钟）；之后再离开再回来不再顺延，所以每次倒计时最多两次。`releasedKick` 的人照旧不顺延。最后提醒里显示的到期时间不早于现在。
   - 提醒是否送达由 guard 写 `finalRemindedAt`；没送达时下一次 10 分钟检查会再给出 `remind: 'last'`，但不再顺延，也因为没有最后提醒而不踢（`no-final-reminder`）；guard 在报告里说一次「X 的最后提醒发不出去」。
   - 同一人 10 分钟内重复进服，不重复发 `new` 提醒（`record.newRemindedAt` 在 10 分钟内 → `remind: null`）。
9. **踢人**（规格 5.3，只在 `enforce`）：`kick: true` 当且仅当同时满足：`deadline` 已过；`finalRemindedAt > deadlineStart`、`finalRemindedAt ≥ 闸门`（同上）且 `now - finalRemindedAt ≥ 1 小时`；`input.fresh` 且成员群仍是 `deny` 或「没有关联」；不是受保护的人；`guild.memberCount !== null`；熔断放行（见下）；`kickPerHour` 还有名额（`guild.kicksLastHour` + 本批已选的 < `kickPerHour`，多的 `withheld: ['kick-per-hour']`）。
   `kick: true` 之后 guard 还会用 `getMember` 做「踢前确认」（仍在服务器、不是服务器主、没有管理员权限的身份组、不在白名单）和实际调用；policy 不管这两步。
10. **熔断**（规格 K5），`threshold = breakerThreshold(...)`：
    - 踢人：`windowKicks + 本批想踢的人数 > threshold` → 本批一个都不踢，`withheld: ['breaker-kick']`；
    - 首次收回「成员」（现在有「成员」、要收回）：`windowRevokes + 本批要收的人数 > threshold` → 本批一个都不收、**不开始倒计时、不发提醒**，`withheld: ['breaker-revoke']`；
    - 「已放行」（踢人看 `releasedKick`，收回看 `releasedRevoke`，互不影响）的人**不计入阈值**；`releasedKick` 的人**不触发顺延**，只受 `kickPerHour` 限制；
    - 触发时：返回新的 `HoldState`（`since = now`、`until = now + breakerCooldownMs`、`blocks`、`blocked = 被拦住的人`）和一条 `PlanAlert`（`breaker-kick` / `breaker-revoke`）。冷静期间给身份组、改昵称照常；
    - **只有「看全了」的批次才能动 hold**：冷静期内，只有 `source === 'patrol'` 且名单完整的批次才能判「已恢复」；冷静期满后，只有这样的巡检、或 `people` 里包含全部 `hold.blocked` 的批次（名单完整，例如 `kicknow` 的 tick）才能放行 / 重新熔断。其他批次：要处理的人照样被拦，`hold` 原样返回，不发 `released` / `breaker-ended`；
    - 冷静期满（`now ≥ hold.until`）后的第一批（满足上一条）：被要求处理的人里，不在 `hold.blocked` 的新人不超过 `threshold` → 这批被拦住的人 `releasedKick` / `releasedRevoke = true` 并按正常规则继续（alert `released`）；变化很大 → 新 `HoldState`、再报警；
    - 冷静中情况已恢复（完整巡检，这一批要处理的人数 ≤ threshold）→ 返回 `hold: null`（alert `breaker-ended`）。
11. **unknownHeavy**：本批里「已关联、成员群结果为 `unknown`」的人数 > `threshold` → `roundSkipped = '…'`，整批只报告（`PersonPlan` 全部空动作，`alerts` 加 `unknown-heavy`）。小群的 `unknown` 不计入。
12. **成员列表不完整**（`guild.listComplete === false`）：`kick` 全部 `false`（`roundSkipped` 不设，别的动作照常）。
13. **不在服务器的人**（`member === null`）：`outcome: 'absent'`，不动，`record` 原样返回。
14. **没有记录的人**（`record === null`）：按 `newMemberRecord(guildId, kookId, firstSeenAtHint)` 建，然后照上面的规则走。
15. `counts` 按规格 8.1 的汇总行填：`people`（看了几个人）、`linked`、`qualified`（成员群 allow）、`grants`、`revokes`、`nicknames`、`counting`（倒计时中）、`kicks`。`report` 模式下 `grants` 等数字表示「将会」。

### 4.3 policy 测试要求

纯函数测试，不启动 Koishi，不用假件。至少覆盖规格 K8 里属于 policy 的条目：11（给 / 收 / 昵称 / 不碰配置外身份组）、12、13、17、18–26、28–29h 里的时间规则与熔断（25、26、29a、29b、29c、29e、29f）。时间用固定的 `now`，边界值（47 小时 / 48 小时、剩余刚好 12 小时）要有。

## 5. guard.ts（K6）与 commands.ts（K7）的接口（给后续阶段）

```ts
export class Guard implements GuardControl {
  constructor(ctx: Context, config: Config, options?: GuardOptions)   // GuardOptions：timers、now、延迟等，测试用
  install(): void          // 注册定时器、事件监听（guild-member-added / deleted / deleted(guild)）、实现 LinkHooks
  dispose(): void
  readonly link: LinkService
  readonly notifier: Notifier
}
export function registerCommands(ctx: Context, config: Config, guard: GuardControl): void
```

guard 的职责边界：

1. **组装 `PlanInput`**：翻成员列表（`kook.listMembers`，`markAdmins`），按群批量问 AA（`aa.checkMany`，成员群一次 + roleMap 每项一次），把 `Verdict` 换成 `GroupResult`（`allow` / `deny` 原样；`review`、失败、404、配置 ❌ → `unknown`，`reason` 分别用 AA 原因 / `AA_FAILED` / `CONFIG`）；没关联的人 `qq = null`、`memberResult = null`；`windowKicks` / `windowRevokes` / `kicksLastHour` 从审计取；`hold`、`activeSince`、`enforceSince`、`resumedAt`、`memberCount` 从 kv 取。关联在锁内（`planAndExecute`）重读，和 judge 时不一致的人这一轮不处理。服务器主按 ID 判断（缓存自成员列表的 `is_master` 或 `getGuildView` 的 `master_id`，读不到就不踢）。
2. **执行 `PlanResult`**：每处理一个人前、每次写调用前检查「已暂停 / 已重载 / KOOK 掉线」，为真就停（每 10 人或停下时保存已处理的人）；按 `FailureLog` 去重失败（只记 KOOK 明确拒绝的，24 小时过期；5xx / 网络 / 超时 / 掉线 / 429 用完不记；grant 成功清 revoke 的记录，反之亦然）；`grant` / `revoke` / `nickname` 调 `KookApi`；`remind` 渲染 `renderReminder` 后先 `sendDirect`，失败的人合并成一条频道 @（`mentionKmd`，每条最多 20 人）；成功送达后写 `finalRemindedAt` / `newRemindedAt`；`kick` 先 `getMember` 确认、再读一次关联，然后 `kick`，成功后写 `kickedByBot`、`leftAt`、审计 `kick`（已放行的人记 `kick-released`）；存 `record`、存 `hold`、写审计。非巡检路径只推「新出现的写入失败」和「最后提醒发不出去」；AA 无法判断之类的 `note` 只写日志，巡检汇总里同一个人同一个原因一天一次。
3. **触发时机**与规格第 7 节一致；巡检互斥；`guild-member-added` 的 `firstSeenAt` 用 `sanitizeJoinedAt(session.kook.extra.body.joined_at, now)`，不合理就用收到事件的时间；`guild-deleted` 只在 `session.kook.extra.type` 是 `self_exited_guild` / `deleted_guild`、且 `extra.body.guild_id`（取不到才用 `session.guildId`，它在这个事件里是机器人自己的 ID）等于 `config.guildId` 时才自动暂停；机器人消息按 `session.kook.extra.author.bot` 识别。
4. **配置错误状态**：`validateConfig()` 有致命问题或成员群核对不通过 → 什么都不做，只报告。

`commands.ts`：`kookaa.status` / `patrol` / `check` / `unlink` / `pause` / `resume` / `kicknow` / `card`（`guard.postCard`：`verifyChannelId` 为空或 KOOK 不在线时说明原因；经 `KookRunner` 用 `internal.createMessage` 发 type 10 卡片；`off` 模式也发，日志一行），参数用 `parseTarget`（`kook:<ID>` / `qq:<号>`，没前缀拒绝）；只有 `isOperator(config, session.platform, session.userId)` 为真、且在 `reportTo` 对应的频道或私聊里才回应。

## 6. 测试假件（tests/fakes/）怎么用

```ts
const env = await createFakeEnv()          // Koishi + 内存数据库 + HTTP + FakeKook 机器人 + QQ 假机器人 + FakeAA
env.aa.addGroup(TEST.memberGroup, 'fixed'); env.aa.allow(TEST.memberGroup, '10001', '[IGC] 甲')
env.aa.failGroup(TEST.groupA, { status: 404, body: '{"ok":false,"error":"unknown_group"}' })
env.kook.addMember({ id: '1000000001', roles: [] }); env.kook.fail('kickoutGuildUser', '权限不足')
await env.kookMessage('1000000001', '绑定')         // 频道消息；kookDirect = 私聊；kookJoin / kookLeave / kookBotRemoved = 事件
await env.qqGroupMessage('10001', 'KOOK-ABC234')    // qqPrivate = QQ 私聊
env.kookBot.textsTo(IDS.channel)  /  env.kook.directTo('1000000001')  /  env.qqBot.sent
const config = makeConfig(env.aa.baseUrl, { mode: 'enforce' })
await env.stop()
```

- `env.clock` 只是个 `{ now }`；各模块要的 `now` 由测试自己传 `() => env.clock.now`。
- `FakeAA` 收到 `full_roster` 会直接回 400；`env.aa.checkBodies()` 记录所有 `check` 请求体。
- `FakeKook`：`fail(method, 消息 | { status, resetSeconds? } | { code }, 次数, 可选的参数匹配)`（消息 = 适配器的普通 Error；status = HTTP 错误；code = 网络错误）、`masterId`（服务器信息里的 `master_id`）；`getUserView` 不返回 `is_master`、`forcePageSize` / `failPage`（测翻页）、`dmBlocked`（私聊失败）、`writes()`（所有会改东西的调用）。
- 假数据：KOOK 用户 `'1000000001'` 这一类、QQ `'10001'` 这一类；仓库里不放真实 ID。

## 7. 规格里没写清、这里定下来的细节

1. **受保护的人不开始倒计时**（上面 4.2 第 2 条）。规格只说「永不踢、永不提醒」，不开始倒计时才不会留下永远不会结束的计时。
2. **倒计时中的人 `deny`**：到期时间不变，`deadlineWhy` 更新为 `denied`，不重发提醒（规格 4.2 只写了「已经在倒计时 → 保留」）。
3. **`finalRemindedAt` 只在送达后写**，所以 policy 对「没送达」的人下一轮还会再给 `remind: 'last'`。
4. **「已放行」的人也要先有（算数的）最后提醒才能踢**（规格 5.3 第 2 条没有例外）；只是不再顺延、不计熔断。所以 `kicknow` 之后：放行的人不顺延，按 `kickPerHour` 立即开始移出，还没收到算数的最后提醒的先补提醒、满 1 小时后才移出。
5. **`report` 模式不写倒计时**，所以 `report` 阶段完全不产生 `deadline`；切到 `sync` 时 guard 写 `activeSince`，所有人从那一刻起算。
6. **熔断数字来自审计表**，所以重载 / 重启后仍然有效；熔断状态（`HoldState`）来自 kv。
7. **失败去重表（FailureLog）存 kv**，重载后不会对同一个目标重新试一次、再报告一次；记录 24 小时后过期，过期后试一次，再失败才再报告。
8. `joined_at` 的单位以实测为准；代码按毫秒处理并做合理性检查（`sanitizeJoinedAt`），秒级数值会被丢弃、改用收到事件的时间。
