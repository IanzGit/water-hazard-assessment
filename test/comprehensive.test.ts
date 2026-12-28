import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assessComprehensive, distanceWarningGrade, matrixWarningGrade, waterSourceLevelOf,
} from '../src/services/roof-water-warning/comprehensive-assessment.ts'

const grade = (grade?: number) => ({ grade })
const example = {
  C1: grade(5), C2: grade(2), C3: grade(4), C4: grade(2), C5: grade(1), C6: grade(5),
  inflow: { grade: 0, value: 0 },
}

test('矩阵保留原权重，静态换算，两个橙色分段与小数临界值', () => {
  const result = assessComprehensive(example)
  assert.equal(result.method, 'matrix')
  if (result.method !== 'matrix') return
  assert.deepEqual(result.scores.map(i => i.score), [4,2,3,2,1,4])
  assert.deepEqual([result.waterSourceIndex,result.waterSourceLevel,result.channelLevel,result.risk,result.grade], [.960,2,4,8,3])
  assert.deepEqual([632,633,1054,1055,1476,1477].map(waterSourceLevelOf), [1,2,2,3,3,4])
  assert.deepEqual([1,4,5,8,9,12,13,16].map(matrixWarningGrade), [1,1,3,3,3,3,4,4])
  assert.deepEqual([0,29.999,30,59.999,60,89.999,90,119.999,120].map(distanceWarningGrade), [4,4,3,3,2,2,1,1,0])
})

test('保留 0 分，评分缺项不补零，矩阵输入齐全且紧急条件缺项仍交付', () => {
  const zero = assessComprehensive({ ...example, C2: grade(0), C4: grade(0), C5: grade(0), inflow: {} })
  assert.equal(zero.method,'matrix')
  if (zero.method === 'matrix') assert.equal(zero.waterSourceIndex,.604)
  assert.ok(zero.missing.some(m => m.includes('涌水')))
  assert.ok(zero.uncheckedRules.includes('R1'))
  const noPressure = assessComprehensive({ ...example, C2: { reason:'阈值待核实' } })
  assert.equal(noPressure.method,'unavailable')
  assert.deepEqual(noPressure.missing,['水压：阈值待核实'])
})

test('紧急规则按 R1、R2、R3 优先级，仅使用已确定的证据', () => {
  const r1 = assessComprehensive({ ...example, C2: {}, C3: grade(5), C5: {} })
  assert.equal(r1.method,'emergency')
  if (r1.method === 'emergency') assert.match(r1.evidence,/顶板红色/)
  assert.ok(!('risk' in r1))
  const r2 = assessComprehensive({ ...example, C2: grade(3), C5: grade(3) })
  assert.equal(r2.method === 'emergency' && r2.rule,'R2')
  const r3 = assessComprehensive({ ...example, C2: grade(3), C3: grade(3), C5: grade(3), inflow: {} })
  assert.equal(r3.method === 'emergency' && r3.rule,'R3')
  assert.equal(r3.monitoring.grade,undefined)
  assert.equal(r3.monitoring.minimum,3)
  if (r3.method === 'emergency') assert.match(r3.evidence,/未确定，至少橙色/)
  const roofOnly = assessComprehensive({ ...example, C2: grade(3), inflow: {} })
  assert.equal(roofOnly.method,'matrix')
  assert.ok(roofOnly.uncheckedRules.includes('R3'))
  const red = assessComprehensive({ ...example, C2: grade(4), inflow: {} })
  assert.equal(red.method === 'emergency' && red.rule,'R1')
  assert.equal(red.monitoring.grade,4)
})

test('三黄升橙，两橙判红，C5 不参加计数，涌水达到红色独立触发', () => {
  const yellow = assessComprehensive({ ...example, C3: grade(3), inflow: { grade:2, value:50 } })
  assert.equal(yellow.monitoring.grade,3)
  const twoOrange = assessComprehensive({ ...example, C2: grade(3), C4: grade(3), inflow: {} })
  assert.equal(twoOrange.monitoring.grade,4)
  const distance = assessComprehensive({ ...example, C3: grade(3), C5: grade(4) })
  assert.equal(distance.method,'matrix')
  assert.equal(distance.monitoring.grade,2)
  const acute = assessComprehensive({ ...example, C2: {}, C4: {}, inflow: { grade:4, value:100 } })
  assert.equal(acute.method === 'emergency' && acute.rule,'R1')
  if (acute.method === 'emergency') assert.match(acute.evidence,/100%/)
})
