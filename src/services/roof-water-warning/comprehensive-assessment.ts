import { MATRIX_SCORE_IDS, type ScoreId, type Rule, type MonitoringComposite, type ComprehensiveAssessmentResult } from '../../contracts.ts'

type AssessmentInput = { grade: number | null; unavailableReason?: string | null }
type ComprehensiveAssessmentInputs = Record<ScoreId, AssessmentInput> & { inflow: AssessmentInput & { increasePercent: number | null } }
type RuleCheck = boolean | undefined

const WATER_SOURCE_WEIGHTS_THOUSANDTHS = { C1: 67, C3: 144, C4: 67, C5: 144 } as const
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
  const monitoringComposite = assessMonitoringComposite(inputs)

  const isInflowRed = matches(inputs.inflow.grade, isRed)
  const isCompositeRed = matches(monitoringComposite.warningGrade, isRed)
  const isRoofRed = matches(roofWarningGrade, isRed)
  const isCompositeOrange = matches(monitoringComposite.warningGrade, isOrange)
  const isDistanceAtLeastOrange = matches(distanceWarningLevel, atLeastOrange)
  const isRoofAtLeastOrange = matches(roofWarningGrade, atLeastOrange)
  const isR3DistanceTriggered = all(monitoringComposite.minimumWarningGrade === 3 ? true : isCompositeOrange, isDistanceAtLeastOrange)
  const isR3RoofTriggered = all(isCompositeOrange, isRoofAtLeastOrange)
  const r1Evidence = [
    isCompositeRed && '监测复合预警确定为红色',
    isRoofRed && '静态危险性换算为顶板红色',
    isInflowRed && (inputs.inflow.increasePercent === null ? '涌水量增幅达到 100%' :
      `涌水量增幅 ${inputs.inflow.increasePercent}%（触发阈值 100%）`),
  ].filter(Boolean).join('、')
  const checks: { rule: Rule; triggered: RuleCheck; triggeredRuleEvidence: string }[] = [
    { rule: 'R1', triggered: any(isCompositeRed, isRoofRed, isInflowRed), triggeredRuleEvidence: r1Evidence },
    { rule: 'R2', triggered: all(isCompositeOrange, matches(distanceWarningLevel, isOrange), matches(roofWarningGrade, isOrange)),
      triggeredRuleEvidence: '监测复合、积水区距离和顶板预警均为橙色' },
    { rule: 'R3', triggered: any(isR3DistanceTriggered, isR3RoofTriggered),
      triggeredRuleEvidence: [
        isR3DistanceTriggered && `监测复合预警${monitoringComposite.minimumWarningGrade === 3 ? '未确定，至少橙色' : '为橙色'}，积水区距离为${distanceWarningLevel === 3 ? '橙色' : '红色'}`,
        isR3RoofTriggered && `监测复合预警为橙色，顶板预警为${roofWarningGrade === 3 ? '橙色' : '红色'}`,
      ].filter(Boolean).join('。') },
  ]
  const triggeredRule = checks.find(check => check.triggered === true)
  // 记录首个命中规则的编号和触发依据，供正文与报告说明判定路径。
  const emergencyRule = triggeredRule ? { id: triggeredRule.rule, triggeredRuleEvidence: triggeredRule.triggeredRuleEvidence } : null

  let matrixResult: ComprehensiveAssessmentResult['matrixResult'] = null
  if (!emergencyRule && richnessScore !== null && roofWarningGrade !== null && boreholeGrade !== null &&
      distanceWarningLevel !== null && channelLevel !== null) {
    const weights = WATER_SOURCE_WEIGHTS_THOUSANDTHS
    const scoreThousandths = richnessScore * weights.C1 + roofWarningGrade * weights.C3 +
      boreholeGrade * weights.C4 + distanceWarningLevel * weights.C5
    const waterSourceLevel = waterSourceLevelOf(scoreThousandths)
    matrixResult = {
      // 每项保留原始等级、进入模型的评分及评分用途，供报告逐项复核。
      scores: {
        C1: { originalGrade: inputs.C1.grade!, score: richnessScore, role: 'S1 权重 ' + (weights.C1 / 1000).toFixed(3) },
        C3: { originalGrade: inputs.C3.grade!, score: roofWarningGrade, role: 'S1 权重 ' + (weights.C3 / 1000).toFixed(3) },
        C4: { originalGrade: boreholeGrade, score: boreholeGrade, role: 'S1 权重 ' + (weights.C4 / 1000).toFixed(3) },
        C5: { originalGrade: distanceWarningLevel, score: distanceWarningLevel, role: 'S1 权重 ' + (weights.C5 / 1000).toFixed(3) },
        C6: { originalGrade: inputs.C6.grade!, score: channelLevel, role: '通道档位' },
      },
      waterSourceIndex: scoreThousandths / 1000, // S1 水源危险性指数，换算为实际权重对应的小数值。
      waterSourceLevel, // S1 所在的水源档位。
      channelLevel, // C6 换算得到的导水通道档位。
      comprehensiveRiskScore: waterSourceLevel * channelLevel, // 查综合预警等级表所用的乘积分数。
    }
  }

  const missingIndicators = [...MATRIX_SCORE_IDS, 'inflow' as const]
    .filter(id => inputs[id].grade === null)
    .map(id => ({ id, unavailableReason: inputs[id].unavailableReason ?? '缺少有效等级' }))
  const uncheckedRules = checks.filter(check => check.triggered === undefined).map(check => check.rule)
  const method = emergencyRule ? 'emergency' : matrixResult ? 'matrix' : 'unavailable'
  const warningGrade = emergencyRule ? 4 : matrixResult ? matrixWarningGrade(matrixResult.comprehensiveRiskScore) : null
  const description = emergencyRule
    ? emergencyRule.triggeredRuleEvidence + '。已满足紧急规则，跳过乘积矩阵。'
    : matrixResult
      ? `水源危险性指数 S1 = ${matrixResult.waterSourceIndex.toFixed(3)}，对应 ${matrixResult.waterSourceLevel} 级。通道为 ${matrixResult.channelLevel} 级，乘积 ${matrixResult.comprehensiveRiskScore} 分。`
      : '综合等级无法确定。'

  return {
    method, // 紧急规则、乘积矩阵或无法判定，供正文和报告选择对应内容。
    warningGrade, // 最终的工作面综合预警等级，两条路径均不能确定时为空。
    monitoringComposite, // 监测复合等级或已确认的下限，是紧急规则的输入。
    emergencyRule, // 命中的规则编号和证据，未命中时为空。
    matrixResult, // 实际计算所得的评分与矩阵档位，未执行时为空。
    missingIndicators, // 缺少有效等级的指标编号及原因。
    uncheckedRules, // 因输入缺项而无法完整核查的紧急规则编号。
    description, // 可直接展示的综合判定说明。
  }
}
