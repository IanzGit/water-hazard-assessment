import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { assessComprehensive } from '../src/services/roof-water-warning/comprehensive-assessment.ts'
import { waterSourceFormula } from '../src/contracts.ts'
import { COMPREHENSIVE_WARNING_MATRIX, MATRIX_SCORE_IDS, RESPONSE_MEASURES_BY_GRADE,
  STATIC_HAZARD_MATRIX } from '../src/services/roof-water-warning/assessment-rules.ts'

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
    'description', 'emergencyRuleId', 'matrixResult', 'method', 'missingIndicators', 'monitoringComposite', 'responseMeasures', 'uncheckedRules', 'warningGrade',
  ])
  const matrix = result.matrixResult
  assert.equal(waterSourceFormula(),'S1 = 0.067×C1 + 0.144×C3 + 0.067×C4 + 0.144×C5')
  assert.deepEqual(matrix, {
    scores: { C1:4, C3:3, C4:2, C5:1, C6:4 }, waterSourceIndex:.978, waterSourceLevel:2, comprehensiveRiskScore:8,
  })
  assert.equal(result.warningGrade,3)
  assert.match(result.description,/S1 为 0\.978，水源危险性等级为 2 级。结合导水通道等级 4 级，得到综合风险评分 8 分，.*综合预警等级为橙色预警（II级）/)
  assert.deepEqual(result.responseMeasures, RESPONSE_MEASURES_BY_GRADE[3])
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
    assert.equal(missing.responseMeasures, null)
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
              const { description, responseMeasures, ...decision } = assessComprehensive({
                C1: grade(richness), C3: grade(roof), C4: grade(level),
                C5: grade(distance), C6: grade(channel), inflow: { grade: inflow, increasePercent: null },
              })
              outcomes.update(JSON.stringify(decision))
            }
  // 98bc475，含分项缺失、复合下限、紧急规则 ID、矩阵明细及最终等级。
  assert.equal(outcomes.digest('hex'), '48eafc05f2f13b9b13b742b76986b8e7da95808c84115c2f017859844558f312')
})

test('固定综合矩阵 16 档逐项符合原乘积判据', () => {
  for (let source = 1; source <= 4; source++) {
    for (let channel = 1; channel <= 4; channel++) {
      const product = source * channel
      assert.equal(COMPREHENSIVE_WARNING_MATRIX[source - 1][channel - 1], product <= 4 ? 1 : product <= 12 ? 3 : 4)
    }
  }
})

test('四级预案保留原文，处置参考按最终综合等级匹配', () => {
  assert.deepEqual(Object.values(RESPONSE_MEASURES_BY_GRADE).map(({ disposalMeasures, fieldActions }) => [disposalMeasures, fieldActions]), [
    ['地测部门排查原因，加强监测。', '加强涌水观测频次，核实水仓水位与长观孔，检查疏放水效果，关注降雨及构造区'],
    ['地测科排查，上报防治水副总，组织排除异常。', '主泵房工作泵全部投运，备泵待命，清挖水沟、核实水仓空仓率'],
    ['矿总工程师组织责任科室对矿井水害险情会诊，制定方案，消除险情。', '启动备用泵转热备，采区临时水仓预抽，做好限产/停产撤人准备'],
    ['停产撤人，启动应急预案。', '立即启动抗灾强排(2×1100 m³/h)，停止无关作业，停产撤人'],
  ])
  const lowInputs = { C1: grade(1), C3: grade(1), C4: grade(0), C5: grade(0), C6: grade(1), inflow: example.inflow }
  const blue = assessComprehensive(lowInputs)
  const red = assessComprehensive({ ...lowInputs, C3: grade(5) })
  assert.deepEqual([blue.warningGrade, blue.responseMeasures], [1, RESPONSE_MEASURES_BY_GRADE[1]])
  assert.deepEqual([red.warningGrade, red.responseMeasures], [4, RESPONSE_MEASURES_BY_GRADE[4]])
})

test('同一组代表等级允许 C3 的矩阵改动传递到最终预警', () => {
  const inputs = { C1: grade(4), C4: grade(0), C5: grade(0), C6: grade(4), inflow: example.inflow }
  // 原均一分区试算中，两项静态等级均为 4 时，C3 原等级为 4。
  const previous = assessComprehensive({ ...inputs, C3: grade(4) })
  const current = assessComprehensive({ ...inputs, C3: grade(STATIC_HAZARD_MATRIX[3][3]) })
  assert.deepEqual([previous.matrixResult?.waterSourceIndex, previous.matrixResult?.comprehensiveRiskScore, previous.warningGrade], [.633, 6, 3])
  assert.deepEqual([current.emergencyRuleId, current.warningGrade], ['R1', 4])
})
