import {
  MATRIX_SCORE_IDS, WARNING_NAMES, WATER_SOURCE_WEIGHTS_THOUSANDTHS,
  type ScoreId, type Rule, type MonitoringComposite, type ComprehensiveAssessmentResult,
} from '../../contracts.ts'

type AssessmentInput = { grade: number | null; unavailableReason?: string | null }
type ComprehensiveAssessmentInputs = Record<ScoreId, AssessmentInput> & { inflow: AssessmentInput & { increasePercent: number | null } }
type RuleCheck = boolean | undefined

export function distanceWarningGrade(distanceM: number): number {
  return [120, 90, 60, 30].filter(limit => distanceM < limit).length
}

const staticScore = (grade: number | null) => grade === null ? null : Math.max(1, grade - 1)
export const waterSourceLevelOf = (scoreThousandths: number): number => 1 + [633, 1055, 1477].filter(q => scoreThousandths >= q).length
export const matrixWarningGrade = (comprehensiveRiskScore: number): 1 | 3 | 4 => comprehensiveRiskScore <= 4 ? 1 : comprehensiveRiskScore <= 12 ? 3 : 4

function assessMonitoringComposite(inputs: ComprehensiveAssessmentInputs): MonitoringComposite {
  const grades = [inputs.C4.grade, inputs.inflow.grade]
  const hasMissingGrade = grades.includes(null)
  const orangeCount = grades.filter(grade => grade === 3).length
  const yellowCount = grades.filter(grade => grade === 2).length
  const isConfirmedRed = grades.includes(4) || orangeCount === 2
  const minimumGrade = orangeCount || yellowCount === 2 ? 3 : yellowCount ? 2 : 0
  return {
    warningGrade: isConfirmedRed ? 4 : hasMissingGrade ? null : minimumGrade, // C4 与涌水增幅可确认的监测复合等级。
    // 等级尚不能确定时，仅在已有观测足以判定橙色或黄色下限时给值。
    minimumWarningGrade: !isConfirmedRed && hasMissingGrade && minimumGrade > 0 ? minimumGrade : null,
  }
}

const matches = (grade: number | null, condition: (grade: number) => boolean): RuleCheck =>
  grade === null ? undefined : condition(grade)
const all = (...values: RuleCheck[]): RuleCheck => values.includes(false) ? false : values.includes(undefined) ? undefined : true
const any = (...values: RuleCheck[]): RuleCheck => values.includes(true) ? true : values.includes(undefined) ? undefined : false
const isRed = (grade: number) => grade === 4
const isOrange = (grade: number) => grade === 3
const atLeastOrange = (grade: number) => grade >= 3

export function assessComprehensive(inputs: ComprehensiveAssessmentInputs): ComprehensiveAssessmentResult {
  const richnessScore = staticScore(inputs.C1.grade)
  const roofWarningGrade = staticScore(inputs.C3.grade)
  const boreholeGrade = inputs.C4.grade
  const distanceWarningLevel = inputs.C5.grade
  const channelLevel = staticScore(inputs.C6.grade)
  const { warningGrade: compositeWarningGrade, minimumWarningGrade: compositeMinimumGrade } = assessMonitoringComposite(inputs)

  const isInflowRed = matches(inputs.inflow.grade, isRed)
  const isCompositeRed = matches(compositeWarningGrade, isRed)
  const isRoofRed = matches(roofWarningGrade, isRed)
  const isCompositeOrange = matches(compositeWarningGrade, isOrange)
  const isDistanceAtLeastOrange = matches(distanceWarningLevel, atLeastOrange)
  const isRoofAtLeastOrange = matches(roofWarningGrade, atLeastOrange)
  const isR3DistanceTriggered = all(compositeMinimumGrade === 3 ? true : isCompositeOrange, isDistanceAtLeastOrange)
  const isR3RoofTriggered = all(isCompositeOrange, isRoofAtLeastOrange)
  const checks: { rule: Rule; triggered: RuleCheck }[] = [
    { rule: 'R1', triggered: any(isCompositeRed, isRoofRed, isInflowRed) },
    { rule: 'R2', triggered: all(isCompositeOrange, matches(distanceWarningLevel, isOrange), matches(roofWarningGrade, isOrange)) },
    { rule: 'R3', triggered: any(isR3DistanceTriggered, isR3RoofTriggered) },
  ]
  const emergencyRuleId = checks.find(check => check.triggered === true)?.rule ?? null

  let matrixResult: ComprehensiveAssessmentResult['matrixResult'] = null
  if (emergencyRuleId === null && richnessScore !== null && roofWarningGrade !== null && boreholeGrade !== null &&
      distanceWarningLevel !== null && channelLevel !== null) {
    const weights = WATER_SOURCE_WEIGHTS_THOUSANDTHS
    const scoreThousandths = richnessScore * weights.C1 + roofWarningGrade * weights.C3 +
      boreholeGrade * weights.C4 + distanceWarningLevel * weights.C5
    const waterSourceLevel = waterSourceLevelOf(scoreThousandths)
    matrixResult = {
      scores: { C1: richnessScore, C3: roofWarningGrade, C4: boreholeGrade, C5: distanceWarningLevel, C6: channelLevel },
      waterSourceIndex: scoreThousandths / 1000, // S1 水源危险性指数，换算为实际权重对应的小数值。
      waterSourceLevel, // S1 所在的水源档位。
      comprehensiveRiskScore: waterSourceLevel * channelLevel, // 查综合预警等级表所用的乘积分数。
    }
  }

  const missingIndicators = [...MATRIX_SCORE_IDS, 'inflow' as const]
    .filter(id => inputs[id].grade === null)
    .map(id => ({ id, unavailableReason: inputs[id].unavailableReason ?? '缺少有效等级' }))
  const uncheckedRules = checks.filter(check => check.triggered === undefined).map(check => check.rule)
  const method = emergencyRuleId ? 'emergency' : matrixResult ? 'matrix' : 'unavailable'
  const warningGrade = emergencyRuleId ? 4 : matrixResult ? matrixWarningGrade(matrixResult.comprehensiveRiskScore) : null
  const warningConclusion = warningGrade === null
    ? '本次工作面顶板水害综合预警等级无法确定，需结合缺项数据进一步研判。'
    : `判定该工作面顶板水害综合预警等级为${WARNING_NAMES[warningGrade]}。`
  let description: string
  if (emergencyRuleId) {
    let evidence: string
    if (emergencyRuleId === 'R1') {
      const triggers = [
        isCompositeRed && '监测复合预警达到红色',
        isRoofRed && `静态危险性 ${inputs.C3.grade} 级换算后的顶板预警达到红色`,
        isInflowRed && (inputs.inflow.increasePercent === null ? '涌水量增幅预警达到红色' :
          `涌水量增幅为 ${inputs.inflow.increasePercent}%，达到红色预警条件`),
      ].filter(Boolean).join('、')
      evidence = `综合工作面顶板静态危险性及动态监测成果，${triggers}`
    } else if (emergencyRuleId === 'R2') {
      evidence = '监测复合预警、积水区距离预警及顶板预警均达到橙色'
    } else {
      const triggers = [
        compositeMinimumGrade === 3 ? '监测复合等级未确定，至少为橙色' : '监测复合预警达到橙色',
        isR3DistanceTriggered && `积水区距离预警达到${distanceWarningLevel === 3 ? '橙色' : '红色'}`,
        isR3RoofTriggered && `顶板预警达到${roofWarningGrade === 3 ? '橙色' : '红色'}`,
      ].filter(Boolean).join('，')
      evidence = `结合监测复合预警、积水区距离及顶板危险性分析，${triggers}`
    }
    description = `${evidence}，满足紧急预警规则 ${emergencyRuleId}，${warningConclusion}本次不再执行乘积矩阵计算。`
  } else if (matrixResult) {
    const { waterSourceIndex, waterSourceLevel, scores, comprehensiveRiskScore } = matrixResult
    description = '综合工作面富水性、静态危险性、长观孔水位及积水区距离四项指标，' +
      `计算水源危险性指数 S1 为 ${waterSourceIndex.toFixed(3)}，水源危险性等级为 ${waterSourceLevel} 级。` +
      `结合导水通道等级 ${scores.C6} 级，得到综合风险评分 ${comprehensiveRiskScore} 分，${warningConclusion}`
  } else {
    description = '根据当前已获得的静态分析及动态监测成果，尚无充分依据确认紧急红色预警，且部分综合评分指标缺失，' +
      '无法完成乘积矩阵评估。' + warningConclusion
  }

  return {
    method, // 紧急规则、乘积矩阵或无法判定，供正文和报告选择对应内容。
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
