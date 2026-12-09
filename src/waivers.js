import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { UserError } from './utils.js'

export const WAIVER_VERSION = 1

/** 豁免账本的默认配置：只允许文件行数一条规则，默认两周，最长 30 天。 */
export const WAIVER_DEFAULTS = {
  enabled: true,
  path: 'fe-guard.waivers.json',
  rules: ['metrics/file-lines'],
  defaultDays: 14,
  maxDays: 30,
}

const NOTE = 'fe-guard 豁免账本：每条必须有理由和到期日；过期后自动恢复拦截。'

function listOf(value, fallback, label, source) {
  if (value === undefined) return [...fallback]
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new UserError(`${source} 中 ${label} 必须是非空字符串数组`)
  }
  return value.map((item) => item.trim())
}

function numberIn(value, fallback, label, source, max) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
    throw new UserError(`${source} 中 ${label} 必须是 0-${max} 之间的数字`)
  }
  return value
}

/** 豁免配置归一化放在本模块，避免 config.js 继续变长；白名单与默认值同源。 */
export function normalizeWaiversConfig(raw, source = 'fe-guard.config.json') {
  const fallback = WAIVER_DEFAULTS
  if (raw === undefined) return { ...fallback, rules: [...fallback.rules] }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError(`${source} 中 waivers 必须是对象`)
  }
  const allowed = ['enabled', 'path', 'rules', 'defaultDays', 'maxDays']
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) {
      throw new UserError(`${source} 中 waivers.${key} 不支持，可用：${allowed.join(', ')}`)
    }
  }

  const pathValue = String(raw.path ?? fallback.path).trim().replace(/\\/g, '/')
  if (!pathValue || path.isAbsolute(pathValue) || pathValue.split('/').includes('..')) {
    throw new UserError(`${source} 中 waivers.path 必须是仓库内的相对路径`)
  }

  const rules = listOf(raw.rules, fallback.rules, 'waivers.rules', source)
  if (rules.length === 0) throw new UserError(`${source} 中 waivers.rules 不能为空数组`)

  const maxDays = numberIn(raw.maxDays, fallback.maxDays, 'waivers.maxDays', source, 365)
  const defaultDays = numberIn(raw.defaultDays, fallback.defaultDays, 'waivers.defaultDays', source, maxDays)
  if (maxDays < 1 || defaultDays < 1) {
    throw new UserError(`${source} 中 waivers.defaultDays / maxDays 必须 ≥ 1`)
  }
  return { enabled: raw.enabled !== false, path: pathValue, rules, defaultDays, maxDays }
}

export function today(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export function addDays(date, days) {
  const value = new Date(`${date}T00:00:00`)
  value.setDate(value.getDate() + days)
  return today(value)
}

export function emptyWaivers() {
  return { version: WAIVER_VERSION, note: NOTE, waivers: [] }
}

export function waiverKey(ruleId, file) {
  return `${ruleId} ${file}`
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const ruleId = typeof raw.ruleId === 'string' ? raw.ruleId.trim() : ''
  const file = typeof raw.file === 'string' ? raw.file.trim().replace(/\\/g, '/') : ''
  const reason = typeof raw.reason === 'string' ? raw.reason.trim() : ''
  const expiresAt = typeof raw.expiresAt === 'string' ? raw.expiresAt.trim() : ''
  if (!ruleId || !file || !reason || !expiresAt) return null
  return {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '',
    ruleId,
    file,
    reason,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    expiresAt,
    createdBy: typeof raw.createdBy === 'string' && raw.createdBy ? raw.createdBy : 'ai',
  }
}

/** 账本文件不存在 = 空账本；格式坏了必须报错，不能当成“没有豁免”。 */
export function loadWaivers(file) {
  if (!existsSync(file)) return emptyWaivers()
  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    throw new UserError(`无法解析豁免账本 ${file}：${error.message}`)
  }
  return parseWaivers(raw, file)
}

export function parseWaivers(raw, source = 'fe-guard.waivers.json') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new UserError(`${source} 必须是 { version, waivers: [...] } 形式的对象`)
  }
  const list = Array.isArray(raw.waivers) ? raw.waivers : []
  const waivers = []
  for (const [index, item] of list.entries()) {
    const entry = normalizeEntry(item)
    if (!entry) {
      throw new UserError(
        `${source} 第 ${index + 1} 条豁免缺少必填字段（ruleId / file / reason / expiresAt）`,
      )
    }
    waivers.push(entry)
  }
  return { version: WAIVER_VERSION, note: NOTE, waivers }
}

export function saveWaivers(file, data) {
  const waivers = (data.waivers ?? []).map((entry, index) => ({
    id: entry.id || `W${index + 1}`,
    ruleId: entry.ruleId,
    file: entry.file,
    reason: entry.reason,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    expiresAt: entry.expiresAt,
    createdBy: entry.createdBy,
  }))
  writeFileSync(file, `${JSON.stringify({ version: WAIVER_VERSION, note: NOTE, waivers }, null, 2)}\n`, 'utf8')
  return { version: WAIVER_VERSION, note: NOTE, waivers }
}

/** expiresAt >= today 视为生效：到期当天仍豁免，次日自动恢复拦截。 */
export function isActive(entry, date = today()) {
  return entry.expiresAt >= date
}

export function activeWaivers(data, date = today()) {
  return (data.waivers ?? []).filter((entry) => isActive(entry, date))
}

export function expiredWaivers(data, date = today()) {
  return (data.waivers ?? []).filter((entry) => !isActive(entry, date))
}

/** 按 (规则, 文件) 精确匹配：豁免不跨文件、不跨规则。 */
export function matchWaiver(active, violation) {
  return active.find((entry) => entry.ruleId === violation.ruleId && entry.file === violation.file) ?? null
}

function inRoots(file, roots) {
  if (!Array.isArray(roots) || roots.length === 0) return true
  return roots.some((root) => file === root || file.startsWith(`${root.replace(/\/+$/, '')}/`))
}

/**
 * 校验一条豁免提案：白名单、文件真实存在、在 metrics 扫描范围内、理由与有效期合理。
 * “文件是否真的超限”由调用方（task_gate）用行数判断，这里只做便宜且无状态的校验。
 */
export function proposeWaiver({ ruleId, file, reason, days } = {}, { root, config, date = today() }) {
  const settings = { ...WAIVER_DEFAULTS, ...(config?.waivers ?? {}) }
  const id = String(ruleId ?? '').trim() || WAIVER_DEFAULTS.rules[0]
  if (!settings.rules.includes(id)) {
    throw new UserError(
      `规则 "${id}" 不允许豁免。当前白名单：${settings.rules.join(', ')}（在 fe-guard.config.json 的 waivers.rules 里调整）`,
    )
  }

  const rel = String(file ?? '').trim().replace(/\\/g, '/')
  if (!rel) throw new UserError('豁免需要 file：仓库相对路径')
  if (path.isAbsolute(rel) || rel.split('/').includes('..')) {
    throw new UserError(`豁免 file 必须是仓库相对路径，不能是绝对路径或含 ".."：${rel}`)
  }

  const metrics = config?.checks?.metrics
  if (!metrics?.enabled) throw new UserError('metrics 检查未启用，登记文件行数豁免没有意义')
  const extensions = metrics.extensions ?? []
  if (!extensions.some((ext) => rel.endsWith(ext))) {
    throw new UserError(`文件不在 metrics 扫描范围内（扩展名需为 ${extensions.join(' ')}）：${rel}`)
  }
  if (!inRoots(rel, metrics.roots)) {
    throw new UserError(`文件不在 metrics 扫描目录内（${(metrics.roots ?? []).join(', ')}）：${rel}`)
  }
  if (!existsSync(path.join(root, rel))) throw new UserError(`文件不存在：${rel}`)

  const text = String(reason ?? '').trim()
  if (text.length < 10) throw new UserError('豁免需要 reason：写清为什么保留、计划何时拆分（至少 10 个字）')

  const requested = days === undefined || days === null ? settings.defaultDays : Number(days)
  if (!Number.isFinite(requested) || requested < 1 || requested > settings.maxDays) {
    throw new UserError(`豁免有效期需在 1-${settings.maxDays} 天之间，当前为 ${days}`)
  }

  return {
    ruleId: id,
    file: rel,
    reason: text.slice(0, 300),
    expiresAt: addDays(date, Math.round(requested)),
  }
}

/** 新增或续期：同一 (规则, 文件) 只保留一条，续期时保留 id 与 createdAt 便于审计。 */
export function upsertWaiver(data, proposal, { date = today(), createdBy = 'ai' } = {}) {
  const list = [...(data.waivers ?? [])]
  const index = list.findIndex(
    (entry) => entry.ruleId === proposal.ruleId && entry.file === proposal.file,
  )
  let entry
  let renewed = false
  if (index >= 0) {
    renewed = true
    entry = { ...list[index], reason: proposal.reason, expiresAt: proposal.expiresAt, updatedAt: date }
    list[index] = entry
  } else {
    const nextNumber =
      list.reduce((max, item) => {
        const match = /^W(\d+)$/.exec(item.id ?? '')
        return match ? Math.max(max, Number(match[1])) : max
      }, 0) + 1
    entry = {
      id: `W${nextNumber}`,
      ruleId: proposal.ruleId,
      file: proposal.file,
      reason: proposal.reason,
      createdAt: date,
      updatedAt: '',
      expiresAt: proposal.expiresAt,
      createdBy,
    }
    list.push(entry)
  }
  return { data: { ...data, waivers: list }, waiver: entry, renewed }
}

export function summarizeWaivers(data, date = today()) {
  const list = data?.waivers ?? []
  const active = list.filter((entry) => isActive(entry, date))
  const expired = list.filter((entry) => !isActive(entry, date))
  return {
    total: list.length,
    active: active.length,
    expired: expired.length,
    items: active
      .slice()
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
      .slice(0, 3)
      .map(({ id, ruleId, file, expiresAt, reason }) => ({ id, ruleId, file, expiresAt, reason })),
  }
}
