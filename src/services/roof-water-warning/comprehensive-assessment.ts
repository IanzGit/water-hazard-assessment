import { comprehensiveWarningConfig, type Stage } from './config.ts'
import type { StaticAssessmentResult } from './static-assessment.ts'
import type { DynamicAssessmentResult } from './dynamic-assessment.ts'

// ============================================================
// 一、综合预警评估结果
// ============================================================

export type ComprehensiveAssessmentResult = Stage & {
  inputStatus: { static: Stage['status']; dynamic: Stage['status'] }
}

// ============================================================
// 二、静态危险性与动态监测综合研判
// ============================================================

export function assessComprehensiveWarning(
  staticResult: StaticAssessmentResult, dynamicResult: DynamicAssessmentResult,
): ComprehensiveAssessmentResult {
  // -------------------- 步骤 1：记录实际交付的分项评估状态 --------------------
  const inputStatus = { static: staticResult.stage.status, dynamic: dynamicResult.stage.status }

  // -------------------- 步骤 2：综合判据及缺项说明 --------------------
  // 正式静动态综合判据待确认。届时使用静态分区网格与动态逐点逐日判定，
  // 并检查资料覆盖及授权后的可交付状态；现阶段仅返回规则未提供的状态。
  return {
    stage: '综合预警',
    status: '未执行',
    reason: comprehensiveWarningConfig.pendingReason,
    inputStatus,
  }
}
