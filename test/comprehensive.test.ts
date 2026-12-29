import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assessComprehensive, distanceWarningGrade, matrixWarningGrade, waterSourceLevelOf,
} from '../src/services/roof-water-warning/comprehensive-assessment.ts'
import { MATRIX_SCORE_IDS, WATER_SOURCE_FORMULA } from '../src/contracts.ts'

const grade = (grade?: number) => ({ grade: grade ?? null })
const example = {
  C1: grade(5), C3: grade(4), C4: grade(2), C5: grade(1), C6: grade(5),
  inflow: { grade: 0, increasePercent: 0 },
}

test('矩阵按四项水源权重计算，保留原编号、通道换算和分级边界', () => {
  const result = assessComprehensive(example)
  assert.equal(result.method, 'matrix')
  const matrix = result.matrixResult
  assert.ok(matrix)
  assert.equal(WATER_SOURCE_FORMULA,'S1 = 0.067×C1 + 0.144×C3 + 0.067×C4 + 0.144×C5')
  assert.deepEqual(MATRIX_SCORE_IDS.map(id => [id,matrix.scores[id].score,matrix.scores[id].role]), [
    ['C1',4,'S1 权重 0.067'], ['C3',3,'S1 权重 0.144'], ['C4',2,'S1 权重 0.067'],
    ['C5',1,'S1 权重 0.144'], ['C6',4,'通道档位'],
  ])
  assert.deepEqual([matrix.waterSourceIndex,matrix.waterSourceLevel,matrix.channelLevel,matrix.comprehensiveRiskScore,result.warningGrade], [.978,2,4,8,3])
  assert.deepEqual([632,633,1054,1055,1476,1477].map(waterSourceLevelOf), [1,2,2,3,3,4])
  assert.deepEqual([1,4,5,8,9,12,13,16].map(matrixWarningGrade), [1,1,3,3,3,3,4,4])
  assert.deepEqual([0,29.999,30,59.999,60,89.999,90,119.999,120].map(distanceWarningGrade), [4,4,3,3,2,2,1,1,0])
})

test('保留 0 分，评分缺项不补零，矩阵输入齐全且紧急条件缺项仍交付', () => {
  const zero = assessComprehensive({ ...example, C4: grade(0), C5: grade(0), inflow: { grade: null, increasePercent: null } })
  assert.equal(zero.method,'matrix')
  if (zero.method === 'matrix') assert.equal(zero.matrixResult?.waterSourceIndex,.700)
  assert.ok(zero.missingIndicators.some(missing => missing.id === 'inflow'))
  assert.ok(zero.uncheckedRules.includes('R1'))
  for (const id of MATRIX_SCORE_IDS) {
    const missing = assessComprehensive({ ...example, [id]:{ grade: null, unavailableReason:'分项无法评级' } })
    assert.equal(missing.method,'unavailable')
    assert.deepEqual(missing.missingIndicators,[{ id, unavailableReason: '分项无法评级' }])
    assert.equal(missing.warningGrade, null)
    assert.equal(missing.matrixResult, null)
  }
})

test('紧急规则按 R1、R2、R3 优先级，仅使用已确定的证据', () => {
  const r1 = assessComprehensive({ ...example, C4: grade(), C3: grade(5), C5: grade() })
  assert.equal(r1.method,'emergency')
  if (r1.method === 'emergency') assert.match(r1.emergencyRule?.triggeredRuleEvidence ?? '',/顶板红色/)
  assert.equal(r1.matrixResult, null)
  const r2 = assessComprehensive({ ...example, C5: grade(3), inflow: { grade:2, increasePercent:50 } })
  assert.equal(r2.emergencyRule?.id,'R2')
  const r3 = assessComprehensive({ ...example, C4: grade(3), C3: grade(3), C5: grade(3), inflow: { grade: null, increasePercent: null } })
  assert.equal(r3.emergencyRule?.id,'R3')
  assert.equal(r3.monitoringComposite.warningGrade,null)
  assert.equal(r3.monitoringComposite.minimumWarningGrade,3)
  if (r3.method === 'emergency') assert.match(r3.emergencyRule?.triggeredRuleEvidence ?? '',/未确定，至少橙色/)
  const roofOnly = assessComprehensive({ ...example, C4: grade(3), inflow: { grade: null, increasePercent: null } })
  assert.equal(roofOnly.method,'matrix')
  assert.ok(roofOnly.uncheckedRules.includes('R3'))
  const red = assessComprehensive({ ...example, C4: grade(4), inflow: { grade: null, increasePercent: null } })
  assert.equal(red.emergencyRule?.id,'R1')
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
  assert.equal(acute.emergencyRule?.id,'R1')
  if (acute.method === 'emergency') assert.match(acute.emergencyRule?.triggeredRuleEvidence ?? '',/100%/)
})
