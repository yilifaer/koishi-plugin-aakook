// The bind card pinned in the verify channel: text plus buttons (KOOK card message, type 10).
// Button clicks are handled in link.ts by their `value`.

import type { Config } from './config'
import { BUTTON_BIND, BUTTON_STATUS } from './link'
import { fillTemplate } from './util'

/** The card as the JSON string KOOK wants in `content`. `cardTemplate` is KMarkdown written by the owner: used as is, only `{bindUrl}` is filled. */
export function buildCard(config: Pick<Config, 'cardTemplate' | 'bindUrl'>): string {
  const button = (theme: string, text: string, click: string, value: string) => ({
    type: 'button', theme, click, value, text: { type: 'plain-text', content: text },
  })
  const elements = [
    button('primary', '获取验证码', 'return-val', BUTTON_BIND),
    button('info', '查看我的状态', 'return-val', BUTTON_STATUS),
  ]
  if (config.bindUrl) elements.push(button('secondary', '去 AA 绑定 QQ', 'link', config.bindUrl))
  return JSON.stringify([{
    type: 'card',
    theme: 'secondary',
    size: 'lg',
    modules: [
      { type: 'section', text: { type: 'kmarkdown', content: fillTemplate(config.cardTemplate, { bindUrl: config.bindUrl || 'AA 的「服务」页' }) } },
      { type: 'action-group', elements },
    ],
  }])
}
