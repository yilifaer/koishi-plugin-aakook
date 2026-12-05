import { Config } from '../../src/config'
import { KEY_ID, SECRET } from './aa'
import { IDS } from './bots'

/** Fake ids used by every test (nothing real: KOOK ids look like 1000000001, QQ like 10001). */
export const TEST = {
  memberRole: '4000000001',
  roleA: '4000000002',
  roleB: '4000000003',
  /** AA groups. */
  memberGroup: '60001',
  groupA: '60002',
  groupB: '60003',
  reportGroup: '70001',
}

/** A complete valid config pointing at a FakeAA; `patch` overrides. All schema defaults applied. */
export function makeConfig(aaBaseUrl: string, patch: Partial<Config> = {}): Config {
  const base = {
    aaBaseUrl,
    keyId: KEY_ID,
    secret: SECRET,
    kookBotId: IDS.kookBot,
    guildId: IDS.guild,
    memberRoleId: TEST.memberRole,
    memberAaGroup: TEST.memberGroup,
    roleMap: [
      { roleId: TEST.roleA, aaGroup: TEST.groupA, note: '身份组 A' },
      { roleId: TEST.roleB, aaGroup: TEST.groupB, note: '身份组 B' },
    ],
    verifyChannelId: IDS.verifyChannel,
    qqBotId: IDS.qqBot,
    ...patch,
  }
  // Config is a Schema (callable): this fills every default and checks types, like Koishi does
  return (Config as any)(base) as Config
}
