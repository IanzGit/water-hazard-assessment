import { formatWarningGrade, type ScoreId, type ComprehensiveAssessmentResult } from '../../contracts.ts'
import {
  ASSESSMENT_SCORE_NAMES, COMPREHENSIVE_WARNING_MATRIX, EMERGENCY_RULES, INFLOW_WARNING_RULE, MATRIX_SCORE_IDS,
  MONITORING_COMPOSITE_MATRIX, RESPONSE_MEASURES_BY_GRADE, STATIC_SCORE_CONVERSION, WATER_SOURCE_RULE, WARNING_LEVELS,
} from './assessment-rules.ts'

type AssessmentInput = { grade: number | null; unavailableReason?: string | null }
type ComprehensiveAssessmentInputs = Record<ScoreId, AssessmentInput> & { inflow: AssessmentInput & { increasePercent: number | null } }
const matchesGrade = (grade: number | null, expected: number) => grade === null ? undefined : grade === expected
const reachesGrade = (grade: number | null, minimum: number) => grade === null ? undefined : grade >= minimum

// 紧急条件沿用三态逻辑：已有证据可确定与、或结果时，缺项不改变该结果。
type EmergencyCheck = boolean | undefined
const all = (...conditions: EmergencyCheck[]): EmergencyCheck =>
  conditions.includes(false) ? false : conditions.includes(undefined) ? undefined : true
const any = (...conditions: EmergencyCheck[]): EmergencyCheck =>
  conditions.includes(true) ? true : conditions.includes(undefined) ? undefined : false

export function assessComprehensive(inputs: ComprehensiveAssessmentInputs): ComprehensiveAssessmentResult {
  const { minimumScore, subtractFromStaticGrade } = STATIC_SCORE_CONVERSION
  const staticScore = (grade: number | null) => grade === null ? null : Math.max(minimumScore, grade - subtractFromStaticGrade)
  const richnessScore = staticScore(inputs.C1.grade)
  const roofWarningGrade = staticScore(inputs.C3.grade)
  const boreholeGrade = inputs.C4.grade
  const distanceWarningLevel = inputs.C5.grade
  const channelLevel = staticScore(inputs.C6.grade)
  const inflowGrade = inputs.inflow.grade

  const { red, orange, yellow } = WARNING_LEVELS
  const knownGrade = boreholeGrade ?? inflowGrade
  const compositeWarningGrade = boreholeGrade !== null && inflowGrade !== null
    ? MONITORING_COMPOSITE_MATRIX[boreholeGrade][inflowGrade]
    : knownGrade === red.grade ? red.grade : null
  const compositeMinimumGrade = compositeWarningGrade === null && (knownGrade === orange.grade || knownGrade === yellow.grade)
    ? knownGrade : null

  const { R1, R2, R3 } = EMERGENCY_RULES
  const compositeMatchesR1 = matchesGrade(compositeWarningGrade, R1.matchGrade)
  const roofMatchesR1 = matchesGrade(roofWarningGrade, R1.matchGrade)
  const inflowMatchesR1 = matchesGrade(inflowGrade, R1.matchGrade)
  const compositeMatchesR3 = matchesGrade(compositeWarningGrade, R3.matchGrade)
  // 复合等级仅确定下限时，只能作为距离分支的证据。
  const distanceTriggersR3 = all(compositeMinimumGrade === R3.matchGrade ? true : compositeMatchesR3,
    reachesGrade(distanceWarningLevel, R3.matchGrade))
  const roofTriggersR3 = all(compositeMatchesR3, reachesGrade(roofWarningGrade, R3.matchGrade))
  const checks = [
    { rule: R1, triggered: any(compositeMatchesR1, roofMatchesR1, inflowMatchesR1) },
    { rule: R2, triggered: all(matchesGrade(compositeWarningGrade, R2.matchGrade),
      matchesGrade(distanceWarningLevel, R2.matchGrade), matchesGrade(roofWarningGrade, R2.matchGrade)) },
    { rule: R3, triggered: any(distanceTriggersR3, roofTriggersR3) },
  ]
  const emergency = checks.find(check => check.triggered === true)?.rule
  const emergencyRuleId = emergency?.id ?? null

  let matrixResult: ComprehensiveAssessmentResult['matrixResult'] = null
  if (!emergency && richnessScore !== null && roofWarningGrade !== null && boreholeGrade !== null &&
      distanceWarningLevel !== null && channelLevel !== null) {
    const scores = { C1: richnessScore, C3: roofWarningGrade, C4: boreholeGrade, C5: distanceWarningLevel, C6: channelLevel }
    const { weightsThousandths: weights, scale, levelsThousandths } = WATER_SOURCE_RULE
    const scoreThousandths = scores.C1 * weights.C1 + scores.C3 * weights.C3 + scores.C4 * weights.C4 + scores.C5 * weights.C5
    const waterSourceLevel = levelsThousandths.findLast(level =>
      !('minInclusive' in level) || scoreThousandths >= level.minInclusive)!.grade
    matrixResult = {
      scores, waterSourceIndex: scoreThousandths / scale, waterSourceLevel,
      comprehensiveRiskScore: waterSourceLevel * channelLevel,
    }
  }

  const missingIndicators = [...MATRIX_SCORE_IDS, 'inflow' as const]
    .filter(id => inputs[id].grade === null)
    .map(id => ({ id, unavailableReason: inputs[id].unavailableReason ?? '缺少有效等级' }))
  const uncheckedRules = checks.filter(check => check.triggered === undefined).map(check => check.rule.id)
  const method = emergencyRuleId ? 'emergency' : matrixResult ? 'matrix' : 'unavailable'
  const warningGrade = emergency?.warningGrade ?? (matrixResult
    ? COMPREHENSIVE_WARNING_MATRIX[matrixResult.waterSourceLevel - 1][matrixResult.scores.C6 - 1] : null)
  const warningConclusion = warningGrade === null
    ? '本次工作面顶板水害综合预警等级无法确定，需结合缺项数据进一步研判。'
    : `判定该工作面顶板水害综合预警等级为${formatWarningGrade(warningGrade)}。`
  let description: string
  if (emergency) {
    const matchGradeName = formatWarningGrade(emergency.matchGrade)
    let evidence: string
    if (emergencyRuleId === 'R1') {
      const triggers = [
        compositeMatchesR1 && `监测复合预警达到${matchGradeName}`,
        roofMatchesR1 && `静态危险性 ${inputs.C3.grade} 级换算后的顶板预警达到${matchGradeName}`,
        inflowMatchesR1 && (inputs.inflow.increasePercent === null ? `涌水量增幅预警达到${matchGradeName}` :
          `涌水量增幅为 ${inputs.inflow.increasePercent}${INFLOW_WARNING_RULE.unit}，达到${matchGradeName}条件`),
      ].filter(Boolean).join('、')
      evidence = `综合工作面顶板静态危险性及动态监测成果，${triggers}`
    } else if (emergencyRuleId === 'R2') {
      evidence = `监测复合预警、积水区距离预警及顶板预警均达到${matchGradeName}`
    } else {
      const triggers = [
        compositeMinimumGrade === EMERGENCY_RULES.R3.matchGrade ? `监测复合等级未确定，至少为${matchGradeName}` : `监测复合预警达到${matchGradeName}`,
        distanceTriggersR3 && distanceWarningLevel !== null && `积水区距离预警达到${formatWarningGrade(distanceWarningLevel)}`,
        roofTriggersR3 && roofWarningGrade !== null && `顶板预警达到${formatWarningGrade(roofWarningGrade)}`,
      ].filter(Boolean).join('，')
      evidence = `结合监测复合预警、积水区距离及顶板危险性分析，${triggers}`
    }
    description = `${evidence}，满足紧急预警规则 ${emergencyRuleId}，${warningConclusion}本次不再执行乘积矩阵计算。`
  } else if (matrixResult) {
    const { waterSourceIndex, waterSourceLevel, scores, comprehensiveRiskScore } = matrixResult
    const waterSourceNames = Object.keys(WATER_SOURCE_RULE.weightsThousandths)
      .map(id => ASSESSMENT_SCORE_NAMES[id as keyof typeof WATER_SOURCE_RULE.weightsThousandths])
    description = `综合工作面${waterSourceNames.slice(0, -1).join('、')}及${waterSourceNames.at(-1)}四项指标，` +
      `计算水源危险性指数 S1 为 ${waterSourceIndex.toFixed(3)}，水源危险性等级为 ${waterSourceLevel} 级。` +
      `结合导水通道等级 ${scores.C6} 级，得到综合风险评分 ${comprehensiveRiskScore} 分，${warningConclusion}`
  } else {
    description = `根据当前已获得的静态分析及动态监测成果，尚无充分依据确认紧急${WARNING_LEVELS.red.name}，且部分综合评分指标缺失，` +
      '无法完成乘积矩阵评估。' + warningConclusion
  }

  return {
    method, // 紧急规则、乘积矩阵或无法判定，供正文和报告选择对应内容。
    responseMeasures: warningGrade === null ? null : RESPONSE_MEASURES_BY_GRADE[warningGrade],
    warningGrade, // 最终的工作面综合预警等级，两条路径均不能确定时为空。
    monitoringComposite: {
      warningGrade: compositeWarningGrade, // 长观孔水位与涌水增幅确定的监测复合等级。
      minimumWarningGrade: compositeMinimumGrade, // 复合等级尚未确定时已有依据支持的下限。
    },
    emergencyRuleId, // 首个已确定命中的紧急规则编号，未确定触发时为空。
    matrixResult, // 五项评分、水源指数及等级和综合风险分数，矩阵未执行时为空。
    missingIndicators, // 缺少有效等级的指标编号及原因。
    uncheckedRules, // 因输入缺项而无法完整核查的紧急规则编号。
    description, // 可直接展示的综合判定说明。
  }
}
