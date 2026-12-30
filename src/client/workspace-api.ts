import { businessResultMeta, taskResultFromEvent } from '@dsh-industry/analysis-runtime/contracts/task-result-event'
import {
  ROOF_MAPS_VERSION,
  WORKSPACE_ROUTE,
  SNAPSHOT_ID_PATTERN,
  ASSESSMENT_TOOL_NAME,
  MONITORING_TOOL_NAME,
  matchesWorkspaceTask,
  type WorkspaceTaskRequest,
  type WorkspaceTaskReceipt,
  type AssessmentPageSnapshot,
  type MonitoringSnapshot,
} from '../contracts.ts'

export async function fetchWorkspaceResource<T>(
  session: string,
  path: string,
  signal: AbortSignal,
  params: Record<string, string> = {},
): Promise<T> {
  const url = WORKSPACE_ROUTE + '/' + path + '?' + new URLSearchParams({ ...params, session })
  const res = await fetch(url, { signal, credentials: 'same-origin', cache: 'no-store' })
  if (!res.ok) throw Error('资料不可用、快照已过期或权限已变更，请检查会话后重试。')
  return res.json()
}

// 批量历史查询遇到错误时，仅在已确认上一轮结束后继续。
export class WorkspaceTaskFinishedError extends Error {}

// 先匹配原生提交，再按 turn/start 的 seq、根会话、工具参数和唯一结果引用匹配。
// 同轮可能批量消费多条输入，多个候选时拒绝猜测。
export function findMatchingTaskReceipt(
  entries: readonly any[], session: string, rpcId: string, taskRequest: WorkspaceTaskRequest,
): WorkspaceTaskReceipt | string {
  const messageIndex = entries.findLastIndex(entry =>
    entry.type === 'event' && entry.event.type === 'user/message' &&
    entry.event.data.source?.kind === 'user' && entry.event.data.source.rpcId === rpcId,
  )
  if (messageIndex < 0) return '已提交，等待会话执行'
  let turnStartIndex = messageIndex - 1
  while (turnStartIndex >= 0 &&
      (entries[turnStartIndex].type !== 'event' || entries[turnStartIndex].event.type !== 'turn/start')) {
    turnStartIndex--
  }
  if (turnStartIndex < 0) throw Error('当前会话记录不完整，请重新执行。')
  const turnStart = entries[turnStartIndex].event
  const targetToolName = taskRequest.mode === 'assessment' ? ASSESSMENT_TOOL_NAME : MONITORING_TOOL_NAME
  const receiptsById = new Map<string, WorkspaceTaskReceipt>()
  const matchingCallIds = new Set<unknown>()
  let userMessageCount = 0
  let toolCallCount = 0
  let hasToolFailure = false
  for (let eventIndex = turnStartIndex + 1; eventIndex < entries.length; eventIndex++) {
    const entry = entries[eventIndex]
    if (entry.type !== 'event') continue
    const event = entry.event
    if (event.type === 'turn/start') throw Error('未找到完整执行记录。')
    if (event.type === 'user/message' && event.data.source?.kind === 'user') userMessageCount++
    if (event.type === 'turn/end') {
      if (event.data.turn !== turnStart.data.turn) throw Error('当前会话记录不完整，请重新执行。')
      if (event.data.reason?.kind !== 'completed') {
        throw new WorkspaceTaskFinishedError('本轮执行中断，请在会话中核对后重试。')
      }
      if (userMessageCount !== 1 || toolCallCount > 1 || receiptsById.size > 1) {
        throw new WorkspaceTaskFinishedError('本轮包含多条输入、多个调用或多个结果，请单独重试。')
      }
      const receipt = receiptsById.values().next().value
      if (!receipt || hasToolFailure) throw new WorkspaceTaskFinishedError('会话未返回匹配的工具结果，请检查工具权限和会话回复。')
      // 返回本轮唯一且匹配工具调用的快照回执，包含归属会话、轮次、请求与快照 ID。
      return receipt
    }
    if (event.data.turn !== turnStart.data.turn) continue
    if (event.type === 'tool/call' && event.data.name === targetToolName) {
      toolCallCount++
      let toolArgs
      try {
        toolArgs = JSON.parse(event.data.arguments)
      } catch {
        continue
      }
      if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) continue
      const isMatchingRequest = taskRequest.mode === 'assessment'
        ? typeof toolArgs.workface === 'string' && toolArgs.workface.trim().toUpperCase() === taskRequest.workface &&
          (toolArgs.scope === undefined || toolArgs.scope === 'full') &&
          Object.keys(toolArgs).every(key => key === 'workface' || key === 'scope')
        : matchesWorkspaceTask(taskRequest, toolArgs) && Object.keys(toolArgs).length === Object.keys(taskRequest).length
      if (isMatchingRequest && event.data.callId != null) matchingCallIds.add(event.data.callId)
    }

    if (event.type === 'tool/result') {
      if (!matchingCallIds.has(event.data.message?.toolCallId)) continue
      if (event.data.message?.isError) hasToolFailure = true
    } else {
      const savedResult = taskResultFromEvent(event)
      if (!savedResult || !matchingCallIds.size || savedResult.task !== session ||
          savedResult.sourceRun !== String(turnStart.seq)) continue
    }

    const receipt = (businessResultMeta(event) as { waterWorkspace?: WorkspaceTaskReceipt } | undefined)?.waterWorkspace
    if (receipt?.session === session && receipt.run === String(turnStart.seq) && receipt.job &&
        matchesWorkspaceTask(taskRequest, receipt.job) && typeof receipt.id === 'string' && SNAPSHOT_ID_PATTERN.test(receipt.id)) {
      receiptsById.set(receipt.id, receipt)
    }
  }
  return '正在执行，等待本次结果'
}

export async function submitWorkspaceTaskAndWaitForReceipt(
  binding: any,
  job: WorkspaceTaskRequest,
  signal: AbortSignal,
  updateTaskStatus: (text: string) => void,
): Promise<WorkspaceTaskReceipt> {
  const { session, eventSource } = binding
  const assessment = job.mode === 'assessment'
  const args = assessment ? { workface: job.workface, scope: 'full' } : job
  const text =
    '水害研判页面请求：请直接调用 ' +
    (assessment ? ASSESSMENT_TOOL_NAME : MONITORING_TOOL_NAME) +
    '，参数为 ' +
    JSON.stringify(args) +
    '。仅执行一次，不委派，不修改参数。'
  signal.throwIfAborted()
  const submission = session.beginSubmission({ mode: 'queue', text, attachments: [] })
  const response = await session.prompt([{ type: 'text', text }], 'queue', signal, submission.requestId)
  signal.throwIfAborted()
  if (!response?.ok || !response.value?.accepted) throw Error('当前会话未接受任务，请检查会话状态。')
  return new Promise((resolve, reject) => {
    let isSettled = false
    const timer = setTimeout(() => finish(undefined, Error('等待超时，请先在会话中核对执行情况。')), 300000)
    const abort = () => finish(undefined, signal.reason)
    function finish(receipt?: WorkspaceTaskReceipt, error?: unknown) {
      if (isSettled) return
      isSettled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      unsubscribe()
      if (receipt) resolve(receipt)
      else reject(error)
    }
    function check() {
      if (isSettled) return
      try {
        const receiptOrStatus = findMatchingTaskReceipt(eventSource.getSnapshot().entries, session.sessionId, submission.requestId, job)
        if (typeof receiptOrStatus === 'string') updateTaskStatus(receiptOrStatus)
        else finish(receiptOrStatus)
      } catch (e) {
        finish(undefined, e)
      }
    }
    const unsubscribe = eventSource.subscribe(() => queueMicrotask(check))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
    else check()
  })
}

export async function readSnapshot(receipt: WorkspaceTaskReceipt, signal: AbortSignal): Promise<AssessmentPageSnapshot | MonitoringSnapshot> {
  if (receipt.job.mode === 'assessment') {
    const path = 'results/' + receipt.id
    const { job, session, assessment, hasMaps } = await fetchWorkspaceResource<
      Omit<AssessmentPageSnapshot, 'maps'> & { hasMaps: boolean }
    >(receipt.session, path, signal)
    if (!matchesWorkspaceTask(job, receipt.job) || session !== receipt.session || assessment.workfaceCode !== receipt.job.workface)
      throw Error('研判结果不匹配')
    const { maps } = hasMaps
      ? await fetchWorkspaceResource<Pick<AssessmentPageSnapshot, 'maps'>>(receipt.session, path + '/maps', signal)
      : { maps: null }
    if (hasMaps && (!maps || maps.workface !== assessment.workfaceCode || maps.version !== ROOF_MAPS_VERSION)) throw Error('研判图件不匹配')
    return {
      job, // 与本次回执核对过的工作面研判请求。
      session, // 与回执一致的根会话标识。
      assessment, // 供工作台页面和报告复读的业务结果。
      maps, // 已核对版本和工作面的独立图件，无图件时为空。
    }
  }
  const readPage = (offset: number) => fetchWorkspaceResource<MonitoringSnapshot & { total: number; offset: number }>(
    receipt.session, 'monitoring/' + receipt.id, signal, { offset: String(offset) },
  )
  const snapshot = await readPage(0)
  if (!matchesWorkspaceTask(snapshot.job, receipt.job) || (receipt.job.mode === 'history') !== ('unit' in snapshot))
    throw Error('监测快照不匹配')
  const { job, fetchedAt, total } = snapshot
  if (snapshot.offset !== 0 || !Number.isSafeInteger(total) || total < snapshot.readings.length) throw Error('监测快照不完整')
  while (snapshot.readings.length < total) {
    const offset = snapshot.readings.length
    if (!offset) throw Error('监测快照不完整')
    const page = await readPage(offset)
    if (!matchesWorkspaceTask(page.job, job) || page.fetchedAt !== fetchedAt) throw Error('监测快照不匹配')
    if (page.total !== total || page.offset !== offset || !page.readings.length || offset + page.readings.length > total)
      throw Error('监测快照不完整')
    if ('unit' in snapshot) {
      if (!('unit' in page) || page.unit !== snapshot.unit) throw Error('历史监测单位不一致')
      snapshot.readings.push(...page.readings)
    } else {
      if ('unit' in page) throw Error('监测快照不匹配')
      snapshot.readings.push(...page.readings)
    }
  }
  return 'unit' in snapshot
    ? { job: snapshot.job, fetchedAt, unit: snapshot.unit, readings: snapshot.readings }
    : { job: snapshot.job, fetchedAt, readings: snapshot.readings }
}
