import React, { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  formatAssessmentValue, formatWarningGrade, matrixScoreRows, waterSourceFormula,
  type AssessmentPageSnapshot, type StaticMapKind, type WorkspaceTaskReceipt,
} from '../contracts.ts'
import {
  ASSESSMENT_SCORE_NAMES, BOREHOLE_WATER_LEVEL_RULE, COMPREHENSIVE_WARNING_MATRIX,
  DRAINAGE_WARNING_RULE, EMERGENCY_RULES, FRACTURE_HEIGHT_RULE, INFLOW_WARNING_RULE, MONITORING_COMPOSITE_MATRIX,
  RAINFALL_RULE, RESPONSE_MEASURES_BASIS, STATIC_HAZARD_MATRIX, STATIC_PARTITION_RULES,
  STATIC_SCORE_CONVERSION, WARNING_LEVELS, WATER_SOURCE_RULE, WATERLOGGED_DISTANCE_RULE,
} from '../services/roof-water-warning/assessment-rules.ts'
import { RoofMapCanvas, renderStaticAssessmentMap } from './visuals.tsx'
import { readSnapshot } from './workspace-api.ts'
import { styles, REPORT_PRINT_STYLES } from './styles.ts'

const STATIC_KEYS = ['richness', 'channel', 'hazard'] as const
const DYNAMIC_KEYS = ['rainfall', 'borehole', 'inflow', 'drainage'] as const
const RULE_TITLES = {
  richness: STATIC_PARTITION_RULES.richness.ruleTitle, channel: STATIC_PARTITION_RULES.channel.ruleTitle, hazard: STATIC_PARTITION_RULES.hazard.ruleTitle,
  rainfall: RAINFALL_RULE.name, borehole: BOREHOLE_WATER_LEVEL_RULE.name, inflow: INFLOW_WARNING_RULE.name, drainage: DRAINAGE_WARNING_RULE.name,
  composite: '监测复合预警', distance: WATERLOGGED_DISTANCE_RULE.name, overall: '综合预警',
}
const MAP_TITLES = { richness: '富水性分区图', channel: '导水通道分区图', hazard: '危险性分区图' }
const STATIC_TRIAL_NOTE = '静态试算及危险性矩阵需经专业核定。试算等级不能证明现场实际导通。'
type RuleKey = keyof typeof RULE_TITLES
type Assessment = AssessmentPageSnapshot['assessment']
type Indicator = { grade: number | null; text: string; description?: string | null; reason?: string | null; partial?: boolean }
type Indicators = Record<RuleKey, Indicator>

function warningLabel(grade: number | null) {
  return grade === null ? '未判定' : formatWarningGrade(grade)
}

function rainWindows(assessment: Assessment) {
  const { windows } = RAINFALL_RULE
  return (Object.keys(windows) as (keyof typeof windows)[]).map(field => ({
    window: windows[field],
    label: windows[field].hours + ' h',
    reading: assessment.dynamicAssessment?.[field],
  }))
}

function assessmentIndicators(assessment: Assessment): Indicators {
  const { staticAssessment, dynamicAssessment, comprehensiveAssessment, waterloggedAreaAssessment } = assessment
  const partitions = staticAssessment?.partitionResults
  const staticIndicator = (kind: StaticMapKind, grade: number | null | undefined, reason?: string | null, description?: string | null): Indicator => ({
    grade: grade ?? null,
    text: grade == null ? '未判定' : STATIC_PARTITION_RULES[kind].levels[grade - 1]?.name ?? `${grade} 级`,
    reason,
    description,
  })
  const warningIndicator = (entry?: { warningGrade: number | null; description?: string | null; unavailableReason?: string | null } | null): Indicator =>
    ({ grade: entry?.warningGrade ?? null, text: warningLabel(entry?.warningGrade ?? null), description: entry?.description, reason: entry?.unavailableReason })
  const windows = rainWindows(assessment)
  const grades = windows.flatMap(({ reading }) => reading?.rainfallCondition == null ? [] : [reading.rainfallCondition])
  const rainfallGrade = grades.length ? Math.max(...grades) : null
  const minimum = comprehensiveAssessment?.monitoringComposite.minimumWarningGrade
  const composite = warningIndicator(comprehensiveAssessment?.monitoringComposite)
  if (composite.grade === null && minimum != null) {
    composite.text = '未定 · 至少' + warningLabel(minimum)
    composite.partial = true
  }
  return {
    richness: staticIndicator('richness', partitions?.waterRichness.grade, partitions?.waterRichness.unavailableReason, staticAssessment?.descriptions.waterRichness),
    channel: staticIndicator('channel', partitions?.waterConductingChannel.grade, partitions?.waterConductingChannel.unavailableReason, staticAssessment?.descriptions.waterConductingChannel),
    hazard: staticIndicator('hazard', partitions?.staticHazard.grade, partitions?.staticHazard.unavailableReason, staticAssessment?.descriptions.staticHazard),
    rainfall: {
      grade: rainfallGrade,
      text: warningLabel(rainfallGrade),
      partial: grades.length > 0 && grades.length < windows.length,
      reason: windows.filter(({ reading }) => reading?.rainfallCondition == null)
        .map(({ label, reading }) => label + ' ' + (reading?.unavailableReason || '缺少有效结果')).join('；'),
    },
    borehole: warningIndicator(dynamicAssessment?.boreholeWaterLevel),
    inflow: warningIndicator(dynamicAssessment?.inflow),
    drainage: warningIndicator(dynamicAssessment?.drainage),
    composite,
    distance: warningIndicator(waterloggedAreaAssessment),
    overall: warningIndicator(comprehensiveAssessment),
  }
}

function gradeClass(key: RuleKey, grade: number | null) {
  return grade == null ? 'muted' : STATIC_KEYS.some(kind => kind === key) ? 'zone' + grade : 'risk' + grade
}

type OpenRule = (key: RuleKey) => void
function GradeTable({ keys, rows, open, title }: { keys: readonly RuleKey[]; rows: Indicators; open: OpenRule; title: string }) {
  return <table className="gradeTable">
    <thead><tr><th>{title}</th><th>判定等级</th></tr></thead>
    <tbody>{keys.map(key => {
      const { text, grade, reason, partial } = rows[key]
      return <tr key={key} data-rule={key} onClick={() => open(key)}>
        <td><button className="link" data-rule={key} title={reason || undefined}>{RULE_TITLES[key]}</button></td>
        <td><span className={gradeClass(key, grade)}>{text}</span>
          {partial && key === 'rainfall' && <small title={reason || undefined}> · 部分已判定</small>}
          {reason && grade === null && key !== 'rainfall' && <small className="gradeReason" title={reason}>{reason}</small>}
          <span className="chevron" aria-hidden="true">›</span>
        </td>
      </tr>
    })}</tbody>
  </table>
}

function Summary({ rows, assessment, open }: { rows: Indicators; assessment: Assessment; open: OpenRule }) {
  const comprehensive = assessment.comprehensiveAssessment
  const method = comprehensive?.method === 'emergency' ? '紧急规则 ' + comprehensive.emergencyRuleId
    : comprehensive?.method === 'matrix' ? '乘积矩阵' : '无法判定'
  return <div className="summary">
    <div><small>综合预警 <span className="trial">试算</span></small>
      <strong className={gradeClass('overall', rows.overall.grade)}>{rows.overall.text}</strong></div>
    <button data-rule="overall" onClick={() => open('overall')}><small>判定方式</small><b>{method}</b><span className="chevron">›</span></button>
    {(['composite', 'distance'] as const).map(key => <button key={key} data-rule={key} onClick={() => open(key)}>
      <small>{RULE_TITLES[key]}</small><b className={gradeClass(key, rows[key].grade)}>{rows[key].text}</b><span className="chevron">›</span>
    </button>)}
  </div>
}

function ResponseMeasures({ assessment, rows }: { assessment: Assessment; rows: Indicators }) {
  const overall = assessment.comprehensiveAssessment
  const measures = overall?.responseMeasures
  const warningGrade = overall?.warningGrade
  const higherWarnings = (['borehole', 'inflow', 'drainage'] as const).filter(key => {
    const { grade } = rows[key]
    return warningGrade != null && grade !== null && grade > warningGrade
  })
  return <section className="responseMeasures" aria-label="处置措施">
    {!!higherWarnings.length && <p className="responseAlert">
      <strong>动态分项预警高于综合预警　</strong>
      {higherWarnings.map(key => <span key={key} className={gradeClass(key, rows[key].grade)}>
        {RULE_TITLES[key]}：{rows[key].text}
      </span>)}
    </p>}
    {warningGrade == null ? <p>综合预警等级未确定，本次未形成对应的项目预案参考。</p>
      : !measures ? <p>本次快照未保存处置措施。</p>
      : <>
        <p>项目预案参考 · {rows.overall.text}。现场处置以确认的预案和指令为准。</p>
        <dl className="responseColumns">
          <div><dt>处置措施</dt><dd>{measures.disposalMeasures}</dd></div>
          <div><dt>排水/现场动作</dt><dd>{measures.fieldActions}</dd></div>
        </dl>
        <p className="muted">{RESPONSE_MEASURES_BASIS}</p>
      </>}
  </section>
}

function RuleTable({ headers, rows, selected }: { headers: string[]; rows: ReactNode[][]; selected?: number | null }) {
  return <div className="ruleTableScroll"><table className="ruleTable">
    <thead><tr>{headers.map(header => <th key={header}>{header}</th>)}</tr></thead>
    <tbody>{rows.map((row, i) => <tr key={i} className={selected === i ? 'matchedRow' : undefined}>
      {row.map((value, j) => <td key={j}>{value}</td>)}
    </tr>)}</tbody>
  </table></div>
}

function RuleMatrix({ title, rowNames, columnNames, matrix, cell, active }: {
  title: string; rowNames: readonly string[]; columnNames: readonly string[];
  matrix: readonly (readonly number[])[];
  cell: (grade: number, i: number, j: number) => { label: ReactNode; color: string }; active?: [number, number];
}) {
  return <div className="ruleTableScroll"><table className="ruleMatrix">
    <thead><tr><th>{title}</th>{columnNames.map((name, j) => <th key={name} className={active?.[1] === j ? 'matchedAxis' : undefined}>{name}</th>)}</tr></thead>
    <tbody>{rowNames.map((name, i) => <tr key={name}>
      <th className={active?.[0] === i ? 'matchedAxis' : undefined}>{name}</th>
      {columnNames.map((column, j) => {
        const { label, color } = cell(matrix[i][j], i, j)
        return <td key={column} className={color + (active?.[0] === i && active[1] === j ? ' matchedCell' : '')}>{label}</td>
      })}
    </tr>)}</tbody>
  </table></div>
}

type GradeBoundary = { grade: number; minInclusive?: number; maxExclusive?: number }

function thresholdRange(levels: readonly GradeBoundary[], index: number) {
  const { minInclusive, maxExclusive } = levels[index]
  const lower = minInclusive ?? levels[index + 1]?.maxExclusive
  const upper = maxExclusive ?? levels[index + 1]?.minInclusive
  if (lower === undefined) return '< ' + upper
  if (upper === undefined) return '≥ ' + lower
  return `[${lower}, ${upper})`
}

function StaticValue({ assessment, kind }: { assessment: Assessment; kind: StaticMapKind }) {
  if (kind === 'hazard') return null
  const partitions = assessment.staticAssessment?.partitionResults
  const values = {
    richness: [partitions?.waterRichness.specificCapacity, '代表单位涌水量', 6],
    channel: [partitions?.waterConductingChannel.protectionMarginM, '代表保护层余量', 3],
  } as const
  const [value, label, decimals] = values[kind]
  return value == null ? null : <p>{label} {formatAssessmentValue(value, STATIC_PARTITION_RULES[kind].unit, decimals)}。</p>
}

function CompositeEvidence({ assessment, rows }: { assessment: Assessment; rows: Indicators }) {
  const reasons = [rows.borehole.reason, rows.inflow.reason].filter(Boolean).join('；')
  const minimumOnly = assessment.comprehensiveAssessment?.monitoringComposite.minimumWarningGrade != null
  return <p>长观孔水位标高为{rows.borehole.text}，矿井涌水量为{rows.inflow.text}。
    监测复合预警{rows.composite.grade == null ? rows.composite.text : '判定为' + rows.composite.text}。
    {reasons && reasons + '。'}{minimumOnly && '待补齐观测后确认最终等级。'}</p>
}

function RuleContent({ rule, assessment, rows }: { rule: RuleKey; assessment: Assessment; rows: Indicators }) {
  const indicator = rows[rule]
  const { staticAssessment, dynamicAssessment, comprehensiveAssessment: overall, waterloggedAreaAssessment } = assessment
  const parameters = staticAssessment?.ruleParameters
  const dynamicEvidence = indicator.description || indicator.reason
    ? <p>{[indicator.description, indicator.reason].filter(Boolean).join(' ')}</p> : <p>本次缺少有效判定依据。</p>
  if (rule === 'hazard') {
    const { richness, channel, hazard } = STATIC_PARTITION_RULES
    const richnessGrade = rows.richness.grade
    const channelGrade = rows.channel.grade
    return <>
      <p>基于顶板“三图”法，同一网格位置的富水性等级与导水通道等级查矩阵，得到局部分区。工作面整体等级用两个分项代表等级查表。缺少任一有效等级的网格留空。</p>
      <RuleMatrix title="富水性 / 导水通道" matrix={STATIC_HAZARD_MATRIX}
        rowNames={richness.levels.map(level => level.name)} columnNames={channel.levels.map(level => level.name)}
        active={indicator.grade !== null && richnessGrade !== null && channelGrade !== null ? [richnessGrade - 1, channelGrade - 1] : undefined}
        cell={grade => ({ label: <>{grade} 级<br />{hazard.levels[grade - 1].name}</>, color: 'zone' + grade })} />
      {dynamicEvidence}
    </>
  }
  if (rule === 'richness' || rule === 'channel') {
    const { levels, unit } = STATIC_PARTITION_RULES[rule]
    const { minMiningHeightMInclusive, maxMiningHeightMInclusive, linearFromHeightM, empiricalMultiplier, empiricalOffsetM } = FRACTURE_HEIGHT_RULE
    return <>
      {rule === 'richness' ? <p>采用疏放水前全部有效钻孔单位涌水量进行普通克里金插值。钻孔控制范围外的预测属于空间外推。</p> : <>
        <p>保护层余量 = 层间距 − 导水裂隙带高度 − 保护层系数 × 采高。局部煤厚作为采高，公式适用于 {minMiningHeightMInclusive}～{maxMiningHeightMInclusive} m 采高。</p>
        <p>导水裂隙带高度取裂采比 × 采高与经验高度的较大值。采高 H &lt; {linearFromHeightM} m 时，经验高度为 {empiricalMultiplier}√H + {empiricalOffsetM} m，其余适用采高为 {empiricalMultiplier}H + {empiricalOffsetM} m。</p>
        <p>本次配置　裂采比 {parameters?.fractureMiningRatio ?? '—'}，保护层系数 {parameters?.protectionFactor ?? '—'}，层间距 {parameters?.spacingM == null ? '—' : parameters.spacingM + ' m'}。</p>
      </>}
      <p>在工作面边界内按本项网格的有效相交面积加权原始指标值，再用下表判定代表等级。</p>
      <StaticValue assessment={assessment} kind={rule} />
      {indicator.reason && <p>{indicator.reason}</p>}
      <RuleTable headers={[`判定区间（${unit}）`, '对应分区']}
        rows={levels.map(({ grade, name }, index) => [thresholdRange(levels, index), <b className={'zone' + grade}>{name}</b>])}
        selected={levels.findIndex(level => level.grade === indicator.grade)} />
    </>
  }
  if (rule === 'rainfall') return <>
    <p>当前程序执行口径：各窗口以研判时刻为截止，沿用每分钟起点最近的有效雨强积分。当前研判在无有效历史且起点无冲突时，可用 {RAINFALL_RULE.realtimeZeroMaxAgeMinutes} 分钟内的有效实时零值推定零雨量。根据累计雨量达到的阈值显示预警等级。</p>
    <p>专业文档所列依据：{RAINFALL_RULE.basis}</p>
    {rainWindows(assessment).map(({ window: { levels }, label, reading }) => <section key={label}>
      <h4>{label} · {RAINFALL_RULE.metric} {formatAssessmentValue(reading?.cumulativeRainfallMm ?? null, RAINFALL_RULE.unit, 3)}</h4>
      {reading?.unavailableReason && <p>{reading.unavailableReason}</p>}
      <RuleTable headers={[`当前程序执行口径（${RAINFALL_RULE.unit}）`, '专业文档判据', '预警等级']}
        rows={levels.map((level, index) => [
          thresholdRange(levels, index), 'thresholdDescription' in level ? level.thresholdDescription : '—',
          <b className={'risk' + level.grade}>{formatWarningGrade(level.grade)}</b>,
        ])}
        selected={levels.findIndex(level => level.grade === reading?.rainfallCondition)} />
    </section>)}
  </>
  if (rule === 'borehole') {
    const { levels, observationHours, baselineDays, minimumBaselineReadings, minimumBaselineSpanDays, unit, basis } = BOREHOLE_WATER_LEVEL_RULE
    const noWarning = WARNING_LEVELS.none.grade
    const matchedLevel = levels.findIndex(level => level.grade === indicator.grade)
    return <>
      <p>当前程序执行口径：从有效候选中选择距工作面最近的长观孔。{observationHours} h 降幅为两个截止时刻各自最近有效标高之差（参考减最新），命中同一记录时无法计算。此前 {baselineDays} 天基线含起点，排除参考截止时刻，至少需要 {minimumBaselineReadings} 条有效观测，首末跨度至少 {minimumBaselineSpanDays} 天。基线不足时保留可用降幅，等级留空。</p>
      <p>历史最大变幅 = 最高标高 − 最低标高。当前绝对偏差 = |最新标高 − 历史有效观测算术均值|。文档未完整明示倍数项的比较对象及比较符，程序按下表同时核对两项条件，取最高档。</p>
      <p>专业文档所列依据：{basis}</p>
      {dynamicEvidence}
      <RuleTable headers={['当前程序执行口径', '专业文档判据', '预警等级']}
        selected={indicator.grade === noWarning ? 0 : matchedLevel < 0 ? null : matchedLevel + 1}
        rows={[
          ['联合判据均未触发', '—', warningLabel(noWarning)],
          ...levels.map(({ grade, deviationMustExceedRangeMultiple, minDropMInclusive, thresholdDescription }) => [
            `当前绝对偏差 > ${deviationMustExceedRangeMultiple} × 历史最大变幅，且 ${observationHours} h 降幅 ≥ ${minDropMInclusive} ${unit}`,
            thresholdDescription, <b className={'risk' + grade}>{warningLabel(grade)}</b>,
          ]),
        ]} />
    </>
  }
  if (rule === 'inflow' || rule === 'drainage' || rule === 'distance') {
    const definition = rule === 'inflow' ? INFLOW_WARNING_RULE : rule === 'drainage' ? DRAINAGE_WARNING_RULE : WATERLOGGED_DISTANCE_RULE
    const { metric, unit, levels } = definition
    const basis = 'basis' in definition ? definition.basis : null
    const { observationHours, baselineDays, flowRateUnit, minimumBaselineExclusiveM3, volumeUnit } = INFLOW_WARNING_RULE
    const execution = rule === 'inflow'
      ? `以不晚于研判时刻的最近整点为截止。最近完整 ${observationHours} 小时与此前连续 ${baselineDays} 天均须具备完整有效的整点小时数据。小时平均流量（${flowRateUnit}）换算为小时水量后求和。基线日均量 = 基线累计量 ÷ ${baselineDays}，且须大于 ${minimumBaselineExclusiveM3} ${volumeUnit}。增幅 =（观测期累计量 − 基线日均量）÷ 基线日均量 × 100%。任一期缺测时，增幅和等级留空。`
      : rule === 'drainage'
        ? '取北京时间当日零时至研判时刻的最新有效累计读数。当前程序达到分界值即升档，文档把该等号归入低一档。'
        : '取工作面完整设计范围与已登记积水区之间的最短平面距离。接触、相交或包含时为 0 m。积水区边界资料不可用时不从剩余区域推断最近距离。'
    return <>
      <p>当前程序执行口径：{execution}</p>
      {basis && <p>专业文档所列依据：{basis}</p>}
      {dynamicEvidence}
      <RuleTable headers={[`${metric}（${unit}）`, ...(basis ? ['专业文档判据'] : []), '预警等级']}
        selected={levels.findIndex(level => level.grade === indicator.grade)}
        rows={levels.map((level, index) => [
          thresholdRange(levels, index), ...(basis ? ['thresholdDescription' in level ? level.thresholdDescription : '—'] : []),
          <b className={'risk' + level.grade}>{warningLabel(level.grade)}</b>,
        ])} />
    </>
  }
  if (rule === 'composite') {
    const waterLevel = dynamicAssessment?.boreholeWaterLevel.warningGrade
    const inflow = dynamicAssessment?.inflow.warningGrade
    const axis = Object.values(WARNING_LEVELS)
    const labels = axis.map(({ name }) => name)
    return <>
      <CompositeEvidence assessment={assessment} rows={rows} />
      <p>长观孔水位与矿井涌水量增幅均取得等级时查表。任一项缺失时，已知项为{WARNING_LEVELS.red.name}可确定复合等级，已知项为{WARNING_LEVELS.orange.name}或{WARNING_LEVELS.yellow.name}时只确定下限。</p>
      <RuleMatrix title="水位 / 涌水" matrix={MONITORING_COMPOSITE_MATRIX} rowNames={labels} columnNames={labels}
        active={overall?.monitoringComposite.warningGrade != null && waterLevel != null && inflow != null ? [waterLevel, inflow] : undefined}
        cell={grade => ({ label: warningLabel(grade), color: 'risk' + grade })} />
    </>
  }
  const matrix = overall?.matrixResult
  const emergencies = Object.values(EMERGENCY_RULES)
  const waterSourceLevels = WATER_SOURCE_RULE.levelsThousandths.map(level => ({
    grade: level.grade,
    minInclusive: 'minInclusive' in level ? level.minInclusive / WATER_SOURCE_RULE.scale : undefined,
  }))
  const channelGrades = COMPREHENSIVE_WARNING_MATRIX[0].map((_, index) => index + 1)
  const { minimumScore, subtractFromStaticGrade } = STATIC_SCORE_CONVERSION
  return <>
    <p>{overall?.description ?? assessment.unavailableReason ?? '本次无法确定综合预警。'}</p>
    <h4>紧急规则</h4>
    <p>按 {emergencies.map(({ id }) => id).join('、')} 顺次检查，采用首个确认触发的规则。富水性 C1、静态危险性 C3、导水通道 C6 按 max({minimumScore}, 原静态等级 − {subtractFromStaticGrade}) 换算。C3 的换算值用作顶板预警，C6 的换算值用作通道档位。</p>
    <RuleTable headers={['规则', '触发条件']} selected={emergencies.findIndex(rule => rule.id === overall?.emergencyRuleId)}
      rows={emergencies.map(({ id, name, warningGrade, description }) => [id + ' · ' + name, `${description}触发后判为${warningLabel(warningGrade)}。`])} />
    {!!overall?.uncheckedRules.length && <p>未完整核查 {overall.uncheckedRules.join('、')}。</p>}
    <h4>水源危险性等级</h4>
    <p>{waterSourceFormula()}。C1、C3 按静态等级换算，C4、C5 使用原预警档位。</p>
    <RuleTable headers={[`水源指数 ${WATER_SOURCE_RULE.index}`, '水源危险性等级']}
      selected={waterSourceLevels.findIndex(level => level.grade === matrix?.waterSourceLevel)}
      rows={waterSourceLevels.map(({ grade }, index) => [thresholdRange(waterSourceLevels, index), grade + ' 级'])} />
    <h4>水源 × 通道乘积矩阵</h4>
    <p>综合风险评分 = 水源危险性等级 × 导水通道档位。单元格给出相应预警等级。</p>
    <RuleMatrix title="水源 / 通道" matrix={COMPREHENSIVE_WARNING_MATRIX}
      rowNames={waterSourceLevels.map(level => level.grade + ' 级')} columnNames={channelGrades.map(grade => grade + ' 级')}
      active={matrix ? [matrix.waterSourceLevel - 1, matrix.scores.C6 - 1] : undefined}
      cell={(grade, i, j) => ({
        label: <>{waterSourceLevels[i].grade * channelGrades[j]} 分<br />{warningLabel(grade)}</>, color: 'risk' + grade,
      })} />
    {!matrix && <p>本次未执行乘积矩阵。</p>}
    {waterloggedAreaAssessment?.description && <p>{waterloggedAreaAssessment.description}</p>}
  </>
}

export function ResultPage({ snapshot, receipt, back, signal }: {
  snapshot: AssessmentPageSnapshot; receipt: WorkspaceTaskReceipt; back: () => void; signal: AbortSignal
}) {
  const { assessment, maps } = snapshot
  const [isReportVisible, setReportVisible] = useState(false)
  const [selectedMap, setSelectedMap] = useState<StaticMapKind>('hazard')
  const [activeRule, setActiveRule] = useState<RuleKey>()
  const [isExporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  const reportArticle = useRef<HTMLElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (activeRule && !dialog.current?.open) dialog.current?.showModal()
  }, [activeRule])
  const rows = assessmentIndicators(assessment)
  const currentMap = maps?.maps.find(map => map.kind === selectedMap)
  const title = assessment.workfaceCode + ' 工作面顶板水害研判'
  const timestamp = assessment.assessmentTime ? assessment.assessmentTime + '（北京时间）' : '无研判时间'
  const overall = assessment.comprehensiveAssessment
  const matrix = overall?.matrixResult
  const { sources } = assessment

  async function exportReport(shouldPrint: boolean) {
    setExporting(true)
    setExportError('')
    try {
      const checked = await readSnapshot(receipt, signal)
      if (!('assessment' in checked) || !reportArticle.current || checked.assessment.assessmentTime !== assessment.assessmentTime)
        throw Error('报告引用不匹配')
      signal.throwIfAborted()
      await exportAssessmentReport(reportArticle.current, checked, shouldPrint, signal)
    } catch {
      if (!signal.aborted) setExportError('导出失败，请检查结果有效期、访问权限及图件。')
    } finally {
      if (!signal.aborted) setExporting(false)
    }
  }

  return <section className="resultPage">
    <header className="pageBar">
      <div><h2>{title}</h2><small>{timestamp}</small></div>
      <div className="row">
        <button className="link" onClick={back}>返回首页</button>
        <div className="tabs" aria-label="研判视图">
          <button aria-pressed={!isReportVisible} onClick={() => setReportVisible(false)}>研判概览</button>
          <button aria-pressed={isReportVisible} onClick={() => setReportVisible(true)}>分析报告</button>
        </div>
        {isReportVisible && <>
          <button disabled={isExporting} onClick={() => void exportReport(true)}>打印 / 保存 PDF</button>
          <button className="primary" disabled={isExporting} onClick={() => void exportReport(false)}>下载 HTML</button>
        </>}
      </div>
    </header>
    {exportError && isReportVisible && <p className="notice err" role="alert">{exportError}</p>}
    <div className="overview" hidden={isReportVisible}>
      <Summary assessment={assessment} rows={rows} open={setActiveRule} />
      <ResponseMeasures assessment={assessment} rows={rows} />
      <div className="resultGrid">
        <section className="panel resultMap">
          <div className="tabs mapTabs" aria-label="分区图">
            {STATIC_KEYS.map(kind => <button key={kind} aria-pressed={selectedMap === kind} onClick={() => setSelectedMap(kind)}>{MAP_TITLES[kind]}</button>)}
          </div>
          {maps && currentMap ? <RoofMapCanvas key={currentMap.kind} data={maps} map={currentMap} interactive />
            : <p className="empty">本次无可用{MAP_TITLES[selectedMap]}。{rows[selectedMap].reason || assessment.unavailableReason}</p>}
        </section>
        <div className="resultTables scroll">
          <section className="panel"><div className="sectionTitle"><h3>静态评估</h3></div>
            <GradeTable keys={STATIC_KEYS} rows={rows} title="静态指标" open={setActiveRule} />
          </section>
          <section className="panel"><div className="sectionTitle"><h3>动态评估</h3></div>
            <GradeTable keys={DYNAMIC_KEYS} rows={rows} title="动态指标" open={setActiveRule} />
          </section>
          <p className="assessmentNote">{assessment.unavailableReason || STATIC_TRIAL_NOTE}</p>
        </div>
      </div>
    </div>
    {isReportVisible && <div className="reportScroll">
      <article className="paper" ref={reportArticle}>
        <h2>{title}报告</h2>
        <p className="reportMeta">{[assessment.mineName, timestamp].filter(Boolean).join(' · ')}</p>
        <h3>一、综合预警</h3>
        <Summary assessment={assessment} rows={rows} open={setActiveRule} />
        <p className="comprehensiveConclusion">{overall?.description ?? assessment.unavailableReason ?? '本次未形成综合预警结论。'}</p>
        <CompositeEvidence assessment={assessment} rows={rows} />
        <p>{rows.distance.description || rows.distance.reason || '最近积水区与最短距离未确定。'}</p>
        {matrix && <>
          <p>{waterSourceFormula()}</p>
          <RuleTable headers={['评分指标', '分项等级', '评分', '用途']}
            rows={matrixScoreRows(assessment, matrix.scores).map(row => [row.title, row.gradeText, row.score, row.role])} />
        </>}
        {!!overall?.uncheckedRules.length && <p>未完整核查 {overall.uncheckedRules.join('、')}。</p>}
        {!!overall?.missingIndicators.length && <p className="err">综合判定缺项。{overall.missingIndicators.map(({ id, unavailableReason }) =>
          ASSESSMENT_SCORE_NAMES[id] + ' · ' + unavailableReason).join('；')}。</p>}
        <p>{STATIC_TRIAL_NOTE}</p>

        <h3>二、静态评估</h3>
        <GradeTable keys={STATIC_KEYS} rows={rows} title="静态指标" open={setActiveRule} />
        {STATIC_KEYS.map(kind => {
          const indicator = rows[kind]
          const figure = maps?.maps.find(map => map.kind === kind)
          return <section className="reportSection" key={kind}>
            <h4>{RULE_TITLES[kind]}<button className="link" data-rule={kind} onClick={() => setActiveRule(kind)}>判定规则</button></h4>
            <p>{indicator.description || indicator.reason || '本次未取得有效静态评估结果。'}</p>
            <StaticValue assessment={assessment} kind={kind} />
            {maps && figure ? <RoofMapCanvas data={maps} map={figure} /> : <p className="muted">{MAP_TITLES[kind]}不可用。</p>}
          </section>
        })}
        <p className="muted">富水性按井田分区。导水通道和危险性仅对目标工作面有效分析区域分级。</p>

        <h3>三、动态评估</h3>
        <GradeTable keys={DYNAMIC_KEYS} rows={rows} title="动态指标" open={setActiveRule} />
        {DYNAMIC_KEYS.map(key => <section className="reportSection" key={key}>
          <h4>{RULE_TITLES[key]}<button className="link" data-rule={key} onClick={() => setActiveRule(key)}>判定规则</button></h4>
          {key === 'rainfall' ? rainWindows(assessment).map(({ label, reading }) => <p key={label}><strong>{label}</strong>{'　'}
            {reading?.description || (reading?.cumulativeRainfallMm != null
              ? formatAssessmentValue(reading.cumulativeRainfallMm, RAINFALL_RULE.unit, 3) : '未判定')}
            {reading?.unavailableReason && ' ' + reading.unavailableReason}
          </p>) : <p>{[rows[key].description, rows[key].reason].filter(Boolean).join(' ') || '本次无有效评估数据。'}</p>}
        </section>)}

        <h3>四、处置措施</h3>
        <ResponseMeasures assessment={assessment} rows={rows} />

        <h3>五、数据来源</h3>
        <p>静态空间资料　{sources.spatialFileNames.join('、') || '本次未取得'}</p>
        <p>矿井配置版本　{sources.configurationRevision ?? '未取得'}</p>
        <p>动态监测　{sources.monitoringSystem === 'control-platform' ? '智能一体化管控平台。' : ''}
          {sources.hasMonitoringRequests
            ? '本次已发起监测请求。研判截止时间为 ' + timestamp + '。实际采集及统计时段见动态评估。'
            : '本次未发起监测请求。'}</p>
        <p>试算结果 · {assessment.assessmentStatus}</p>
        <div hidden data-rule-library>
          {(Object.keys(RULE_TITLES) as RuleKey[]).map(key => <section key={key} data-rule-body={key}>
            <h3>{RULE_TITLES[key]}判定规则</h3><RuleContent rule={key} assessment={assessment} rows={rows} />
          </section>)}
        </div>
      </article>
    </div>}
    <dialog ref={dialog} className="dialog ruleDialog" aria-label={activeRule && RULE_TITLES[activeRule] + '判定规则'}
      onClose={() => setActiveRule(undefined)} onClick={e => { if (e.target === e.currentTarget) dialog.current?.close() }}>
      {activeRule && <section>
        <div className="sectionTitle"><h3>{RULE_TITLES[activeRule]}判定规则</h3>
          <button autoFocus onClick={() => dialog.current?.close()}>关闭</button></div>
        <div className="dialogContent"><RuleContent rule={activeRule} assessment={assessment} rows={rows} /></div>
      </section>}
    </dialog>
  </section>
}

function renderOfflineReportHtml(article: HTMLElement, snapshot: AssessmentPageSnapshot) {
  const copy = article.cloneNode(true) as HTMLElement
  const { maps } = snapshot
  for (const element of copy.querySelectorAll('canvas')) {
    const map = maps?.maps.find(item => item.kind === element.dataset.roofMap)
    if (!maps || !map) throw Error('报告图件未就绪')
    const canvas = document.createElement('canvas')
    renderStaticAssessmentMap(canvas, 950, maps, map)
    const image = new Image()
    image.src = canvas.toDataURL('image/png')
    image.alt = map.title
    element.replaceWith(image)
  }
  // 规则正文已由 React 转义。离线脚本仅按现成标识复制节点，不解释快照字符串。
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>工作面顶板水害研判报告</title><style>' + styles + REPORT_PRINT_STYLES + '</style></head><body><main class="wh standalone">' +
    copy.outerHTML +
    '<dialog class="dialog ruleDialog" aria-label="判定规则"><section><div class="sectionTitle"><h3></h3><button autofocus>关闭</button></div>' +
    '<div class="dialogContent"></div></section></dialog></main><script>' +
    'const main=document.querySelector("main"),dialog=main.querySelector("dialog"),body=dialog.querySelector(".dialogContent");' +
    'const rules=new Map(Array.from(main.querySelectorAll("[data-rule-body]"),item=>[item.dataset.ruleBody,item]));' +
    'let trigger;main.addEventListener("click",e=>{const button=e.target.closest("[data-rule]"),rule=rules.get(button?.dataset.rule);' +
    'if(!rule||dialog.open)return;trigger=button.querySelector("button")||button;const content=rule.cloneNode(true);' +
    'const title=content.firstElementChild.textContent;content.firstElementChild.remove();dialog.querySelector("h3").textContent=title;' +
    'dialog.setAttribute("aria-label",title);body.replaceChildren(...content.childNodes);dialog.showModal();body.scrollTop=0;});' +
    'dialog.addEventListener("click",e=>{if(e.target===dialog||e.target.closest("button"))dialog.close();});' +
    'dialog.addEventListener("close",()=>trigger?.focus());</script></body></html>'
}

async function exportAssessmentReport(article: HTMLElement, snapshot: AssessmentPageSnapshot, shouldPrint: boolean, signal: AbortSignal) {
  const html = renderOfflineReportHtml(article, snapshot)
  if (!shouldPrint) {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }))
    link.download =
      snapshot.assessment.workfaceCode + '_顶板水害研判报告' +
      (snapshot.assessment.assessmentTime ? '_' + snapshot.assessment.assessmentTime.replace(/\D/g, '') : '') + '.html'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
    return
  }
  const frame = document.createElement('iframe')
  frame.title = '研判报告打印'
  frame.style.cssText = 'position:fixed;left:-2000px;top:0;width:800px;height:1100px;border:0'
  const cleanup = () => frame.remove()
  try {
    await new Promise<void>((ok, fail) => {
      frame.onload = () => ok()
      frame.onerror = () => fail(Error('无法打开打印视图'))
      signal.addEventListener(
        'abort',
        () => {
          cleanup()
          fail(signal.reason)
        },
        { once: true },
      )
      frame.srcdoc = html
      document.body.appendChild(frame)
    })
    const printWindow = frame.contentWindow
    if (!printWindow) throw Error('无法打开打印视图')
    await Promise.all([...printWindow.document.images].map((img) => img.decode()))
    await printWindow.document.fonts.ready
    signal.throwIfAborted()
    printWindow.addEventListener('afterprint', cleanup, { once: true })
    printWindow.print()
    setTimeout(cleanup, 120000)
  } catch (error) {
    cleanup()
    throw error
  }
}
