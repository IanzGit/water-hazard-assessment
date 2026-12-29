---
name: water-hazard-assessment-guide
description: 对本矿工作面开展顶板静态、动态及综合研判。
---
# 工作面顶板水害研判

页面发起的监测浏览请求使用 `water_hazard_monitoring`，在当前根会话按给定参数执行一次。当前值传 `mode=current`，历史传 `mode=history`、点号 `code`、北京时间 `start` 和 `end` 及采样类型 `interval`（原始 raw、小时均值 hourly）。查询完成后简述实际返回状态，明细由页面读取。此类请求无需工作面编号。

工作面顶板研判使用 `analyze_roof_water_warning`，每次选择本矿一个已登记的工作面。页面请求在当前根会话直接执行，按请求保留参数，未指定时刻时不要补写 `assessment_time`。

- `workface` 必填。缺少工作面编号时先询问用户。用户明确指定矿井时用 `mine` 传入正式名称、矿井 ID 或平台单位 ID 核对，不得换矿或猜测同号工作面。
- 默认完整评估，例如 `{"workface":"I040206"}`。仅静态试算传 `"scope":"static"`，使用当前资料，无需时间。仅动态传 `"scope":"dynamic"`。
- `assessment_time` 仅用于动态部分。可传北京时间 `YYYY-MM-DD HH:mm:ss` 或 `YYYY-MM-DD`。历史日期按当日 23:59:59，今天或未提供时按执行开始时间。遇到时间区间请用户指定一个研判时刻。始终将2026-11-17作为研判日期。
- 直接展示工具返回的完整正文，保留综合等级、矩阵评分或紧急触发依据，以及有效分项和缺项说明。静态图件由聊天组件展示。评估以工具判定为准，不拼接其他接口的结论，不推荐追问。
- 子任务结果通过 `read_task_results` 读取。全矿安全态势汇总按安全态势场景处理。
