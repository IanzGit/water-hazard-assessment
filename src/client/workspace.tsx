import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { HomePage } from './HomePage.tsx'
import { ResultPage } from './ResultPage.tsx'
import { styles } from './styles.ts'
import { readSnapshot, fetchWorkspaceResource, submitWorkspaceTaskAndWaitForReceipt } from './workspace-api.ts'
import { SNAPSHOT_ID_PATTERN } from '../contracts.ts'
import type {
  AssessmentPageSnapshot, CurrentMonitoringSnapshot, HistoryMonitoringSnapshot, MineOverview, WorkspaceTaskRequest, WorkspaceTaskReceipt,
} from '../contracts.ts'

// 只记本标签页的结果引用。刷新或重新打开时必须重新走资源授权。
function readSavedWorkspaceReference(session: string, key: string) {
  try {
    return sessionStorage.getItem('coal.water.' + session + '.' + key)
  } catch {
    return null
  }
}

function writeSavedWorkspaceReference(session: string, key: string, serializedValue: string | null) {
  const storageKey = 'coal.water.' + session + '.' + key
  try {
    if (serializedValue === null) sessionStorage.removeItem(storageKey)
    else sessionStorage.setItem(storageKey, serializedValue)
  } catch {
    // 隐私模式下可继续使用当前结果。
  }
}

function SessionWorkspace({ sessions, id }: { sessions: any; id: string }) {
  const [mineOverview, setMineOverview] = useState<MineOverview>(),
    [currentMonitoring, setCurrentMonitoring] = useState<CurrentMonitoringSnapshot>(),
    [monitoringHistory, setMonitoringHistory] = useState<HistoryMonitoringSnapshot>()
  const [assessmentSnapshot, setAssessmentSnapshot] = useState<{ snapshot: AssessmentPageSnapshot; receipt: WorkspaceTaskReceipt }>(),
    [isResultPageVisible, setResultPageVisible] = useState(false)
  const [overviewError, setOverviewError] = useState('')
  const [taskStatus, setTaskStatus] = useState(''),
    [taskError, setTaskError] = useState('')
  const workspaceLifetime = useRef<AbortController>(new AbortController()),
    isTaskInFlight = useRef(false)
  const overviewRequest = useRef<AbortController>()
  const retainedSession = useRef<any>()
  async function loadWorkfaceOverview(workfaceCode?: string) {
    overviewRequest.current?.abort()
    const abortController = new AbortController()
    overviewRequest.current = abortController
    try {
      const overview = await fetchWorkspaceResource<MineOverview>(id, 'catalog', abortController.signal, workfaceCode ? { workface: workfaceCode } : {})
      if (!abortController.signal.aborted) {
        setMineOverview(overview)
        setOverviewError('')
      }
    } catch {
      if (!abortController.signal.aborted) {
        setMineOverview(undefined)
        setOverviewError('资料未加载，请核对当前会话的水害研判权限。')
      }
    }
  }
  function navigateToResultPage(isVisible: boolean) {
    setResultPageVisible(isVisible)
    writeSavedWorkspaceReference(id, 'visible', isVisible ? 'yes' : null)
  }
  useEffect(() => {
    const abortController = new AbortController()
    workspaceLifetime.current = abortController
    try {
      const sessionHandle = sessions.retain(id, { source: 'controllerOperation', signal: abortController.signal })
      retainedSession.current = sessionHandle
      sessionHandle.ready.catch(() => {
        if (!abortController.signal.aborted) setTaskError('会话未就绪，请重新选择。')
      })
    } catch {
      setTaskError('无法取得当前会话。')
    }
    void loadWorkfaceOverview()
    for (const key of ['current', 'assessment']) {
      const raw = readSavedWorkspaceReference(id, key)
      if (!raw) continue
      void (async () => {
        try {
          const receipt = JSON.parse(raw) as WorkspaceTaskReceipt
          if (receipt.session !== id || receipt.job.mode !== key || !SNAPSHOT_ID_PATTERN.test(receipt.id))
            throw Error()
          const workspaceSnapshot = await readSnapshot(receipt, abortController.signal)
          if (abortController.signal.aborted || readSavedWorkspaceReference(id, key) !== raw) return
          if ('assessment' in workspaceSnapshot) {
            setAssessmentSnapshot({ snapshot: workspaceSnapshot, receipt })
            setResultPageVisible(readSavedWorkspaceReference(id, 'visible') === 'yes')
          } else if (!('unit' in workspaceSnapshot)) setCurrentMonitoring(workspaceSnapshot)
        } catch {
          if (!abortController.signal.aborted && readSavedWorkspaceReference(id, key) === raw) {
            writeSavedWorkspaceReference(id, key, null)
            setTaskError('上次快照已不可用，请重新获取。')
          }
        }
      })()
    }
    return () => {
      abortController.abort()
      overviewRequest.current?.abort()
      retainedSession.current?.release()
    }
  }, [id, sessions])

  async function reopenAssessment() {
    if (isTaskInFlight.current || !assessmentSnapshot) return
    isTaskInFlight.current = true
    const signal = workspaceLifetime.current.signal
    setTaskStatus('正在核对本次结果…')
    try {
      const workspaceSnapshot = await readSnapshot(assessmentSnapshot.receipt, signal)
      signal.throwIfAborted()
      if (!('assessment' in workspaceSnapshot)) throw Error()
      setAssessmentSnapshot({ receipt: assessmentSnapshot.receipt, snapshot: workspaceSnapshot })
      setTaskError('')
      navigateToResultPage(true)
    } catch {
      if (!signal.aborted) {
        setAssessmentSnapshot(undefined)
        writeSavedWorkspaceReference(id, 'assessment', null)
        setTaskError('上次结果已过期或权限已变更，请重新研判。')
      }
    } finally {
      isTaskInFlight.current = false
      if (!signal.aborted) setTaskStatus('')
    }
  }
  async function executeWorkspaceTask(job: WorkspaceTaskRequest) {
    if (isTaskInFlight.current) return
    const signal = workspaceLifetime.current.signal
    isTaskInFlight.current = true
    setTaskError('')
    setTaskStatus('正在提交至当前会话…')
    if (job.mode === 'assessment') {
      setAssessmentSnapshot(undefined)
      navigateToResultPage(false)
    }
    if (job.mode === 'history') setMonitoringHistory(undefined)
    if (job.mode === 'current') setCurrentMonitoring(undefined)
    writeSavedWorkspaceReference(id, job.mode, null)
    try {
      const binding = await retainedSession.current?.ready
      if (binding?.sessionId !== id) throw Error('会话尚未就绪。')
      const receipt = await submitWorkspaceTaskAndWaitForReceipt(binding, job, signal, setTaskStatus)
      const workspaceSnapshot = await readSnapshot(receipt, signal)
      signal.throwIfAborted()
      if ('assessment' in workspaceSnapshot) {
        setAssessmentSnapshot({ snapshot: workspaceSnapshot, receipt })
        navigateToResultPage(true)
      } else if ('unit' in workspaceSnapshot) setMonitoringHistory(workspaceSnapshot)
      else setCurrentMonitoring(workspaceSnapshot)
      if (job.mode !== 'history') writeSavedWorkspaceReference(id, job.mode, JSON.stringify(receipt))
    } catch (error) {
      if (!signal.aborted) setTaskError(error instanceof Error ? error.message : '执行失败，请检查会话。')
    } finally {
      isTaskInFlight.current = false
      if (!signal.aborted) setTaskStatus('')
    }
  }
  return (
    <>
      <div className="workspaceHome" hidden={isResultPageVisible && !!assessmentSnapshot}>
        {mineOverview ? (
          <HomePage
            mineOverview={mineOverview}
            session={id}
            select={(face) => void loadWorkfaceOverview(face)}
            current={currentMonitoring}
            history={monitoringHistory}
            busy={taskStatus}
            run={executeWorkspaceTask}
            error={taskError}
            last={
              assessmentSnapshot && assessmentSnapshot.snapshot.assessment.workfaceCode === mineOverview.selectedWorkfaceCode ? () => void reopenAssessment() : undefined
            }
          />
        ) : (
          <p>
            {overviewError || taskError || '正在加载水害资料…'}{' '}
            {(overviewError || taskError) && <button onClick={() => void loadWorkfaceOverview()}>重试</button>}
          </p>
        )}
      </div>
      {isResultPageVisible && assessmentSnapshot && (
        <ResultPage
          snapshot={assessmentSnapshot.snapshot}
          receipt={assessmentSnapshot.receipt}
          signal={workspaceLifetime.current.signal}
          back={() => {
            navigateToResultPage(false)
            if (mineOverview?.selectedWorkfaceCode !== assessmentSnapshot.snapshot.job.workface) void loadWorkfaceOverview(assessmentSnapshot.snapshot.job.workface)
          }}
        />
      )}
    </>
  )
}

export function WaterHazardWorkspace({ sessions }: { sessions: any }) {
  const sessionDirectory: any = useSyncExternalStore(
    (fn) => sessions.list.subscribe(fn),
    () => sessions.list.getSnapshot(),
  )
  const rootSessionIds: string[] = sessionDirectory.ids.filter((s: string) => sessionDirectory.byId[s]?.origin !== 'subagent')
  const mainViewSessionIds = rootSessionIds.filter((s) => sessionDirectory.byId[s]?.retainedBy?.mainView > 0)
  const [selectedSessionId, selectSession] = useState('')
  const workspaceSessionId = mainViewSessionIds.length === 1 ? mainViewSessionIds[0] : rootSessionIds.includes(selectedSessionId) ? selectedSessionId : ''
  useEffect(() => {
    if (mainViewSessionIds.length === 1) selectSession(mainViewSessionIds[0])
  }, [workspaceSessionId])
  return (
    <div className="wh workspace">
      <style>{styles}</style>
      {mainViewSessionIds.length !== 1 && (
        <div className="row session">
          <span>执行会话</span>
          <select aria-label="执行会话" value={workspaceSessionId} onChange={(e) => selectSession(e.target.value)}>
            <option value="">请选择已有会话</option>
            {rootSessionIds.map((s) => (
              <option key={s} value={s}>
                {sessionDirectory.byId[s].displayTitle}
              </option>
            ))}
          </select>
        </div>
      )}
      {workspaceSessionId ? (
        <SessionWorkspace key={workspaceSessionId} sessions={sessions} id={workspaceSessionId} />
      ) : (
        <section className="panel">
          <h2>水害研判</h2>
          <p>请先选择可用的 DSH 会话。若暂无会话，请先新建对话。</p>
        </section>
      )}
    </div>
  )
}
