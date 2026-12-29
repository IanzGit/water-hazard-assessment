import type { RoofMapsDto, RoofWarningArgs, RoofWarningResult } from '../../contracts.ts'
import { loadMineDataContext, findAssessmentTarget, loadAssessmentSpatialData, type RoofWarningSettings } from './mine-data.ts'
import { analyzeStaticWaterHazard, measureWaterloggedDistance, selectNearestBorehole } from './static-assessment.ts'
import { assessComprehensive, distanceWarningGrade } from './comprehensive-assessment.ts'
import {
  analyzeDynamicWarnings, formatPlatformCalendarTime, resolveAssessmentTime, unavailableMonitoring,
  type createMonitoringAccess,
} from './dynamic-assessment.ts'

export async function analyzeRoofWaterWarning(
  settings: RoofWarningSettings, args: RoofWarningArgs, startedAt: number, signal: AbortSignal,
  getMonitoringAccess: () => ReturnType<typeof createMonitoringAccess>,
): Promise<{
  assessment: Omit<RoofWarningResult, 'session' | 'answer' | 'receipt' | 'roofMaps' | 'mapWarning'>
  maps?: RoofMapsDto
  blockedReason?: string
}> {
  const { scope = 'full', workface } = args
  const assessmentTimeMs = scope === 'static' ? undefined : resolveAssessmentTime(args.assessment_time, startedAt)
  const assessment = {
    scope, workface, status: '无法评估' as const,
    ...(assessmentTimeMs === undefined ? {} : { assessmentTime: formatPlatformCalendarTime(assessmentTimeMs) }),
  }
  const mineContext = await loadMineDataContext(settings, signal).catch(error => {
    signal.throwIfAborted()
    return { reason: error instanceof Error ? error.message : '无法读取本矿配置。' }
  })
  if ('reason' in mineContext) return { assessment, blockedReason: mineContext.reason }
  const { mine } = mineContext
  const target = findAssessmentTarget(mine, workface, args.mine)
  if (target.error) return { assessment, blockedReason: target.error }

  const spatial = await loadAssessmentSpatialData(mineContext, workface)
  const [staticAssessment, dynamicAssessment, waterloggedDistance] = await Promise.all([
    scope === 'dynamic' ? undefined : analyzeStaticWaterHazard(mine, workface, spatial, signal),
    assessmentTimeMs === undefined ? undefined : (async () => {
      const borehole = await selectNearestBorehole(mine, spatial)
      let monitoringAccess: ReturnType<typeof getMonitoringAccess>
      let indicators
      try {
        monitoringAccess = getMonitoringAccess()
        const isCurrentAssessment = assessmentTimeMs === resolveAssessmentTime(undefined, startedAt)
        indicators = await analyzeDynamicWarnings(monitoringAccess.read, mine, borehole, assessmentTimeMs, signal, isCurrentAssessment)
      } catch {
        signal.throwIfAborted()
        return { indicators: unavailableMonitoring(mine, borehole, '动态数据服务不可用') }
      }
      try {
        await monitoringAccess.authorizeSources()
        return { indicators, source: monitoringAccess.buildSource() }
      } catch {
        signal.throwIfAborted()
        return { indicators: unavailableMonitoring(mine, borehole, '动态来源未获授权') }
      }
    })(),
    scope === 'full' ? measureWaterloggedDistance(mine, spatial) : undefined,
  ])

  const staticIndicators = staticAssessment?.indicatorsByKind
  const dynamicIndicators = dynamicAssessment?.indicators
  const boreholeWaterLevel = dynamicIndicators?.find(indicator => indicator.metric === 'borehole')
  const mineInflow = dynamicIndicators?.find(indicator => indicator.metric === 'inflow')
  const comprehensive = waterloggedDistance && staticIndicators ? assessComprehensive({
    C1: staticIndicators.richness,
    C3: staticIndicators.hazard,
    C4: { grade: boreholeWaterLevel?.grade, reason: boreholeWaterLevel?.evidence },
    C5: waterloggedDistance.value
      ? { grade: distanceWarningGrade(waterloggedDistance.value.distanceM) }
      : { reason: waterloggedDistance.reason },
    C6: staticIndicators.channel,
    inflow: { grade: mineInflow?.grade, reason: mineInflow?.evidence, value: mineInflow?.value },
  }) : undefined

  // 外部快照保留有序数组。综合判定直接使用具名分项。
  const staticSummary = staticAssessment && {
    areaM2: staticAssessment.areaM2,
    indicators: Object.values(staticAssessment.indicatorsByKind),
    sources: staticAssessment.sources,
    basis: staticAssessment.basis,
  }
  const completedIndicators = [
    ...(staticSummary?.indicators.map(indicator => indicator.value !== undefined) ?? []),
    ...(dynamicIndicators?.map(indicator => indicator.value !== undefined) ?? []),
    ...(comprehensive ? [waterloggedDistance?.value !== undefined, comprehensive.method !== 'unavailable'] : []),
  ]
  const status = !completedIndicators.some(Boolean) ? '无法评估'
    : completedIndicators.every(Boolean) ? '完成' : '部分完成'

  return {
    assessment: {
      ...assessment, status, mineId: mine.mineId, mineName: mine.name, catalogRevision: mine.revision,
      ...(staticSummary ? { static: staticSummary } : {}),
      ...(dynamicIndicators ? { dynamic: dynamicIndicators } : {}),
      ...(waterloggedDistance ? { distance: waterloggedDistance } : {}),
      ...(comprehensive ? { comprehensive } : {}),
      ...(scope === 'dynamic' ? { spatialSources: spatial.sources } : {}),
      ...(dynamicAssessment?.source ? { monitoringSource: dynamicAssessment.source } : {}),
    },
    maps: staticAssessment?.mapData,
  }
}
