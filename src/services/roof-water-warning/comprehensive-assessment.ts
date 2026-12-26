import { type AssessmentStage } from './config.ts'
import type { StaticAssessmentResult } from './static-assessment.ts'
import type { DynamicAssessmentResult } from './dynamic-assessment.ts'

export type ComprehensiveAssessmentResult = AssessmentStage & {
  inputStatus: { static: AssessmentStage['status']; dynamic: AssessmentStage['status'] }
}

export function assessComprehensiveWarning(
  staticAssessmentResult: StaticAssessmentResult, dynamicAssessmentResult: DynamicAssessmentResult,
): ComprehensiveAssessmentResult {
  // 只记录通过制品保存与来源复核的分项状态，正式综合判据待确认。
  return {
    stage: '综合预警',
    status: '未执行',
    reason: '实施方案未提供静态分区与动态指标的综合判定规则',
    inputStatus: { static: staticAssessmentResult.stage.status, dynamic: dynamicAssessmentResult.stage.status },
  }
}
