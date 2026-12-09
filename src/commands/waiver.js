import { existsSync } from 'node:fs'
import path from 'node:path'
import { loadConfig } from '../config.js'
import { activeWaivers, expiredWaivers, loadWaivers, saveWaivers, today } from '../waivers.js'
import { UserError } from '../utils.js'

const DAY_MS = 24 * 60 * 60 * 1000

function daysLeft(expiresAt, date) {
  return Math.round((new Date(`${expiresAt}T00:00:00`) - new Date(`${date}T00:00:00`)) / DAY_MS)
}

/**
 * fe-guard waiver：查看 / 清理豁免。
 * 列表只读；--prune 删除过期条目；--revoke 删除指定条目（用于提前结束豁免）。
 */
export function waiverCommand({ root, configPath, json, prune = false, revoke }) {
  const config = loadConfig(root, { configPath })
  const rel = config.waivers?.path ?? 'fe-guard.waivers.json'
  const file = path.join(root, rel)
  const existed = existsSync(file)
  let data = loadWaivers(file)
  const date = today()

  if (revoke) {
    const target = data.waivers.find((entry) => entry.id === revoke)
    if (!target) throw new UserError(`没有找到豁免 ${revoke}（用 fe-guard waiver 查看全部）`)
    data = { ...data, waivers: data.waivers.filter((entry) => entry.id !== revoke) }
    saveWaivers(file, data)
    console.log(`已撤销豁免 ${revoke}：${target.ruleId} @ ${target.file}`)
    return 0
  }

  if (prune) {
    const expired = expiredWaivers(data, date)
    if (expired.length === 0) {
      console.log('没有过期豁免，无需清理')
      return 0
    }
    data = { ...data, waivers: data.waivers.filter((entry) => entry.expiresAt >= date) }
    saveWaivers(file, data)
    console.log(`已清理 ${expired.length} 条过期豁免：${expired.map((entry) => entry.id).join(', ')}`)
    return 0
  }

  const active = activeWaivers(data, date)
  const expired = expiredWaivers(data, date)
  const items = [...data.waivers]
    .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
    .map((entry) => ({
      id: entry.id,
      ruleId: entry.ruleId,
      file: entry.file,
      reason: entry.reason,
      expiresAt: entry.expiresAt,
      daysLeft: daysLeft(entry.expiresAt, date),
      expired: entry.expiresAt < date,
    }))

  if (json) {
    console.log(
      JSON.stringify(
        { path: rel, exists: existed, total: items.length, active: active.length, expired: expired.length, items },
        null,
        2,
      ),
    )
    return 0
  }

  if (!existed) {
    console.log(`豁免账本不存在：${rel}（还没有登记过豁免）`)
    return 0
  }
  console.log(`豁免账本: ${rel}  ${active.length} 条生效 / ${expired.length} 条过期`)
  for (const item of items) {
    const state = item.expired ? `已过期 ${Math.abs(item.daysLeft)} 天` : `剩 ${item.daysLeft} 天`
    const flag = item.expired ? '[expired] ' : ''
    console.log(`  ${flag}${item.id}  ${item.ruleId}  ${item.file}  到期 ${item.expiresAt}（${state}）`)
    console.log(`        ${item.reason}`)
  }
  if (expired.length > 0) {
    console.log('')
    console.log('过期豁免已失效，相关违规会重新拦截；清理用: npx fe-guard waiver --prune')
  }
  return 0
}
