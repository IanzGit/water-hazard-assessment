type AssessmentInput = { grade?: number; reason?: string }
type ScoreId = 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'C6'
type Inputs = Record<ScoreId, AssessmentInput> & { inflow: AssessmentInput & { value?: number } }
type Rule = 'R1' | 'R2' | 'R3'
type Check = boolean | undefined
type MonitoringComposite = {
  grade?: number
  minimum?: number
  missing: readonly string[]
}

export const scoreNames = {
  C1: '富水性', C2: '水压', C3: '静态危险性', C4: '长观孔水位', C5: '积水区距离', C6: '导水通道',
}
const waterSourceWeights = { C1: 58, C2: 58, C3: 124, C4: 58, C5: 124 } as const
export const waterSourceFormula = 'S1 = 0.058×C1 + 0.058×C2 + 0.124×C3 + 0.058×C4 + 0.124×C5'
const scoreIds = Object.keys(scoreNames) as ScoreId[]
const monitorInputs = ['C2', 'C4', 'inflow'] as const
const inputName = (id: keyof Inputs) => id === 'inflow' ? '涌水量增幅' : scoreNames[id]

export type ComprehensiveResult = {
  monitoring: MonitoringComposite
  missing: string[]
  uncheckedRules: Rule[]
} & (
  | { method: 'emergency'; grade: 4; rule: Rule; evidence: string }
  | { method: 'matrix'; grade: 1 | 3 | 4; scores: { id: ScoreId; grade: number; score: number; role: string }[]
      waterSourceIndex: number; waterSourceLevel: number; channelLevel: number; risk: number }
  | { method: 'unavailable' }
)

export function distanceWarningGrade(distanceM: number) {
  return [120, 90, 60, 30].filter(limit => distanceM < limit).length
}

const staticScore = (grade: number | undefined) => grade === undefined ? undefined : Math.max(1, grade - 1)
export const waterSourceLevelOf = (scoreThousandths: number) => 1 + [633, 1055, 1477].filter(q => scoreThousandths >= q).length
export const matrixWarningGrade = (risk: number) => risk <= 4 ? 1 : risk <= 12 ? 3 : 4

function monitoringComposite(inputs: Inputs): MonitoringComposite {
  const grades = monitorInputs.map(id => inputs[id].grade)
  const missing = monitorInputs.filter(id => inputs[id].grade === undefined).map(inputName)
  const orange = grades.filter(g => g === 3).length
  const yellow = grades.filter(g => g === 2).length
  if (grades.includes(4) || orange >= 2) return { grade: 4, missing }
  const minimum = orange || yellow === 3 ? 3 : yellow ? 2 : 0
  return missing.length ? { minimum: minimum || undefined, missing } : { grade: minimum, missing }
}

const matches = (grade: number | undefined, condition: (grade: number) => boolean): Check =>
  grade === undefined ? undefined : condition(grade)
const all = (...values: Check[]): Check => values.includes(false) ? false : values.includes(undefined) ? undefined : true
const any = (...values: Check[]): Check => values.includes(true) ? true : values.includes(undefined) ? undefined : false
const isRed = (grade: number) => grade === 4
const isOrange = (grade: number) => grade === 3
const atLeastOrange = (grade: number) => grade >= 3

export function assessComprehensive(inputs: Inputs): ComprehensiveResult {
  const monitoring = monitoringComposite(inputs)
  const levels = {
    C1: staticScore(inputs.C1.grade), C2: inputs.C2.grade, C3: staticScore(inputs.C3.grade),
    C4: inputs.C4.grade, C5: inputs.C5.grade, C6: staticScore(inputs.C6.grade),
  }
  const missing = [...scoreIds, 'inflow' as const].filter(id => inputs[id].grade === undefined)
    .map(id => `${inputName(id)}：${inputs[id].reason ?? '缺少有效等级'}`)
  const roof = levels.C3
  const distance = levels.C5
  const inflowRed = matches(inputs.inflow.grade, isRed)
  const monitorRed = matches(monitoring.grade, isRed)
  const roofRed = matches(roof, isRed)
  const monitorOrange = matches(monitoring.grade, isOrange)
  const distanceHigh = matches(distance, atLeastOrange)
  const roofHigh = matches(roof, atLeastOrange)
  const r3Distance = all(monitoring.minimum === 3 ? true : monitorOrange, distanceHigh)
  const r3Roof = all(monitorOrange, roofHigh)
  const r1Evidence = [
    monitorRed && '监测复合预警确定为红色',
    roofRed && '静态危险性换算为顶板红色',
    inflowRed && (inputs.inflow.value === undefined ? '涌水量增幅达到 100%' :
      `涌水量增幅 ${inputs.inflow.value}%（触发阈值 100%）`),
  ].filter(Boolean).join('、')
  const checks: { rule: Rule; triggered: Check; evidence: string }[] = [
    { rule: 'R1', triggered: any(monitorRed, roofRed, inflowRed), evidence: r1Evidence },
    { rule: 'R2', triggered: all(monitorOrange, matches(distance, isOrange), matches(roof, isOrange)),
      evidence: '监测复合、积水区距离和顶板预警均为橙色' },
    { rule: 'R3', triggered: any(r3Distance, r3Roof),
      evidence: [
        r3Distance && `监测复合预警${monitoring.minimum === 3 ? '未确定，至少橙色' : '为橙色'}，积水区距离为${distance === 3 ? '橙色' : '红色'}`,
        r3Roof && `监测复合预警为橙色，顶板预警为${roof === 3 ? '橙色' : '红色'}`,
      ].filter(Boolean).join('。') },
  ]
  const uncheckedRules = checks.filter(check => check.triggered === undefined).map(check => check.rule)
  const base = { monitoring, missing, uncheckedRules }
  const emergency = checks.find(check => check.triggered === true)
  if (emergency) return { ...base, method: 'emergency', grade: 4, rule: emergency.rule, evidence: emergency.evidence }
  const { C1, C2, C3, C4, C5, C6 } = levels
  if (C1 === undefined || C2 === undefined || C3 === undefined || C4 === undefined || C5 === undefined || C6 === undefined) {
    return { ...base, method: 'unavailable' }
  }
  const scoreThousandths = C1 * waterSourceWeights.C1 + C2 * waterSourceWeights.C2 +
    C3 * waterSourceWeights.C3 + C4 * waterSourceWeights.C4 + C5 * waterSourceWeights.C5
  const waterSourceLevel = waterSourceLevelOf(scoreThousandths)
  const risk = waterSourceLevel * C6
  const scores = scoreIds.map(id => ({
    id, grade: inputs[id].grade!, score: levels[id]!,
    role: id === 'C6' ? '通道档位' : 'S1 权重 ' + (waterSourceWeights[id] / 1000).toFixed(3),
  }))
  return { ...base, method: 'matrix', grade: matrixWarningGrade(risk), scores,
    waterSourceIndex: scoreThousandths / 1000, waterSourceLevel, channelLevel: C6, risk }
}
