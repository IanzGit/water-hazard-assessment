# 工作面顶板水害研判

`analyze_roof_water_warning` 一次评估本矿一个已登记工作面的完整设计范围，返回可直接展示的正文。静态部分使用当前地质资料，动态部分按一个北京时间取历史观测。完整评估同时交付综合预警。静态分级和依赖它的综合规则使用当前试算参数，专业适用性仍需核定。

## 调用

| 请求 | 工具参数 |
| --- | --- |
| 完整评估 | `{"workface":"I040206"}` |
| 仅静态试算 | `{"workface":"I040206","scope":"static"}` |
| 仅动态复盘 | `{"workface":"I040206","scope":"dynamic","assessment_time":"2025-06-15 14:35:00"}` |

- `scope` 默认 `full`。仅静态不访问平台。仅动态读取选孔所需的边界和钻孔坐标，跳过三项静态计算、图件和综合预警。`workface` 忽略首尾空白和大小写，按登记编号精确匹配。
- `assessment_time` 可省略。省略或只传今天的日期时取工具启动时刻。过去的 `YYYY-MM-DD` 取当日 23:59:59。拒绝未来时间和时间区间。
- 用户明确指定矿井时传 `mine`，核对正式名称、矿井 ID 或平台单位 ID，不能切换矿井。旧参数 `static_only`、`start_time`、`end_time` 已移除。

## 如何读结果

三项静态代表值分别为面积加权的单位涌水量、保护层余量和静态危险性指数。分区统计限于目标工作面，未分级面积不参与均值。富水性图展示井田，另两图展示目标工作面。灰色表示未参与分级。

动态部分分别列出 3、6、12 小时累计雨量、涌水量增幅、当日累计排水量、水压及所选长观孔的 24 小时水位降幅。按孔位到工作面设计范围的最短平面距离，只读取最近一个已完成坐标绑定的长观孔。雨量条件需要人工确认持续性。

完整评估先检查 R1、R2、R3。确定触发时展示红色、规则与证据，矩阵计算跳过。矩阵路径展示原始 S1、两个档位、乘积分数和 C1～C6 评分。紧急规则缺项但矩阵可用时，仍报告矩阵等级并注明未核查条件。两条路径均无法确定等级时，列出综合缺项并保留有效分项。

按所请求的每个代表值判断完成情况。全部取得为完成，仅取得一部分为部分完成，没有有效代表值为无法评估。原始采样不计成果，缺项不表示无风险。DSH 任务结果保留来源与图件引用，不保存逐格明细或提供 CSV 下载。图件限同一应用、用户及会话在 60 秒内领取一次，历史消息不重新取图。

## 现场配置

维护 [mines.yaml](mines.yaml) 和[空间资料](src/services/roof-water-warning/data)。单矿部署，可登记多个工作面。每面配置煤厚、保护对象及试算参数。积水区、钻孔和工作面边界统一采用 **X 东向、Y 北向，单位米**。CSV 规格及判定规则见[综合评估实施方案](docs/implementation-plan.md#综合评估增量实施方案)。

当前仅登记红柳煤矿 I040206，并绑定 Z6 水位测点。使用 `monitoringCoordinatesFile` 指定水文监测点坐标 CSV，按「平台点号」与长观孔绑定的 `code` 精确匹配，读取同一行的 `X`、`Y`。新增候选孔时，在 `boreholes` 登记已核实的 `pointId` 和 `code`。同名的富水性钻孔不参与水位测点定位。

`waterloggedAreasFile` 指定积水区 CSV。现场文件使用「积水区编号、边界坐标、原始标注」，每区一行，「边界坐标」为单个外环的 JSON 数组，原始标注保留在文件中。也支持每顶点一行的「积水区编号、顶点序号、X、Y」。本地默认配置已指向两份红柳现场文件，修改后运行下方插件构建命令，再用完整评估查看最近积水区及水位结果。

间距 4.93 m 为参考均值，保护层系数 7 为类比值。以下字段在现场核实前保持 `null`，调用时报告相应缺项。

| 字段 | 启用条件 |
| --- | --- |
| `rainfall.intervalMinutes` | 确认按时段增量记录、时间戳为时段起点后填周期分钟数 |
| `inflow.hourlyMeanTime` | 确认整小时有效平均流量及其有效性保障后填 `start` 或 `end` |
| `drainage.beijingDayTotal` | 确认北京时间自然日累计及异常复位处理后填 `true` |
| `workfaces.<编号>.pressure` | 核实水压测点的 `pointId`、`code`、必要的 `subSysId`，以及 `thresholds` 中的 `unit`、`blue`、`yellow`、`orange`、`red` |

构建默认复制当前配置和引用的 CSV 到 `dist/mines.yaml`、`dist/static-data/`。后者为构建专用目录，会清理旧 CSV。可用 `WATER_HAZARD_MINE_CATALOG_FILE` 和 `WATER_HAZARD_STATIC_DATA_DIR` 指定构建来源。可信运行配置可用 `mineCatalogFile`、`staticDataDir` 绝对路径覆盖默认资料，用 `allowedMineIds` 限定部署范围。外部旧版多矿配置需按新结构迁移。平台取数使用 `control-platform-access.v1` 的地质历史接口，仍需调用者有相应授权。

## 本地验收

在仓库根目录用 Node 24 和 pnpm 10.32.1 执行以下命令。

```powershell
pnpm --filter @coal/water-hazard-assessment test
pnpm --filter @coal/water-hazard-assessment build
pnpm --filter @coal/water-hazard-assessment test:browser
```

测试使用本地 CSV 和模拟历史响应。浏览器夹具只监听回环地址，打开终端给出的 URL，核对三图和图例。缩窄窗口应自动换行，切换会话后不显示旧图，刷新已领取的地址不补图。点击“新研判”可再次验证。用 Ctrl+C 停止。

更多说明见[工具使用指南](skills/water-hazard-assessment-guide/SKILL.md)、[需求与验收场景](docs/requirements.md)和[术语表](GLOSSARY.md)。
