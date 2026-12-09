import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { callTool } from '../src/workflow/tools.js'
import { addDays, today } from '../src/waivers.js'

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = path.join(REPO_ROOT, 'bin', 'fe-guard.js')

function cli(root, args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8' })
  return { code: result.status ?? 2, out: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
}

/** metrics-only 临时工程：只保留文件行数规则，避免外部工具缺失影响结论。 */
function makeProject({ lines = 60, maxFileLines = 50 } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fe-guard-v7-'))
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
  return root
}

async function startTask(root) {
  await callTool({
    root,
    name: 'task_start',
    args: { title: '验证文件行数豁免', goal: '大文件保留但可审计', outOfScope: '不拆分', constraints: '只做行数验证' },
  })
  await callTool({
    root,
    name: 'task_criteria',
    args: { criteria: [{ text: '页面可以正常打开', type: 'ui', source: '需求' }] },
  })
  await callTool({ root, name: 'task_plan', args: { steps: ['改代码', '跑门禁'] } })
}

test('check 失败时给出补账本命令；baseline 补记后通过', () => {
  const root = makeProject()
  const failed = cli(root, ['check'])
  assert.equal(failed.code, 1)
  assert.match(failed.out, /npx fe-guard baseline/)

  const recorded = cli(root, ['baseline'])
  assert.equal(recorded.code, 0, recorded.out)

  const passed = cli(root, ['check'])
  assert.equal(passed.code, 0, passed.out)
})

test('doctor 报告“超标但未入账”的账本缺口', () => {
  const root = makeProject()
  const result = cli(root, ['doctor', '--json'])
  assert.equal(result.code, 0, result.out)
  const report = JSON.parse(result.out)
  assert.equal(report.baselineGaps.count, 1)
  assert.equal(report.baselineGaps.items[0].file, 'src/Big.vue')
  assert.equal(report.baselineGaps.items[0].recorded, null)
})

test('task_gate 登记豁免后通过，并把理由与到期日写入账本', async () => {
  const root = makeProject()
  await startTask(root)

  const result = await callTool({
    root,
    name: 'task_gate',
    args: {
      waivers: [
        {
          file: 'src/Big.vue',
          reason: '聚合页面，拆分需要先抽共享组件，计划下个迭代处理',
          days: 7,
        },
      ],
    },
  })
  assert.equal(result.ok, true)
  assert.equal(result.waived, 1)
  assert.equal(result.recordedWaivers.length, 1)
  assert.equal(result.recordedWaivers[0].expiresAt, addDays(today(), 7))

  const ledger = JSON.parse(readFileSync(path.join(root, 'fe-guard.waivers.json'), 'utf8'))
  assert.equal(ledger.waivers.length, 1)
  assert.equal(ledger.waivers[0].file, 'src/Big.vue')
  assert.equal(ledger.waivers[0].createdBy, 'ai')
  assert.match(ledger.waivers[0].reason, /共享组件/)

  const status = await callTool({ root, name: 'task_status', args: {} })
  assert.equal(status.waivers.active, 1)
})

test('未超过阈值的文件不能登记豁免，且不写账本', async () => {
  const root = makeProject({ lines: 10 })
  await startTask(root)

  await assert.rejects(
    callTool({
      root,
      name: 'task_gate',
      args: { waivers: [{ file: 'src/Big.vue', reason: '这个文件其实不大，只是想试一下登记豁免' }] },
    }),
    /未超过阈值/,
  )
  assert.equal(existsSync(path.join(root, 'fe-guard.waivers.json')), false)
})

test('baseline --verify 拦截过期豁免', () => {
  const root = makeProject()
  assert.equal(cli(root, ['baseline']).code, 0)
  git(root, ['init'])
  git(root, ['config', 'user.email', 'v7@fe-guard.local'])
  git(root, ['config', 'user.name', 'v7'])
  git(root, ['add', '-A'])
  git(root, ['commit', '-m', 'init'])

  writeFileSync(
    path.join(root, 'fe-guard.waivers.json'),
    `${JSON.stringify(
      {
        version: 1,
        waivers: [
          {
            id: 'W1',
            ruleId: 'metrics/file-lines',
            file: 'src/Big.vue',
            reason: '过期验证：这条豁免早该处理了，必须被 CI 拦下',
            createdAt: addDays(today(), -30),
            updatedAt: '',
            expiresAt: addDays(today(), -1),
            createdBy: 'ai',
          },
        ],
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  const verified = cli(root, ['baseline', '--verify', '--base', 'HEAD'])
  assert.equal(verified.code, 1, verified.out)
  assert.match(verified.out, /过期/)
})
