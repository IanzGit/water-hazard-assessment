import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { assessComprehensive } from '../src/services/roof-water-warning/comprehensive-assessment.ts'
import {
  MATRIX_SCORE_IDS, distanceWarningGrade, matrixWarningGrade, waterSourceFormula, waterSourceLevelOf,
} from '../src/services/roof-water-warning/assessment-rules.ts'

const grade = (grade?: number | null) => ({ grade: grade ?? null })
const example = {
  C1: grade(5), C3: grade(4), C4: grade(2), C5: grade(1), C6: grade(5),
  inflow: { grade: 0, increasePercent: 0 },
}

test('矩阵按四项水源权重计算，保留原编号、通道换算和分级边界', () => {
  const result = assessComprehensive(example)
  assert.equal(result.method, 'matrix')
  assert.equal(result.emergencyRuleId, null)
  assert.deepEqual(Object.keys(result).sort(), [
    'description', 'emergencyRuleId', 'matrixResult', 'method', 'missingIndicators', 'monitoringComposite', 'uncheckedRules', 'warningGrade',
  ])
  const matrix = result.matrixResult
  assert.equal(waterSourceFormula(),'S1 = 0.067×C1 + 0.144×C3 + 0.067×C4 + 0.144×C5')
  assert.deepEqual(matrix, {
    scores: { C1:4, C3:3, C4:2, C5:1, C6:4 }, waterSourceIndex:.978, waterSourceLevel:2, comprehensiveRiskScore:8,
  })
  assert.equal(result.warningGrade,3)
  assert.match(result.description,/S1 为 0\.978，水源危险性等级为 2 级。结合导水通道等级 4 级，得到综合风险评分 8 分，.*综合预警等级为橙色预警（II级）/)
  assert.deepEqual([632,633,634,1054,1055,1056,1476,1477,1478].map(waterSourceLevelOf), [1,2,2,2,3,3,3,4,4])
  assert.deepEqual([1,4,5,8,9,12,13,16].map(matrixWarningGrade), [1,1,3,3,3,3,4,4])
  assert.deepEqual([0,29.999,30,30.001,59.999,60,60.001,89.999,90,90.001,119.999,120,120.001].map(distanceWarningGrade),
    [4,4,3,3,3,2,2,2,1,1,1,0,0])
})

test('保留 0 分，评分缺项不补零，矩阵输入齐全且紧急条件缺项仍交付', () => {
  const zero = assessComprehensive({ ...example, C4: grade(0), C5: grade(0), inflow: { grade: null, increasePercent: null } })
  assert.equal(zero.method,'matrix')
  assert.equal(zero.matrixResult?.waterSourceIndex,.700)
  assert.equal(zero.matrixResult?.scores.C4,0)
  assert.equal(zero.matrixResult?.scores.C5,0)
  assert.deepEqual(zero.monitoringComposite,{ warningGrade: null, minimumWarningGrade: null })
  assert.ok(zero.missingIndicators.some(missing => missing.id === 'inflow'))
  assert.ok(zero.uncheckedRules.includes('R1'))
  for (const id of MATRIX_SCORE_IDS) {
    const missing = assessComprehensive({ ...example, [id]:{ grade: null, unavailableReason:'分项无法评级' } })
    assert.equal(missing.method,'unavailable')
    assert.deepEqual(missing.missingIndicators,[{ id, unavailableReason: '分项无法评级' }])
    assert.equal(missing.warningGrade, null)
    assert.equal(missing.emergencyRuleId, null)
    assert.equal(missing.matrixResult, null)
    assert.match(missing.description,/尚无充分依据确认紧急红色预警（I级）.*部分综合评分指标缺失.*综合预警等级无法确定/)
    assert.doesNotMatch(missing.description,/无预警|无风险|蓝色|S1 为/)
  }
})

test('紧急规则按 R1、R2、R3 优先级，仅使用已确定的证据', () => {
  const r1 = assessComprehensive({ ...example, C4: grade(), C3: grade(5), C5: grade() })
  assert.match(r1.description,/静态危险性 5 级换算后的顶板预警达到红色/)
  assert.doesNotMatch(r1.description,/监测复合预警达到红色|涌水量增幅为/)
  const r2 = assessComprehensive({ ...example, C5: grade(3), inflow: { grade:2, increasePercent:50 } })
  assert.match(r2.description,/监测复合预警、积水区距离预警及顶板预警均达到橙色/)
  const r3 = assessComprehensive({ ...example, C4: grade(3), C3: grade(3), C5: grade(3), inflow: { grade: null, increasePercent: null } })
  assert.equal(r3.monitoringComposite.warningGrade,null)
  assert.equal(r3.monitoringComposite.minimumWarningGrade,3)
  assert.match(r3.description,/监测复合等级未确定，至少为橙色预警（II级），积水区距离预警达到橙色预警（II级）/)
  assert.doesNotMatch(r3.description,/监测复合预警达到橙色|顶板预警达到橙色/)
  for (const [id, result] of [['R1', r1], ['R2', r2], ['R3', r3]] as const) {
    assert.deepEqual([result.method, result.emergencyRuleId, result.warningGrade, result.matrixResult], ['emergency', id, 4, null])
    assert.match(result.description, new RegExp(`满足紧急预警规则 ${id}，.*综合预警等级为红色预警（I级）。.*不再执行乘积矩阵计算`))
    assert.equal('emergencyRule' in result, false)
  }
  const roofOnly = assessComprehensive({ ...example, C4: grade(3), inflow: { grade: null, increasePercent: null } })
  assert.equal(roofOnly.method,'matrix')
  assert.ok(roofOnly.uncheckedRules.includes('R3'))
  const confirmedRoof = assessComprehensive({ ...example, C4: grade(3) })
  assert.equal(confirmedRoof.emergencyRuleId,'R3')
  assert.match(confirmedRoof.description,/监测复合预警达到橙色预警（II级），顶板预警达到橙色预警（II级）/)
  assert.doesNotMatch(confirmedRoof.description,/积水区距离预警达到/)
  const bothBranches = assessComprehensive({ ...example, C4: grade(3), C5: grade(4) })
  assert.equal(bothBranches.emergencyRuleId,'R3')
  assert.match(bothBranches.description,/积水区距离预警达到红色预警（I级），顶板预警达到橙色预警（II级）/)
  const red = assessComprehensive({ ...example, C4: grade(4), inflow: { grade: null, increasePercent: null } })
  assert.equal(red.emergencyRuleId,'R1')
  assert.equal(red.monitoringComposite.warningGrade,4)
})

test('两黄升橙、两橙判红，缺一项保留复合下限，涌水红色触发 R1', () => {
  const yellow = assessComprehensive({ ...example, C3: grade(3), inflow: { grade:2, increasePercent:50 } })
  assert.equal(yellow.monitoringComposite.warningGrade,3)
  const twoOrange = assessComprehensive({ ...example, C4: grade(3), inflow: { grade:3,increasePercent:80 } })
  assert.equal(twoOrange.monitoringComposite.warningGrade,4)
  const oneOrange = assessComprehensive({ ...example, C4: grade(3) })
  assert.equal(oneOrange.monitoringComposite.warningGrade,3)
  const distance = assessComprehensive({ ...example, C3: grade(3), C5: grade(4) })
  assert.equal(distance.method,'matrix')
  assert.equal(distance.monitoringComposite.warningGrade,2)
  assert.deepEqual(assessComprehensive({ ...example,inflow: { grade: null, increasePercent: null } }).monitoringComposite,
    { warningGrade:null, minimumWarningGrade:2 })
  assert.equal(assessComprehensive({ ...example,C4:grade(1) }).monitoringComposite.warningGrade,0)
  const acute = assessComprehensive({ ...example, C4: grade(), inflow: { grade:4, increasePercent:100 } })
  assert.equal(acute.emergencyRuleId,'R1')
  assert.match(acute.description,/监测复合预警达到红色预警（I级）、涌水量增幅为 100%，达到红色预警（I级）条件/)
})

test('穷举综合输入等级及缺项，核对重构前的判定和评分', () => {
  const staticGrades = [null, 1, 2, 3, 4, 5]
  const warningGrades = [null, 0, 1, 2, 3, 4]
  const outcomes = createHash('sha256')
  for (const richness of staticGrades)
    for (const roof of staticGrades)
      for (const level of warningGrades)
        for (const distance of warningGrades)
          for (const channel of staticGrades)
            for (const inflow of warningGrades) {
              const { description, ...decision } = assessComprehensive({
                C1: grade(richness), C3: grade(roof), C4: grade(level),
                C5: grade(distance), C6: grade(channel), inflow: { grade: inflow, increasePercent: null },
              })
              outcomes.update(JSON.stringify(decision))
            }
  // 98bc475，含分项缺失、复合下限、紧急规则 ID、矩阵明细及最终等级。
  assert.equal(outcomes.digest('hex'), '48eafc05f2f13b9b13b742b76986b8e7da95808c84115c2f017859844558f312')
})
