import { businessResultMeta } from '@dsh-industry/analysis-runtime/contracts/task-result-event'
import {
  workspaceRoute,
  assessName,
  monitorName,
  sameJob,
  type Job,
  type Receipt,
  type Assessment,
  type MonitorData,
} from '../services/workspace/contracts.ts'

export async function resource<T>(
  session: string,
  path: string,
  signal: AbortSignal,
  params: Record<string, string> = {},
): Promise<T> {
  const url = workspaceRoute + '/' + path + '?' + new URLSearchParams({ ...params, session })
  const res = await fetch(url, { signal, credentials: 'same-origin', cache: 'no-store' })
  if (!res.ok) throw Error('资料不可用、快照已过期或权限已变更，请检查会话后重试。')
  return res.json()
}

// 先匹配原生提交，再按 turn/start 的 seq、根会话、工具参数和唯一结果引用匹配。
// 同轮可能批量消费多条输入，多个候选时拒绝猜测。
export function progress(entries: readonly any[], session: string, request: string, job: Job): Receipt | string {
  const index = entries.findLastIndex(
    (e) =>
      e.type === 'event' &&
      e.event.type === 'user/message' &&
      e.event.data.source?.kind === 'user' &&
      e.event.data.source.rpcId === request,
  )
  if (index < 0) return '已提交，等待会话执行'
  let start = index
  while (start >= 0 && entries[start].event.type !== 'turn/start') start--
  if (start < 0) throw Error('当前会话记录不完整，请重新执行。')
  const run = entries[start].event
  const matches = new Map<string, Receipt>()
  let inputs = 0
  for (let i = start + 1; i < entries.length; i++) {
    if (entries[i].type !== 'event') continue
    const event = entries[i].event
    if (event.type === 'turn/start') throw Error('未找到完整执行记录。')
    if (event.type === 'user/message' && event.data.source?.kind === 'user') inputs++
    if (event.type === 'turn/end') {
      if (event.data.turn !== run.data.turn || event.data.reason?.kind !== 'completed')
        throw Error('本轮执行中断，请在会话中核对后重试。')
      if (inputs !== 1 || matches.size > 1) throw Error('本轮包含多条输入或多个结果，请单独重试。')
      const result = matches.values().next().value
      if (!result) throw Error('会话未返回匹配的工具结果，请检查工具权限和会话回复。')
      return result
    }
    const receipt = (businessResultMeta(event) as { waterWorkspace?: Receipt } | undefined)?.waterWorkspace
    if (
      receipt?.session === session &&
      receipt.run === String(run.seq) &&
      receipt.job &&
      sameJob(job, receipt.job) &&
      /^[a-f0-9-]{36}$/.test(receipt.id)
    )
      matches.set(receipt.id, receipt)
  }
  return '正在执行，等待本次结果'
}

export async function submit(
  binding: any,
  job: Job,
  signal: AbortSignal,
  status: (text: string) => void,
): Promise<Receipt> {
  const { session, eventSource } = binding
  const assessment = job.mode === 'assessment'
  const args = assessment ? { workface: job.workface, scope: 'full' } : job
  const text =
    '水害研判页面请求：请直接调用 ' +
    (assessment ? assessName : monitorName) +
    '，参数为 ' +
    JSON.stringify(args) +
    '。仅执行一次，不委派，不修改参数。'
  signal.throwIfAborted()
  const submission = session.beginSubmission({ mode: 'queue', text, attachments: [] })
  const response = await session.prompt([{ type: 'text', text }], 'queue', signal, submission.requestId)
  signal.throwIfAborted()
  if (!response?.ok || !response.value?.accepted) throw Error('当前会话未接受任务，请检查会话状态。')
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(undefined, Error('等待超时，请先在会话中核对执行情况。')), 300000)
    const abort = () => finish(undefined, signal.reason)
    function finish(receipt?: Receipt, error?: unknown) {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      unsubscribe()
      if (receipt) resolve(receipt)
      else reject(error)
    }
    function check() {
      try {
        const r = progress(eventSource.getSnapshot().entries, session.sessionId, submission.requestId, job)
        if (typeof r === 'string') status(r)
        else finish(r)
      } catch (e) {
        finish(undefined, e)
      }
    }
    const unsubscribe = eventSource.subscribe(check)
    signal.addEventListener('abort', abort, { once: true })
    check()
  })
}

export async function readSnapshot(r: Receipt, signal: AbortSignal) {
  if (r.job.mode === 'assessment') {
    const path = 'results/' + r.id
    const data = await resource<Assessment & { hasMaps: boolean }>(r.session, path, signal)
    if (!sameJob(data.job, r.job) || data.result.session !== r.session || data.result.workface !== r.job.workface)
      throw Error('研判结果不匹配')
    if (data.hasMaps) {
      const { maps } = await resource<Pick<Assessment, 'maps'>>(r.session, path + '/maps', signal)
      if (!maps || maps.workface !== data.result.workface || maps.version !== 3) throw Error('研判图件不匹配')
      data.maps = maps
    }
    return data
  }
  const readings: MonitorData['readings'] = []
  while (true) {
    const page = await resource<MonitorData & { total: number }>(r.session, 'monitoring/' + r.id, signal, {
      offset: String(readings.length),
    })
    if (!sameJob(page.job, r.job)) throw Error('监测快照不匹配')
    readings.push(...page.readings)
    if (readings.length === page.total) return { ...page, readings }
    if (!page.readings.length || readings.length > page.total) throw Error('监测快照不完整')
  }
}
