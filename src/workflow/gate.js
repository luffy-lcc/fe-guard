import { readFileSync } from 'node:fs'
import path from 'node:path'
import { stageLevel } from '../config.js'
import { runCheckCore } from '../check-core.js'
import { walkSourceFiles } from '../utils.js'
import { countLines } from '../metrics.js'
import { resolveFor } from '../runners/metrics.js'
import { loadWaivers, proposeWaiver, saveWaivers, today, upsertWaiver } from '../waivers.js'
import {
  appendEvent,
  completion,
  isConfirmed,
  isDeferred,
  loadTask,
  needsLesson,
  reduce,
  saveTask,
} from './state.js'
import { isAssumption } from './criteria.js'
import { runCriterionTests, testBlockers } from './tests.js'
import {
  buildGateEvidence,
  collectManualEvidence,
  compareGateEvidence,
  fingerprintViolations,
  manualEvidenceBlockers,
  visualDiffBlockers,
} from './evidence.js'
import { runPreflight } from './preflight.js'
import { runVisualDiff } from './visual-diff.js'
import { ToolError } from './errors.js'

const clip = (text, max) => {
  const value = String(text ?? '').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/** enforce 下未确认、且没有 defer 的推断项：门禁不放行。 */
export function pendingAssumptions(state, level) {
  if (level !== 'enforce') return []
  return state.criteria.filter(
    (criterion) => isAssumption(criterion.source) && !isDeferred(state, criterion) && !isConfirmed(state, criterion),
  )
}

/** 预检失败原因：给模型可修复的方向，不回传整份日志。 */
function preflightDetail(preflight) {
  const step = preflight.failedStep ? `第 "${preflight.failedStep}" 步：` : ''
  if (preflight.timedOut) return `${step}命令超时`
  if (preflight.missing) return `${step}命令不可用：${preflight.command}`
  return `${step}${preflight.output || `退出码 ${preflight.exitCode}`}`
}

/** 跑真实检查与条件级证据；报告 skipped 时直接拒绝，避免"没执行"被当成通过。 */
async function collectOutcome({ root, config, state }) {
  const { report, exitCode } = await runCheckCore({ root, mode: config.workflow.gate.mode, config })
  if (report.skipped) {
    throw new ToolError(`门禁未真正执行：${report.note}。请先恢复检查，否则结果不能作为证据。`)
  }
  // 检查本身失败时不再跑测试/收集手工证据：结果不可信，也避免无谓的外部命令。
  const tests = report.ok ? await runCriterionTests({ root, config, criteria: state.criteria }) : []
  const manual = report.ok ? collectManualEvidence({ root, criteria: state.criteria }) : []
  return {
    report,
    exitCode,
    tests,
    manual,
    testsOk: tests.every((test) => test.ok),
    manualOk: manual.every((item) => item.ok),
    violations: fingerprintViolations(report.violations),
  }
}

/** 门禁前提校验：参数、任务阶段、计划强制项；不满足时直接拒绝。 */
function assertGateReady({ config, state, args }) {
  for (const key of Object.keys(args)) {
    if (key === 'waivers') continue
    throw new ToolError(`task_gate 不接受参数 "${key}"。允许的参数：waivers`)
  }
  if (!state.taskId) throw new ToolError('还没有任务。先调用 task_start')
  if (state.delivered) throw new ToolError('当前任务已交付。新的需求请先调用 task_start（旧任务会自动归档）。')
  if (!state.plan && stageLevel(config, 'plan') === 'enforce') {
    throw new ToolError('必须先写计划（task_plan）才能执行门禁；不允许跳过计划阶段。')
  }
}

/**
 * 豁免登记：先全部校验，再一次性落盘；任何一条不合法都不写文件，避免半成品账本。
 * “是否真的超限”用当前工作区实测，防止给还没超限的文件提前占位。
 */
function recordWaivers({ root, config, data, waivers }) {
  if (!Array.isArray(waivers) || waivers.length === 0) {
    throw new ToolError('task_gate 的 waivers 必须是非空数组（最多 5 条）')
  }
  if (waivers.length > 5) throw new ToolError('一次最多登记 5 条豁免，请合并或分批')

  const date = today()
  const proposals = waivers.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ToolError('每条豁免必须是 { ruleId?, file, reason, days? } 对象')
    }
    for (const key of Object.keys(item)) {
      if (!['ruleId', 'file', 'reason', 'days'].includes(key)) {
        throw new ToolError(`豁免里不支持的字段 "${key}"，可用：ruleId / file / reason / days`)
      }
    }
    return proposeWaiver(item, { root, config, date })
  })

  assertOverLimit({ root, config, proposals })

  const file = path.join(root, config.waivers?.path ?? 'fe-guard.waivers.json')
  let state = loadWaivers(file)
  const recorded = []
  for (const proposal of proposals) {
    const { data: next, waiver, renewed } = upsertWaiver(state, proposal, { date })
    state = next
    recorded.push({ ...waiver, renewed })
  }
  saveWaivers(file, state)
  appendEvent(data, 'waiver.recorded', { date, waivers: recorded })
  saveTask(root, data)
  return { path: config.waivers?.path ?? 'fe-guard.waivers.json', recorded }
}

/** 豁免只能登记“当前确实超过阈值”的文件：跑一次 metrics 的文件行数，不做完整检查。 */
function assertOverLimit({ root, config, proposals }) {
  const metrics = config.checks?.metrics
  if (!metrics?.enabled) throw new ToolError('metrics 检查未启用，登记文件行数豁免没有意义')
  const lengths = new Map()
  for (const file of walkSourceFiles(root, { roots: metrics.roots, extensions: metrics.extensions })) {
    try {
      lengths.set(file, countLines(readFileSync(path.join(root, file), 'utf8')))
    } catch {
      // 读不到的文件不参与判断；真正的检查会在门禁里报“未执行”。
    }
  }
  for (const proposal of proposals) {
    if (proposal.ruleId !== 'metrics/file-lines') continue
    const lines = lengths.get(proposal.file)
    if (lines === undefined) throw new ToolError(`文件不在 metrics 扫描结果里：${proposal.file}`)
    const threshold = resolveFor(proposal.file, metrics).maxFileLines
    if (lines <= threshold) {
      throw new ToolError(`${proposal.file} 当前 ${lines} 行，未超过阈值 ${threshold}，不能登记豁免`)
    }
  }
}

/** 真实检查 + 条件测试/手工证据 + 视觉对比：检查失败时视觉命令不跑。 */
async function executeGate({ root, config, state, evidenceId }) {
  const outcome = await collectOutcome({ root, config, state })
  const visualDiff = await runVisualDiff({
    root,
    config,
    taskId: state.taskId,
    evidenceId,
    criteria: state.criteria,
    reportOk: outcome.report.ok,
  })
  return { ...outcome, visualDiff }
}

/** 门禁 blockers：顺序即优先级，回归提示和真实违规排在最前面。 */
function buildBlockers({
  previous,
  trend,
  report,
  tests,
  manual,
  visualDiff,
  assumptionsPending,
  distillation,
  lessonMissing,
  finalCompletion,
}) {
  const blockers = []
  if (previous && !previous.ok && trend.introduced > 0) {
    // 上一轮已经失败，这一轮还冒出新问题：优先怀疑「为了修一个问题引入了新问题」。
    blockers.push(
      `本轮引入了 ${trend.introduced} 条上轮没有的违规，先确认是否改坏了（是否为了修一个问题引入了新问题）`,
    )
  }
  if (!report.ok) {
    blockers.push(`门禁未通过：新增 ${report.summary.new} 条违规（error ${report.summary.newErrors}）`)
    report.violations
      .filter((violation) => violation.status === 'new')
      .slice(0, 3)
      .forEach((violation) => {
        blockers.push(`${violation.ruleId} @ ${violation.file}${violation.line ? `:${violation.line}` : ''}`)
      })
    if (report.violations.some((v) => v.ruleId === 'metrics/file-lines' && v.status === 'new')) {
      blockers.push(
        '文件行数类问题：存量补记用 npx fe-guard baseline；确认保留则再次调用 task_gate 传 waivers（理由+到期日）；否则按职责拆分',
      )
    }
  }
  blockers.push(...testBlockers(tests))
  blockers.push(...manualEvidenceBlockers(manual).slice(0, 2))
  blockers.push(...visualDiffBlockers(visualDiff).slice(0, 2))
  for (const criterion of assumptionsPending.slice(0, 2)) {
    blockers.push(
      `推断项 ${criterion.id} 未确认（${clip(criterion.source, 60)}）：请人工运行 npx fe-guard task confirm ${criterion.id} --note "..." --yes`,
    )
  }
  if (distillation === 'enforce' && lessonMissing) {
    blockers.push('最近一次门禁失败后还没有复盘：调用 task_lesson 写下有证据的结论（text/evidence/scope）')
  }
  if (finalCompletion.total === 0) {
    blockers.push('没有验收条件：请先补 task_criteria（contract 阶段被跳过）')
  } else if (finalCompletion.remaining.length > 0) {
    const missing = finalCompletion.remaining.map((item) => item.id)
    blockers.push(`验收条件未覆盖：${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ' …' : ''}`)
  }
  return blockers
}

/** 组装并落盘本轮证据：先预演完成度，再写快照，保证 task.json 与快照字段一致。 */
function writeGate({ root, config, state, level, evidenceId, report, exitCode, tests, manual, violations, trend, preflight, visualDiff }) {
  // 先按"这条证据已入账"预演覆盖情况，快照才能写入本轮真实完成度。
  const previewState = {
    ...state,
    evidence: [...state.evidence, { id: evidenceId, ok: report.ok, seq: state.eventCount + 1, tests, manual, visualDiff }],
  }
  const completionValue = completion(previewState, level)
  const criteriaSummary = { total: completionValue.total, achieved: completionValue.achieved }
  const result = buildGateEvidence({
    root,
    taskId: state.taskId,
    evidenceId,
    report,
    exitCode,
    tests,
    manual,
    violations,
    criteria: criteriaSummary,
    completion: completionValue,
    reportPath: config.report.path,
    preflight,
    trend,
    visualDiff,
  })
  return { ...result, criteriaSummary }
}

/** 依据本轮证据判定能否交付；可以则追加 task.delivered 并回读最新状态。 */
function applyDelivery({ root, data, state, level, report, testsOk, manualOk, visualDiff, distillation }) {
  let nextState = state
  let finalCompletion = completion(nextState, level)
  const deferredIds = finalCompletion.deferred.map((item) => item.id)
  const assumptionsPending = pendingAssumptions(nextState, level)
  const lessonMissing = needsLesson(nextState)
  const canDeliver =
    finalCompletion.total > 0 &&
    finalCompletion.remaining.length === 0 &&
    (report.ok || level !== 'enforce') &&
    assumptionsPending.length === 0 &&
    (distillation !== 'enforce' || !lessonMissing)
  const degraded =
    !report.ok ||
    !testsOk ||
    !manualOk ||
    Boolean(visualDiff?.needed && !visualDiff.ok) ||
    deferredIds.length > 0 ||
    (distillation === 'warn' && lessonMissing)
  if (canDeliver) {
    appendEvent(data, 'task.delivered', { degraded, deferred: deferredIds })
    saveTask(root, data)
    nextState = reduce(data.events)
    finalCompletion = completion(nextState, level)
  }
  return { nextState, finalCompletion, assumptionsPending, lessonMissing }
}

/**
 * 门禁：真实执行检查，并把结论写成不可篡改的证据。
 *
 * 顺序是固定的：环境预检 → 真实检查 → 条件测试 / 手工证据 → 违规对比 → 复盘要求 → 交付。
 * 预检失败时本次检查完全不执行（不覆盖条件、不写证据），避免把「环境坏了」误当成「代码没问题」。
 */
export async function taskGate({ root, config, args }) {
  const data = loadTask(root)
  const state = reduce(data.events)
  assertGateReady({ config, state, args })

  const waiverRecord = args.waivers ? recordWaivers({ root, config, data, waivers: args.waivers }) : null

  // 环境预检：失败 = 本次检查未执行。只追加审计事件，绝不产出可入账的证据。
  const preflight = await runPreflight({ root, config })
  if (!preflight.ok) {
    appendEvent(data, 'preflight.failed', { preflight })
    saveTask(root, data)
    return {
      ok: false,
      exitCode: 1,
      stage: state.stage,
      preflight,
      blockers: [`环境预检未通过，本次检查未执行：${clip(preflightDetail(preflight), 200)}`],
      next: '修复环境后再次调用 task_gate',
    }
  }

  const level = stageLevel(config, 'verify')
  const evidenceId = `E${state.evidence.length + 1}`
  const { report, exitCode, tests, manual, testsOk, manualOk, violations, visualDiff } = await executeGate({
    root,
    config,
    state,
    evidenceId,
  })

  // 返工对比：首轮没有上一轮证据，不伪造 trend；之后每轮都能看出修好/改坏。
  const previous = state.evidence.at(-1)
  const trend = previous ? compareGateEvidence(previous, violations) : null

  const { evidence, evidencePath, summary, criteriaSummary } = writeGate({
    root,
    config,
    state,
    level,
    evidenceId,
    report,
    exitCode,
    tests,
    manual,
    violations,
    trend,
    preflight,
    visualDiff,
  })
  appendEvent(data, 'gate.recorded', { evidence })
  saveTask(root, data)

  const distillation = config.workflow.distill
  const { nextState, finalCompletion, assumptionsPending, lessonMissing } = applyDelivery({
    root,
    data,
    state: reduce(data.events),
    level,
    report,
    testsOk,
    manualOk,
    visualDiff,
    distillation,
  })

  const blockers = buildBlockers({
    previous,
    trend,
    report,
    tests,
    manual,
    visualDiff,
    assumptionsPending,
    distillation,
    lessonMissing,
    finalCompletion,
  })

  const visualOk = !visualDiff.needed || visualDiff.ok === true
  return {
    ok: report.ok && (testsOk || level !== 'enforce') && visualOk,
    exitCode,
    stage: nextState.stage,
    evidenceId,
    evidencePath,
    summary,
    criteria: criteriaSummary,
    completion: finalCompletion,
    preflight,
    visualDiff,
    ...(report.waivers ? { waived: report.summary.waived, waivers: report.waivers.used } : {}),
    ...(waiverRecord ? { recordedWaivers: waiverRecord.recorded, waiverLedger: waiverRecord.path } : {}),
    ...(trend ? { trend } : {}),
    lessonRequired: lessonMissing,
    distill: distillation,
    blockers: blockers.slice(0, 6),
    next: nextState.stage === 'deliver' ? 'task_status' : '修复问题后再次调用 task_gate',
  }
}
