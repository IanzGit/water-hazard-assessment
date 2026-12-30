import { ASSESSMENT_RULES_REVISION } from './assessment-rules.ts'
import { getCurrentTime } from '../../contracts.ts'
import type {
  DynamicAssessmentResult, MonitoringSource, RoofMapsDto, RoofWarningArgs, RoofWaterAssessmentResult,
  StaticAssessmentResult, WaterloggedAreaAssessment,
} from '../../contracts.ts'
import { loadMineDataContext, assessmentTargetIssue, loadAssessmentSpatialData, type RoofWarningSettings } from './mine-data.ts'
import { analyzeStaticWaterHazard, measureWaterloggedDistance, selectNearestBorehole } from './static-assessment.ts'
import { assessComprehensive } from './comprehensive-assessment.ts'
import {
  analyzeDynamicWarnings, formatPlatformCalendarTime, resolveAssessmentTime, type createMonitoringAccess,
} from './dynamic-assessment.ts'

export async function analyzeRoofWaterWarning(
  settings: RoofWarningSettings, args: RoofWarningArgs, signal: AbortSignal,
  getMonitoringAccess: () => ReturnType<typeof createMonitoringAccess>,
): Promise<{ assessment: RoofWaterAssessmentResult; mapData: RoofMapsDto | null }> {
  const { scope: assessmentScope = 'full', workface: workfaceCode } = args
  const currentTime = assessmentScope === 'static' ? null : getCurrentTime()
  const currentAssessmentTimeMs = currentTime === null ? null : resolveAssessmentTime(undefined, currentTime)
  const assessmentTimeMs = currentTime === null ? null : resolveAssessmentTime(args.assessment_time, currentTime)
  const assessmentTime = assessmentTimeMs === null ? null : formatPlatformCalendarTime(assessmentTimeMs)
  let unavailableReason: string | null = null
  const mineContext = await loadMineDataContext(settings, signal).catch(error => {
    signal.throwIfAborted()
    unavailableReason = error instanceof Error ? error.message : '无法读取本矿配置。'
    return null // 矿井资料上下文不可用，具体原因已记录到研判结果。
  })

  let staticAssessment: StaticAssessmentResult | null = null
  let dynamicAssessment: DynamicAssessmentResult | null = null
  let waterloggedAreaAssessment: WaterloggedAreaAssessment | null = null
  let comprehensiveAssessment: RoofWaterAssessmentResult['comprehensiveAssessment'] = null
  let mapData: RoofMapsDto | null = null
  let hasMonitoringRequests = false
  let monitoringSources: MonitoringSource | null = null
  let spatialFiles: RoofWaterAssessmentResult['sources']['spatialFiles'] = []

  if (mineContext) {
    const { mine } = mineContext
    unavailableReason = assessmentTargetIssue(mine, workfaceCode, args.mine)
    if (unavailableReason === null) {
      const spatial = await loadAssessmentSpatialData(mineContext, workfaceCode)
      if (assessmentScope !== 'dynamic') {
        const { mapData: staticMaps, ...staticResult } = await analyzeStaticWaterHazard(mine, workfaceCode, spatial, signal)
        staticAssessment = staticResult
        mapData = staticMaps
      }

      if (assessmentTimeMs !== null) {
        const borehole = selectNearestBorehole(mine, spatial)
        let monitoringAccess: ReturnType<typeof getMonitoringAccess> | null = null
        try {
          monitoringAccess = getMonitoringAccess()
        } catch {
          signal.throwIfAborted()
        }
        const isCurrentAssessment = assessmentTimeMs === currentAssessmentTimeMs
        dynamicAssessment = await analyzeDynamicWarnings(
          monitoringAccess?.read ?? 'unavailable', mine, borehole, assessmentTimeMs, signal, isCurrentAssessment,
        )
        if (assessmentScope === 'full') waterloggedAreaAssessment = measureWaterloggedDistance(spatial)
        if (monitoringAccess) {
          try {
            const requestedSource = monitoringAccess.buildSource()
            hasMonitoringRequests = !!requestedSource?.requests.length
            await monitoringAccess.authorizeSources()
            monitoringSources = requestedSource
          } catch {
            signal.throwIfAborted()
            dynamicAssessment = await analyzeDynamicWarnings('unauthorized', mine, borehole, assessmentTimeMs, signal)
          }
        }
      }

      if (staticAssessment && dynamicAssessment && waterloggedAreaAssessment) {
        const { waterRichness, waterConductingChannel, staticHazard } = staticAssessment.partitionResults
        const { boreholeWaterLevel, inflow } = dynamicAssessment
        comprehensiveAssessment = assessComprehensive({
          C1: waterRichness,
          C3: staticHazard,
          C4: { grade: boreholeWaterLevel.warningGrade, unavailableReason: boreholeWaterLevel.unavailableReason },
          C5: { grade: waterloggedAreaAssessment.warningGrade, unavailableReason: waterloggedAreaAssessment.unavailableReason },
          C6: waterConductingChannel,
          inflow: { grade: inflow.warningGrade, unavailableReason: inflow.unavailableReason, increasePercent: inflow.increasePercent },
        })
      }
      spatialFiles = spatial.spatialFiles
    }
  }

  const partitions = staticAssessment?.partitionResults
  const completedIndicators = [
    partitions?.waterRichness.specificCapacity,
    partitions?.waterConductingChannel.protectionMarginM,
    partitions?.staticHazard.hazardIndex,
    dynamicAssessment?.rainfall3h.cumulativeRainfallMm,
    dynamicAssessment?.rainfall6h.cumulativeRainfallMm,
    dynamicAssessment?.rainfall12h.cumulativeRainfallMm,
    dynamicAssessment?.inflow.increasePercent,
    dynamicAssessment?.drainage.dailyDrainageM3,
    dynamicAssessment?.boreholeWaterLevel.waterLevelDropM,
    waterloggedAreaAssessment?.distanceM,
    comprehensiveAssessment?.warningGrade,
  ].filter(representativeValue => representativeValue !== undefined)
  const assessmentStatus = !completedIndicators.some(representativeValue => representativeValue !== null) ? '无法评估'
    : completedIndicators.every(representativeValue => representativeValue !== null) ? '完成' : '部分完成'

  signal.throwIfAborted()
  return {
    assessment: {
      mineId: mineContext?.mine.mineId ?? null, // 部署矿井标识，配置加载失败时为空。
      mineName: mineContext?.mine.name ?? null, // 矿井显示名称，供正文和报告使用。
      workfaceCode, // 本次请求的工作面编号，工作台据此核对快照。
      assessmentTime, // 动态取数的统一截止时刻（北京时间），仅静态评估时为空。
      assessmentScope, // 请求范围，决定执行及展示哪些阶段。
      assessmentStatus, // 按各项实际取得的成果汇总完成情况。
      unavailableReason, // 配置加载或目标核对失败的原因，阶段缺项由各阶段记录。
      staticAssessment, // 静态代表值、等级和研判结论，跳过静态阶段时为空。
      dynamicAssessment, // 六项动态代表值、分项判定和研判描述，跳过动态阶段时为空。
      waterloggedAreaAssessment, // 最近积水区距离等级供综合 C5 使用，专业描述供正文和报告复用。
      comprehensiveAssessment, // 完整评估的综合结论及判定依据，分项成果由各自字段交付。
      sources: {
        configurationRevision: mineContext?.mine.revision ?? null, // 矿井配置版本，用于报告溯源。
        rulesRevision: ASSESSMENT_RULES_REVISION, // 本次生效的专业规则版本。
        spatialFiles, // 实际读取的空间资料及内容哈希。
        hasMonitoringRequests, // 是否发起过监测请求，撤权时只保留此事实。
        monitoringSources, // 监测请求来源，供交付及快照读取时复核地质权限。
      },
    },
    mapData, // 独立交付给聊天和页面的静态图件，没有可绘制分区时为空。
  }
}
