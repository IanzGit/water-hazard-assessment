import { ASSESSMENT_SCORE_NAMES, type ScoreId, type Rule, type MonitoringComposite, type ComprehensiveResult } from '../../contracts.ts'

type AssessmentInput = { grade?: number; reason?: string }
type ComprehensiveAssessmentInputs = Record<ScoreId, AssessmentInput> & { inflow: AssessmentInput & { value?: number } }
type RuleCheck = boolean | undefined

const WATER_SOURCE_WEIGHTS_THOUSANDTHS = { C1: 67, C3: 144, C4: 67, C5: 144 } as const
const ASSESSMENT_SCORE_IDS = Object.keys(ASSESSMENT_SCORE_NAMES) as ScoreId[]
const MONITORING_COMPOSITE_INPUTS = ['C4', 'inflow'] as const
const inputName = (id: keyof ComprehensiveAssessmentInputs) => id === 'inflow' ? '涌水量增幅' : ASSESSMENT_SCORE_NAMES[id]

export function distanceWarningGrade(distanceM: number) {
  return [120, 90, 60, 30].filter(limit => distanceM < limit).length
}

const staticScore = (grade: number | undefined) => grade === undefined ? undefined : Math.max(1, grade - 1)
export const waterSourceLevelOf = (scoreThousandths: number) => 1 + [633, 1055, 1477].filter(q => scoreThousandths >= q).length
export const matrixWarningGrade = (comprehensiveRiskScore: number) => comprehensiveRiskScore <= 4 ? 1 : comprehensiveRiskScore <= 12 ? 3 : 4

function assessMonitoringComposite(inputs: ComprehensiveAssessmentInputs): MonitoringComposite {
  const grades = MONITORING_COMPOSITE_INPUTS.map(id => inputs[id].grade)
  const missing = MONITORING_COMPOSITE_INPUTS.filter(id => inputs[id].grade === undefined).map(inputName)
  const orange = grades.filter(g => g === 3).length
  const yellow = grades.filter(g => g === 2).length
  if (grades.includes(4) || orange >= 2) return { grade: 4, missing }
  const minimum = orange || yellow >= 2 ? 3 : yellow ? 2 : 0
  if (missing.length) return minimum ? { minimum, missing } : { missing }
  return { grade: minimum, missing }
}

const matches = (grade: number | undefined, condition: (grade: number) => boolean): RuleCheck =>
  grade === undefined ? undefined : condition(grade)
const all = (...values: RuleCheck[]): RuleCheck => values.includes(false) ? false : values.includes(undefined) ? undefined : true
const any = (...values: RuleCheck[]): RuleCheck => values.includes(true) ? true : values.includes(undefined) ? undefined : false
const isRed = (grade: number) => grade === 4
const isOrange = (grade: number) => grade === 3
const atLeastOrange = (grade: number) => grade >= 3

export function assessComprehensive(inputs: ComprehensiveAssessmentInputs): ComprehensiveResult {
  const monitoring = assessMonitoringComposite(inputs)
  const levels = {
    C1: staticScore(inputs.C1.grade), C3: staticScore(inputs.C3.grade),
    C4: inputs.C4.grade, C5: inputs.C5.grade, C6: staticScore(inputs.C6.grade),
  }
  const missing = [...ASSESSMENT_SCORE_IDS, 'inflow' as const].filter(id => inputs[id].grade === undefined)
    .map(id => `${inputName(id)}：${inputs[id].reason ?? '缺少有效等级'}`)
  const roofWarningGrade = levels.C3
  const distanceWarningLevel = levels.C5
  const isInflowRed = matches(inputs.inflow.grade, isRed)
  const isCompositeRed = matches(monitoring.grade, isRed)
  const isRoofRed = matches(roofWarningGrade, isRed)
  const isCompositeOrange = matches(monitoring.grade, isOrange)
  const isDistanceAtLeastOrange = matches(distanceWarningLevel, atLeastOrange)
  const isRoofAtLeastOrange = matches(roofWarningGrade, atLeastOrange)
  const isR3DistanceTriggered = all(monitoring.minimum === 3 ? true : isCompositeOrange, isDistanceAtLeastOrange)
  const isR3RoofTriggered = all(isCompositeOrange, isRoofAtLeastOrange)
  const r1Evidence = [
    isCompositeRed && '监测复合预警确定为红色',
    isRoofRed && '静态危险性换算为顶板红色',
    isInflowRed && (inputs.inflow.value === undefined ? '涌水量增幅达到 100%' :
      `涌水量增幅 ${inputs.inflow.value}%（触发阈值 100%）`),
  ].filter(Boolean).join('、')
  const checks: { rule: Rule; triggered: RuleCheck; evidence: string }[] = [
    { rule: 'R1', triggered: any(isCompositeRed, isRoofRed, isInflowRed), evidence: r1Evidence },
    { rule: 'R2', triggered: all(isCompositeOrange, matches(distanceWarningLevel, isOrange), matches(roofWarningGrade, isOrange)),
      evidence: '监测复合、积水区距离和顶板预警均为橙色' },
    { rule: 'R3', triggered: any(isR3DistanceTriggered, isR3RoofTriggered),
      evidence: [
        isR3DistanceTriggered && `监测复合预警${monitoring.minimum === 3 ? '未确定，至少橙色' : '为橙色'}，积水区距离为${distanceWarningLevel === 3 ? '橙色' : '红色'}`,
        isR3RoofTriggered && `监测复合预警为橙色，顶板预警为${roofWarningGrade === 3 ? '橙色' : '红色'}`,
      ].filter(Boolean).join('。') },
  ]
  const uncheckedRules = checks.filter(check => check.triggered === undefined).map(check => check.rule)
  const commonEvidence = { monitoring, missing, uncheckedRules }
  const emergency = checks.find(check => check.triggered === true)
  if (emergency) return { ...commonEvidence, method: 'emergency', grade: 4, rule: emergency.rule, evidence: emergency.evidence }
  const { C1, C3, C4, C5, C6 } = levels
  if (C1 === undefined || C3 === undefined || C4 === undefined || C5 === undefined || C6 === undefined) {
    return { ...commonEvidence, method: 'unavailable' }
  }
  const scoreThousandths = C1 * WATER_SOURCE_WEIGHTS_THOUSANDTHS.C1 + C3 * WATER_SOURCE_WEIGHTS_THOUSANDTHS.C3 +
    C4 * WATER_SOURCE_WEIGHTS_THOUSANDTHS.C4 + C5 * WATER_SOURCE_WEIGHTS_THOUSANDTHS.C5
  const waterSourceLevel = waterSourceLevelOf(scoreThousandths)
  const comprehensiveRiskScore = waterSourceLevel * C6
  const scores = ASSESSMENT_SCORE_IDS.map(id => ({
    id, grade: inputs[id].grade!, score: levels[id]!,
    role: id === 'C6' ? '通道档位' : 'S1 权重 ' + (WATER_SOURCE_WEIGHTS_THOUSANDTHS[id] / 1000).toFixed(3),
  }))
  return { ...commonEvidence, method: 'matrix', grade: matrixWarningGrade(comprehensiveRiskScore), scores,
    waterSourceIndex: scoreThousandths / 1000, waterSourceLevel, channelLevel: C6, risk: comprehensiveRiskScore }
}
