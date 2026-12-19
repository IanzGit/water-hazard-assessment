import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fitVariogram } from '../src/services/roof-water-warning/static-assessment.ts'
import { calculateRainfallWarning, calculateInflowWarning, calculateDrainageWarning, calculateBoreholeWaterLevelWarning,
  selectHighestSeverityAssessment, scoreDrainage, scoreInflow, scoreWaterLevel } from '../src/services/roof-water-warning/dynamic-assessment.ts'

import { DAY, HOUR, clock, dateValue, resolveRoofPeriod, type Sample, type RealReading } from '../src/services/roof-water-warning/dynamic-assessment.ts'
import { dynamicConfig, staticConfig } from './fixtures/mine-catalog.ts'
import type { DynamicRules } from '../src/services/roof-water-warning/mine-catalog.ts'

const reference = JSON.parse(readFileSync(new URL('./fixtures/reference.json', import.meta.url), 'utf8'))
const { inflow, drainage, borehole, rainfall } = dynamicConfig.rules as DynamicRules

test('按新方案检查涌水、排水和长观孔的各档边界', () => {
  for (const [index, threshold] of [30, 50, 80, 100].entries()) {
    assert.equal(scoreInflow(100 + threshold - 0.001, 100, inflow.thresholds), index)
    assert.equal(scoreInflow(100 + threshold, 100, inflow.thresholds), index + 1)
  }
  for (const [index, threshold] of [22584, 47186, 71788, 96390].entries()) {
    assert.equal(scoreDrainage(threshold, drainage), index)
    assert.equal(scoreDrainage(threshold + 0.001, drainage), index + 1)
  }
  for (const [index, drop] of [0.1, 0.2, 0.3, 0.5].entries()) {
    assert.equal(scoreWaterLevel(drop - 0.001, 0.1, borehole.thresholds), index)
    assert.equal(scoreWaterLevel(drop, 0.1, borehole.thresholds), index + 1)
  }
  assert.equal(scoreWaterLevel(0.7, 1, borehole.thresholds), 1)
  assert.equal(scoreWaterLevel(0.699, 1, borehole.thresholds), 0)
  assert.equal(scoreWaterLevel(-0.5, 0.1, borehole.thresholds), 0)
})

test('保留原球状变异模型的 Python 参照参数', () => {
  const fitted = fitVariogram(reference.richness.points, staticConfig.interpolation.variogramBins)
  fitted.forEach((value, index) => {
    const expected = reference.richness.parameters[index]
    assert.ok(Math.abs(value - expected) <= 1e-6 * Math.max(1, Math.abs(expected)), `${value} != ${expected}`)
  })
})

const date = '2026-08-08'
const day = dateValue(date)
const historical = resolveRoofPeriod(date, date, Date.parse('2026-08-09T01:00:00+08:00'))
const noRealtime: RealReading = { value: null, time: null, millis: null, note: '' }
const hours = (values: number[]): Sample[] => values.map((value, hour) => {
  const millis = day + hour * HOUR
  return { millis, time: clock(millis), key: `${clock(millis)}.0000000`, value }
})

test('纯业务雨量：完整窗口也只给候选，缺测的正常窗口不可确定等级', () => {
  const slots = new Map<number, number>()
  for (let at = day - 12 * HOUR; at < day + DAY; at += HOUR) slots.set(at, at >= day + 21 * HOUR ? 40 : 0)
  const candidate = calculateRainfallWarning(day, historical, HOUR, slots, new Map(), rainfall)
  assert.equal(candidate.status, 'candidate')
  assert.equal(candidate.level, 4)
  assert.equal(candidate.coverageComplete, true)
  assert.equal(candidate.value, 120)
  slots.delete(day + 22 * HOUR)
  const incomplete = calculateRainfallWarning(day, historical, HOUR, slots, new Map(), rainfall)
  assert.equal(incomplete.status, 'unavailable')
  assert.equal(incomplete.coverageComplete, false)
  assert.match(incomplete.note, /22\/24/)
})

test('纯业务涌水：连续窗口比较、零基线与缺小时各自保留覆盖语义', () => {
  const volumes = new Map<number, number>()
  for (let at = day - 8 * DAY; at < day + DAY; at += HOUR) volumes.set(at, at >= day ? 120 : 60)
  const result = calculateInflowWarning(day, 24, volumes, new Map(), inflow)
  assert.equal(result.status, 'rated')
  assert.equal(result.level, 4)
  assert.equal(result.value, 2880)
  assert.equal(result.baseline, 1440)
  assert.equal(result.coverageComplete, true)
  for (let at = day - 8 * DAY; at < day; at += HOUR) volumes.set(at, 0)
  const zero = calculateInflowWarning(day, 24, volumes, new Map(), inflow)
  assert.equal(zero.status, 'unavailable')
  assert.equal(zero.value, 2880)
  assert.equal(zero.baseline, 0)
  assert.equal(zero.coverageComplete, true)
  volumes.delete(day + 23 * HOUR)
  assert.equal(calculateInflowWarning(day, 24, volumes, new Map(), inflow).coverageComplete, false)
})

test('纯业务排水：刚好阈值、当前日最低等级、累计回落及缺测', () => {
  const values = Array.from({ length: 24 }, (_, hour) => (hour + 1) * 47186 / 24)
  const full = calculateDrainageWarning(day, hours(values), undefined, historical, noRealtime, drainage)
  assert.equal(full.status, 'rated')
  assert.equal(full.level, 1)
  const ongoing = resolveRoofPeriod(date, date, Date.parse('2026-08-08T12:15:00+08:00'))
  const latestTime = day + 12 * HOUR
  const minimum = calculateDrainageWarning(day, hours(values), undefined, ongoing,
    { value: 30000, millis: latestTime, time: clock(latestTime), note: '' }, drainage)
  assert.equal(minimum.status, 'minimum')
  assert.equal(minimum.level, 1)
  assert.equal(minimum.coverageComplete, false)
  const backtrack = calculateDrainageWarning(day, hours([...values.slice(0, 23), 0]), undefined, historical, noRealtime, drainage)
  assert.equal(backtrack.status, 'unavailable')
  assert.equal(backtrack.coverageComplete, true)
  assert.match(backtrack.note, /回落/)
  assert.equal(calculateDrainageWarning(day, hours(values.slice(0, 8)), undefined, historical, noRealtime, drainage).status, 'unavailable')
})

test('纯业务长观孔：末值降幅与30日最大变幅，缺一日无法评级', () => {
  const history = new Map<number, { min: number; max: number; last: number; time: string }>()
  for (let at = day - 30 * DAY; at < day; at += DAY) history.set(at, { min: 99.9, max: 100.1, last: 100.1, time: clock(at) })
  history.set(day, { min: 99.6, max: 99.8, last: 99.6, time: clock(day) })
  const result = calculateBoreholeWaterLevelWarning(day, history, new Map(), borehole)
  assert.equal(result.status, 'rated')
  assert.equal(result.level, 4)
  assert.equal(result.baseline, 0.2)
  assert.equal(result.change, 0.5)
  history.delete(day - 20 * DAY)
  const missing = calculateBoreholeWaterLevelWarning(day, history, new Map(), borehole)
  assert.equal(missing.status, 'unavailable')
  assert.equal(missing.value, 99.6)
  assert.equal(missing.coverageComplete, false)
})

test('同级选择保留后一个有计算值的判定性质', () => {
  const rated = { day, value: 50, status: 'rated', level: 2, allWindowsRated: true, coverageComplete: true, note: '' } as const
  const candidate = { day, value: 55, status: 'candidate', level: 2, coverageComplete: true, note: '' } as const
  const minimum = { day, value: 60, status: 'minimum', level: 2, coverageComplete: false, note: '' } as const
  assert.equal(selectHighestSeverityAssessment([rated, candidate]), candidate)
  assert.equal(selectHighestSeverityAssessment([rated, candidate, minimum]), minimum)
  assert.equal(selectHighestSeverityAssessment([rated, { ...candidate, value: undefined }]), rated)
})
