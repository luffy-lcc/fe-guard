import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadConfig } from '../src/config.js'
import { runCheckCore } from '../src/check-core.js'
import {
  activeWaivers,
  addDays,
  emptyWaivers,
  expiredWaivers,
  loadWaivers,
  parseWaivers,
  proposeWaiver,
  saveWaivers,
  summarizeWaivers,
  today,
  upsertWaiver,
} from '../src/waivers.js'

/** metrics-only 临时工程：避免 eslint / tsc 缺失把结果变成“未执行”。 */
function makeProject({ lines = 60, maxFileLines = 50 } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fe-guard-waiver-'))
  mkdirSync(path.join(root, 'src'), { recursive: true })
  const body = Array.from({ length: lines }, (_, index) => `<!-- line ${index + 1} -->`).join('\n')
  writeFileSync(path.join(root, 'src', 'Big.vue'), `<template><div /></template>\n${body}\n`, 'utf8')
  writeFileSync(
    path.join(root, 'fe-guard.config.json'),
    `${JSON.stringify(
      {
        checks: {
          metrics: {
            enabled: true,
            roots: ['src'],
            extensions: ['.vue'],
            maxFileLines,
            maxFunctionLines: 1000,
            maxAny: 1000,
            duplication: { maxRatio: 1 },
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  return { root, config: loadConfig(root) }
}

test('账本：缺失返回空账本，坏 JSON 与缺字段必须报错', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fe-guard-waiver-io-'))
  assert.deepEqual(loadWaivers(path.join(root, 'missing.json')), emptyWaivers())

  const broken = path.join(root, 'broken.json')
  writeFileSync(broken, '{ not json', 'utf8')
  assert.throws(() => loadWaivers(broken), /无法解析豁免账本/)

  assert.throws(() => parseWaivers({ waivers: [{ ruleId: 'metrics/file-lines' }] }), /缺少必填字段/)
})

test('提案校验：白名单、路径、理由、有效期', () => {
  const { root, config } = makeProject()
  const base = { file: 'src/Big.vue', reason: '聚合页面，拆分需要先抽共享组件，计划下个迭代处理' }

  assert.throws(() => proposeWaiver({ ...base, ruleId: 'metrics/any' }, { root, config }), /不允许豁免/)
  assert.throws(() => proposeWaiver({ ...base, file: '/etc/passwd' }, { root, config }), /相对路径/)
  assert.throws(() => proposeWaiver({ ...base, file: '../Big.vue' }, { root, config }), /相对路径/)
  assert.throws(() => proposeWaiver({ ...base, file: 'src/NotExist.vue' }, { root, config }), /文件不存在/)
  assert.throws(() => proposeWaiver({ ...base, file: 'src/a.md' }, { root, config }), /扫描范围/)
  assert.throws(() => proposeWaiver({ ...base, reason: '太短' }, { root, config }), /至少 10 个字/)
  assert.throws(() => proposeWaiver({ ...base, days: 0 }, { root, config }), /1-30 天/)
  assert.throws(() => proposeWaiver({ ...base, days: 31 }, { root, config }), /1-30 天/)

  const proposal = proposeWaiver(base, { root, config, date: '2026-12-08' })
  assert.equal(proposal.ruleId, 'metrics/file-lines')
  assert.equal(proposal.expiresAt, '2026-12-22')
})

test('续期：保留 id 与 createdAt，只更新理由和到期日', () => {
  const state = upsertWaiver(emptyWaivers(), {
    ruleId: 'metrics/file-lines',
    file: 'src/Big.vue',
    reason: '第一次登记，拆分需要先抽共享组件',
    expiresAt: '2026-12-22',
  }, { date: '2026-12-08' })
  const again = upsertWaiver(state.data, {
    ruleId: 'metrics/file-lines',
    file: 'src/Big.vue',
    reason: '续期：共享组件仍未抽出，计划下个迭代',
    expiresAt: '2027-01-05',
  }, { date: '2026-12-20' })

  assert.equal(again.renewed, true)
  assert.equal(again.waiver.id, state.waiver.id)
  assert.equal(again.waiver.createdAt, '2026-12-08')
  assert.equal(again.waiver.updatedAt, '2026-12-20')
  assert.equal(again.waiver.expiresAt, '2027-01-05')
  assert.equal(again.data.waivers.length, 1)
})

test('生效边界：到期当天仍生效，次日过期', () => {
  const data = {
    ...emptyWaivers(),
    waivers: [
      {
        id: 'W1',
        ruleId: 'metrics/file-lines',
        file: 'src/Big.vue',
        reason: '聚合页面，拆分需要先抽共享组件，计划下个迭代处理',
        createdAt: '2026-12-08',
        updatedAt: '',
        expiresAt: '2026-12-22',
        createdBy: 'ai',
      },
    ],
  }
  assert.equal(activeWaivers(data, '2026-12-22').length, 1)
  assert.equal(expiredWaivers(data, '2026-12-22').length, 0)
  assert.equal(activeWaivers(data, '2026-12-23').length, 0)
  assert.equal(summarizeWaivers(data, '2026-12-08').active, 1)
})

test('check：未入账拦截，生效豁免放行且不入账，过期后恢复拦截', async () => {
  const { root, config } = makeProject()
  const waiverFile = path.join(root, config.waivers.path)

  const first = await runCheckCore({ root, config })
  assert.equal(first.exitCode, 1)
  assert.ok(first.report.violations.some((item) => item.ruleId === 'metrics/file-lines' && item.status === 'new'))
  assert.equal(first.report.summary.waived, 0)

  let state = loadWaivers(waiverFile)
  const future = upsertWaiver(state, {
    ruleId: 'metrics/file-lines',
    file: 'src/Big.vue',
    reason: '聚合页面，拆分需要先抽共享组件，计划下个迭代处理',
    expiresAt: addDays(today(), 14),
  })
  saveWaivers(waiverFile, future.data)

  const second = await runCheckCore({ root, config })
  assert.equal(second.exitCode, 0)
  assert.equal(second.report.summary.waived, 1)
  assert.equal(second.report.waivers.active, 1)
  const baselineFile = path.join(root, config.baseline.path)
  const written = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, 'utf8')) : { ratchets: {} }
  assert.equal(written.ratchets?.['src/Big.vue::metrics/file-lines'], undefined)

  state = loadWaivers(waiverFile)
  const expired = upsertWaiver(state, {
    ruleId: 'metrics/file-lines',
    file: 'src/Big.vue',
    reason: '过期验证：到期后必须重新拦截这个文件',
    expiresAt: addDays(today(), -1),
  })
  saveWaivers(waiverFile, expired.data)

  const third = await runCheckCore({ root, config })
  assert.equal(third.exitCode, 1)
  assert.equal(third.report.summary.waived, 0)
  assert.equal(third.report.waivers.expired, 1)
  assert.ok(existsSync(waiverFile))
})
