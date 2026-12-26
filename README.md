# 水害评估

在 DSH 调用 `analyze_roof_water_warning`，按矿井和工作面选择对象。插件交付可用的静态图、详细 CSV、动态监测和综合预警状态。操作口径见 [水害评估 Skill](skills/water-hazard-assessment-guide/SKILL.md)。

```json
{"mine":"hongliu","workface":"I040206","static_only":true}
```

`mine` 可填平台矿井 UnitId（如 `10001`）、目录 ID（如 `hongliu`）、矿井名称或别名。省略时，工作面须能在本部署的可用矿井中唯一定位；多矿同号时返回候选矿井的规范名称供确认。`static_only` 可省略；动态评估使用目标工作面配置的测点。`start_time` 和 `end_time` 成对提供，按北京时间自然日含首尾；省略两项时分析当天至执行时刻。

### 业务结果与缺数说明契约

工具区分「业务上无法进行顶板水害预警分析」与「工具执行异常」：

- **无法进行顶板水害预警分析（正常业务结果，`isError: false`）**：当目标矿井不在本部署可用评估范围（未配置或被 `allowedMineIds` 排除时给出相同通用说明，不泄露矿井清单）、矿井或工作面无法唯一定位、工作面未纳入该矿 `workfaces` 评估目录，或执行评估后静态与动态均无可用成果时，返回 `available: false` 与 `explanation: { 总体说明, 具体原因 }`。`answer` 正文固定为「总体说明：…」「具体原因：…」和「缺数不等于无风险」提示；结果照常写入 `taskResults`（子任务可通过 `read_task_results` 读取），但不生成图件、制品 CSV 或下载项。
- **对外说明只含业务数据类别**：静态与动态评估内部保留结构化缺口代码（`gaps`），交付层通过白名单映射生成中文缺项说明（如井田/工作面边界几何资料、单位涌水量富水性样点、回采进尺与煤厚、静态参数与判据、动态测点与监测历史/基期数据、数据服务或查询授权等）。正文和模型预览不输出内部目录键（如 `hongliu`）、本地 CSV 文件名、接口路径、HTTP 状态码、平台测点号（`点号`）或原始异常文本；完整内部诊断仍保留在 `stage.reason` 与内部审计用 `分析阶段状态` 制品中。
- **部分交付（`available: true`）**：只要静态或动态至少一侧形成可用成果（含 `static_only` 静态试算成功），仍交付现有静态图、CSV 制品和三段式 `answer`，缺项部分使用同一套业务级说明。综合预警现行判据未提供，状态维持「未执行」。
- **仍然抛异常的情况**：工具参数格式不合法、未授权/撤权/跨应用/非根会话调用，以及部署配置本身损坏（目录非绝对路径、`allowedMineIds` 非法、`mines.yaml` 解析失败）。

## 代码结构

```text
mines.yaml                       矿井、工作面、测点及判据的现场目录
src/
├── index.ts、agent.ts、host.ts
├── client.ts                     DSH 插槽、图件绘制、缩放及指针交互
├── tools/analyze-roof-water-warning.ts
└── services/roof-water-warning/
    ├── index.ts                    总入口、各阶段编排、制品、图件 v2 及 DSH 任务结果
    ├── config.ts                   编号约束、路径、网格上限、图件路由和共用类型
    ├── mine-catalog.ts             目录校验、目标定位、判据及测点引用、CSV 路径校验
    ├── static-assessment.ts        静态三图、面积和明细、CSV、几何与插值算法
    ├── dynamic-assessment.ts       四类监测逐日判定、平台取数、身份与完整性核验
    ├── comprehensive-assessment.ts 记录可交付的分项状态，综合判据待确认
    └── data/                      四份静态 CSV 的默认维护目录
```

### 沿一次工具调用阅读

从 [工具参数](src/tools/analyze-roof-water-warning.ts) 进入 [总入口](src/services/roof-water-warning/index.ts) 的 `analyzeRoofWaterWarning`：

1. 校验工具授权、应用、根会话和部署目录。[矿井目录](src/services/roof-water-warning/mine-catalog.ts) 的 `loadMineCatalog` 校验 YAML 并计算版本摘要；`findAssessmentTarget` 先限制部署范围，再定位矿井和工作面。定位失败时只保存一次带业务说明的任务结果。
2. 并行计算静态和动态分项。`static_only` 跳过数据服务。两侧均无可用成果时，按缺项代码生成中文说明；原始错误不进入正文。
3. 保存静态表及 CSV 摘要。动态表逐张保存前复核来源授权，全部写入后再复核一次。复核通过才加入交付清单；保存或复核失败则将动态状态置为「失败」，移除评级、表格、预览及分析时段。已写入的动态制品不返回引用，由制品存储按有效期管理。
4. 将最终分项状态交给 `assessComprehensiveWarning`，保存阶段状态表，再交付图件和任务结果。正文、缺项说明、表格预览和图件 v2 转换在总入口文件后半部。`saveTaskResult` 统一保存成功、部分完成和不可评估的结果。

| 阅读或修改的业务 | 对应实现 |
| --- | --- |
| 现场信息、测点、公式参数、权重及分级判据 | [mines.yaml](mines.yaml) |
| 公共限制、文件位置及图件路由 | [config.ts](src/services/roof-water-warning/config.ts) |
| 静态三图及面积统计 | [static-assessment.ts](src/services/roof-water-warning/static-assessment.ts) 的 `analyzeStaticWaterHazard` |
| 四类动态监测与来源授权 | [dynamic-assessment.ts](src/services/roof-water-warning/dynamic-assessment.ts) 的 `analyzeDynamicWarnings` 和 `analyzeAuthorizedMonitoring` |
| 静动态综合规则 | [comprehensive-assessment.ts](src/services/roof-water-warning/comprehensive-assessment.ts) 的 `assessComprehensiveWarning` |
| 完整制品、图件传输、任务结果、展示 | [index.ts](src/services/roof-water-warning/index.ts) 与 [client.ts](src/client.ts) |

**静态**：入口接受 CSV 目录或已解析的 `StaticObservations`，可离线计算。依次看 `calculateRichnessMap`（全矿富水性）、`calculateFractureMap`（工作面进尺、煤厚、保护对象）、`calculateStaticHazardMap`（同一计算点加权）和 `calculateZoneAreaStatistics`。面积核对要区分 `clippedAreaM2`（边界内）、`coveredAreaM2`（资料覆盖）和 `classifiedAreaM2`（已分级）。几何裁剪、球状 Kriging、反距离加权回退、变异函数拟合和 Jacobi SVD 在文件后部。

**动态**：依次看 `analyzeRainfall`、`analyzeInflow`、`analyzeDrainage`、`analyzeBoreholeWaterLevel`，各自紧接逐日计算函数。长观孔共享批量请求，按孔保存历史和判定。排查缺数时再看文件后部的 `readVerifiedMonitoringPoints`、`readDailyMonitoringHistory` 和时间、单位、身份校验。`firstDayStartMs` 至 `endExclusiveMs` 是按北京时间编码的左闭右开区间。`coverageComplete` 表示数据覆盖，`allWindowsRated` 表示所有窗口都取得正式等级；例如涌水基线为零时，观测齐全也不能评级。

**兼容性**：插件入口继续导出 `RoofMetric`、`SensorBinding`，分别对应 `MonitoringMetric` 和 `MonitoringPointConfig`。`serializeRoofMaps` 把 `specificCapacity`、`progressM`、`coalThicknessM` 等转为图件 v2 的 `q`、`progress`、`thickness`。动态日判定使用 `rated`（正式）、`candidate`（候选）、`minimum`（已达到的最低等级）、`unavailable`（无法判定）四种状态；同级保留后一个有计算值的结果及其判定性质。

## 新增矿井、工作面或测点

1. **新增矿井**：在 [mines.yaml](mines.yaml) 的 `mines` 下增加稳定的矿井 ID，填写名称、可选别名、静态 CSV 和煤层资料（用到静态评估时）、平台 `UnitId`（用到监测时）以及带版本的 `ruleProfiles`。用该矿核定的口径和参数。修订判据时新增版本键，并修改使用它的工作面。
2. **新增工作面**：在所属矿井的 `workfaces` 下按编号登记，指定 `ruleProfile`。静态工作面填写煤层、进尺/煤厚文件、保护对象及权重；可以用 `boundaryFile` 设置独立边界，其余工作面继续使用全矿工作面底图。动态配置可独立启用。
3. **新增测点**：工作面独有的点放在本面的 `points`；多个工作面共用的点在同矿 `sharedPoints` 中定义一次，各工作面通过 `useSharedPoints` 明确引用。点号、子系统、平台编码、名称、类型、单位与采样口径须对应平台实物。新增已有指标类型的测点无需改代码。报告会区分两种归属，公共点的读数保持原监测范围。

构建和运行都会校验目录版本、重复编号、资料路径、跨矿资料冲突、判据及公共测点引用。当前数据服务连接一个受控上游，历史查询只接受 `PointId`，因此同一部署内 `platformUnitId` 和已定义的 `PointId` 不得跨矿重复。测点目录按子系统获取，取历史前核验其矿井归属。若其他矿使用另一套平台，由数据接入层配置并核验来源；水害目录不接受接口地址或凭据。

## 静态数据与部署

包内资料在 [src/services/roof-water-warning/data/](src/services/roof-water-warning/data/) 维护。构建将校验后的目录放入 `dist/mines.yaml`，只复制目录引用的 CSV 到 `dist/static-data/`。新增矿井的 CSV 建议用矿井 ID 分子目录，路径相对于资料根目录。构建维护源可用 `WATER_HAZARD_MINE_CATALOG_FILE` 和 `WATER_HAZARD_STATIC_DATA_DIR` 覆盖；缺少 CSV 时提示并清除对应旧副本，显式指定的维护目录无法读取时构建失败。

| CSV | 字段 |
| --- | --- |
| `staticData.boundary`：井田边界 | 点号、X（东）、Y（北） |
| `staticData.faces` / `boundaryFile`：工作面边界 | 工作面编号、顶点序号、X（东）、Y（北） |
| `staticData.richness`：单位涌水量样点 | 编号、X（北）、Y（东）、q |
| `static.thicknessFile`：工作面进尺与煤厚 | 回采进尺(m)、位置横坐标Y（东）、煤厚/采高(m) |

每个工作面顶点按序号排列。原表中同编号的多个独立外环以完整序号重新起始，校验后均保留在底图中。当前工作面计算范围要求一个有效的单环。I040206 边界由业务资料维护方提供。水文监测点坐标 CSV 用于核对平台点号。

现场可在 `config.plugins.water-hazard-assessment` 中设置 `mineCatalogFile` 和 `staticDataDir`（绝对路径），分别覆盖包内目录和 CSV 根目录。只开放部分矿井的部署可设置 `allowedMineIds`；省略时使用本部署目录中的矿井。该列表限制此部署的分析对象，不提供按用户分配的矿井权限。动态调用仍需管控平台地质工具 `coal.query.geology` 的授权。工具、插件和 Skill 的现行资源 ID 可继续使用。

## 计算与交付

- 富水性按全矿旧 150×150 节点分辨率拟合球状 Kriging，按井田边界裁剪。q 以已确认的 L/(s·m) 沿用旧五级阈值试算，两端外的数值归入首尾等级。完整明细保留 13 个原始样点，并区分矿外样点。实际方法及反距离加权回退原因记入网格明细。
- I040206 以矿图横坐标 36390233.9 为切眼 0 m，向西每米增加 1 m 进尺。10 m 网格用分段线性插值取局部煤厚。经验公式和 I04 采区 2 煤裂采比推算取控制高度，方案 A 按局部煤厚计算所需保护层。以第四系参考间距计算主分区，同时输出直罗组下段校核。超出进尺覆盖及经验公式适用范围的区域保持中性。
- 危险性沿用导水裂隙带网格及其计算位置，用同点富水性预测等级与导水通道等级按 0.4 和 0.6 加权。保留几何判定字段，并以真实边界裁剪面积统计各等级和未分级区域。风险颜色、交互和 CSV 对应同一网格。
- 静态图件在本次聊天中通过 `/api/water-hazard-assessment/roof-maps/` 领取，服务端检查应用、用户和根会话，60 秒内可领取一次。刷新、切换会话再返回或服务重启后，已领取的图件按原交付机制过期。完整 CSV 按 DSH 制品归属和有效期提供历史下载。

第四系 129 m、直罗组下段 4.93 m 是红柳 I040206 的参考间距，保护层系数 7 为类比值。导水通道五档及静态风险等级按试算使用，正式应用须核定实际间距、采厚、采高、公式与阈值。

### 动态监测

[红柳配置](mines.yaml)中的测点取自实施方案的《动态异常检测说明》《实时数据列表》和《红柳煤矿水文监测点坐标》。下表是该条目的监测和判据口径。日排水点还需在平台目录核实累计属性。

| 指标 | 数据与计算口径 |
| --- | --- |
| 降雨量 | 固定周期的区间增量累计为 3、6、12 小时雨量。现场确认增量语义、起始时间戳和周期后填写测点的 `incrementMinutes`；红柳当前待核定。达到阈值时给出候选等级，持续性待确认。 |
| 矿井涌水量 | 连续小时均流量乘以 60 分钟得到小时体积。逐整点用最近完整 24 小时体积与此前连续七个 24 小时体积的均值比较。基线为零或小时覆盖不足时标明缺项。 |
| 矿井排水量 | 使用日总排水测点的日累计最大值。历史完整日要求全天 24 个有效小时和单调累计；正在累计或小时不足时只显示已跨过的最低等级。严格超过 22,584、47,186、71,788、96,390 m³ 时升档。 |
| 长观孔水位标高 | 逐孔计算相邻两自然日末次有效水位的降幅，与此前 30 个自然日观测的最大变幅比较。基线要求 30 日均有有效观测。 |

动态数据直接使用 `control-platform-access.v1.execute` 地质动作返回的行。历史响应被截断或未标记完整时，该请求覆盖的历史数据记为缺项，不拆分重查。结果制品保存矿井 ID、工作面、判据版本、目录摘要以及实际使用的文件或测点来源，不保存原始监测行。状态表列出平台最近读数及采集时间、分析期等级和覆盖日数，逐日明细提供计算时段、基线、变化和缺项原因。综合预警显示「未执行」，实施方案仅给出单项指标分级。

## 验收

从应用根目录构建并验证。部署指南见[联合部署](../../docs/deployment.md)。

```sh
pnpm --filter @coal/water-hazard-assessment build
pnpm --filter @coal/water-hazard-assessment test
pnpm --filter @coal/water-hazard-assessment test:browser
pnpm exec tsx plugins/water-hazard-assessment/test/verify-site-static.ts
pnpm exec tsx plugins/water-hazard-assessment/test/verify-site-static.ts plugins/water-hazard-assessment/dist/static-data plugins/water-hazard-assessment/dist/mines.yaml
pnpm typecheck
pnpm test
```

本地重构验收使用隔离构建，PowerShell 下执行以下命令。

```powershell
$env:COAL_SKIP_APP_SYNC = '1'
$env:COAL_SKIP_DEPLOY_SYNC = '1'
$env:DSH_ROOT = Join-Path $env:TEMP 'coal-roof-isolated-no-deployment'
pnpm build
node scripts/check-structure.mjs
```

实数验收脚本不传目录时读取插件内 `data/`；传入 `dist/static-data/` 可核验交付副本。脚本逐项核对 I040206 的 18 个位置、公式资料中 4 个示例的显示值及三图覆盖，并输出完整结果的规范化 JSON SHA-256（排序对象字段，保留数组顺序与计算精度）。实施方案中 400 m 的第四系余量 75.7 m 由一位小数显示值相减，计算明细保留全精度 75.618 m，分级使用全精度。浏览器夹具使用合成 CSV 和实际构建客户端，可检查三图、仅富水性图、缩放、指针、CSV 下载、切换会话和刷新。

真实上游只读验收使用 `pnpm exec tsx plugins/water-hazard-assessment/test/live-control-platform.ts`。在受限环境中提供 `UPSTREAM_BASE`、`WATER_HAZARD_ACCEPTANCE_START` 和 `WATER_HAZARD_ACCEPTANCE_END`，用 `WATER_HAZARD_ACCEPTANCE_MINE`、`WATER_HAZARD_ACCEPTANCE_FACE` 指定对象；工作面默认 `I040206`，跨矿同号时必填矿井。可用 `WATER_HAZARD_MINE_CATALOG_FILE` 指定现场目录。选取有足够历史基线的时段；红柳长观孔需起始日前 30 天。脚本输出点位状态、评级覆盖和请求次数，零个有效评级时返回失败状态。现场复核分为平台点号、历史完整性、样本计算和 DSH 授权制品四项。

### 六文件业务重构复验（2026-12-26）

应用基线 `e3c926d`，外层 DSH `d1ed163`。使用 Windows、Node 24.15.0、pnpm 10.32.1，在隔离目录验证。下方更早的记录对应各自当时的配置和数据。

| 对比项 | 重构前后共同 SHA-256 |
| --- | --- |
| 静态阶段 `stage` | `85e9b3ba9af23172c0beea0014963801f1bd546d1de09d8e0368ea709d802a4e` |
| 缺项 `gaps`（空） | `4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945` |
| 完整表格 `tables` | `c6c8c37bbc24d442b5db2db8d433d7bfb61c4410a2595495cf21095a226daef3` |
| 面积统计 `summaries` | `b372f6e148d61d778d991cc7f07029ce29dffdae1d642b176241762ff8575cfb` |
| 文件来源 `sources` | `d471e9069c6d00ecaaa1bd4c9d35d555b0427ae5b186bf9c58b69b3b5829ea11` |
| 三图 v2 全部网格 `mapData` | `64d3fc35f171f46aa742398f7ef7c6efd13bbd7dcd14d840f43ba002b56b52bf` |

源码和构建副本均通过 [现场静态验收](test/verify-site-static.ts)：13 个富水性样点、18 个煤厚位置、球状 Kriging 0 格回退，工作面未分级 4,410.29 m²（0.850%）。缺项代码为空时仍可能存在未分级面积，两项分别检查。

动态对比使用 [监测夹具](test/fixtures/water-hazard.ts) 和 `I040206` 的配置。默认分析 2026-08-08，执行时刻为北京时间 2026-08-09 01:00。六组输入为雨量周期待确认、60 分钟增量、当日 10:15 截止、仅目录有数据、8 月 6 至 8 日多日分析、小时均值和最大值全零；后五组雨量周期均为 60 分钟。只对齐重命名的内部键并排序对象字段，保留数组顺序和数值精度。逐点逐日判定、覆盖、缺项、完整表格以及请求路径和参数顺序逐组一致。仅目录有数据时阶段为「失败」，其余五组为「部分完成」。

| 验证 | 结果 |
| --- | --- |
| 插件测试 | 基线 48/48，重构后 50/50。新增[写入动态表后撤权](test/registration.test.ts)两项，覆盖首表写完和末表写完，核验任务只保存一次。 |
| 工程 | `pnpm typecheck`、插件 `test/*.ts` 严格类型检查、隔离 `pnpm build`、`node scripts/check-structure.mjs` 通过。 |
| 本地 DSH Host | 通过公开运维接口加载 20 个插件和固定模型驱动，仅授权水害工具。静态试算返回图件和 7 份下载，未登记工作面返回缺数说明及 0 份下载。启动日志出现等待 `shellRuntime` 等服务的提示，两次工具调用均完成。 |
| 浏览器 | 生产客户端和合成 CSV 验证三图、单图、缩放复位、指针、实际下载、切换会话和刷新后不可重复领取。下载的 48 行同格明细中，网格 22 的危险性指数 2.4、第四系余量 12.6875 m 与指针显示精度一致。 |
| 根及工作区 | `pnpm test` 41/43，`windows-configure.test.mjs` 两项仍报缺少 `kind` 列。递归测试 21 个包通过，`dsh-rpc`、`a2ui`、`coalqa`、`knowledgebase` 共 8 个失败位置与基线一致。保留隔离 `DSH_ROOT`、移除跳过同步变量后，单跑 `knowledgebase` 23/23 通过。 |
| 外层 DSH 隔离副本 | `build:shell:node` 通过，`test:shell:e2e` 34/34。两轮 `npm run check` 的服务端均为 231/234，失败文件均为 `child-approval-native`、`native-shell`、`scheduled-native`；复验均为界面等待超时。另跑 Web 5/5、运维 20/20 和框架应用清单检查通过。 |

未连接真实管控平台或真实模型，未向现有实例同步部署。雨量周期、持续性、保护对象参数及正式综合判据仍需现场核定。

### 静态重构本地复验记录（2026-12-17）

环境为 Windows、Node 24.15.0、pnpm 10.32.1。插件 37 项测试全部通过，覆盖插件内默认数据目录、合成 CSV 离线构建、维护资料缺失后的重复构建、动态评分、完整制品、撤权及跨应用/会话拒绝。图件路由用真实本地 HTTP 请求核验 JSON 内容及一次领取机制，预期值按 JSON 协议比较可选字段。

`pnpm typecheck`、`pnpm build` 和 `node scripts/check-structure.mjs` 通过。恢复了被误删且仍由应用及其他插件引用的 5 个 `shared/build/` 脚本。构建时使用 `COAL_SKIP_DEPLOY_SYNC=1` 并将 `DSH_ROOT` 指向无部署副本的目录，未同步现有实例、私有配置或管理员口令。

对构建后的 `dist/static-data/` 运行实数验收：13 个富水性样点、18 个煤厚位置、三张图全部核对通过；富水性为球状 Kriging，0 格回退。工作面未分级面积为 4,410.29 m²，占 0.850%。合成夹具回归与现场 CSV 离线复验均不代表真实动态上游或模型会话验收。

扩大回归仍有以下失败，相关领域源码及测试与本轮开始时一致，本轮未修复：

| 范围 | 结果及失败原因 |
| --- | --- |
| 根测试 | 24/25 通过；`test/skills.test.mjs` 仍期望 16 份 Skill，实际 17 份 |
| 数据接入 | 64/65 通过；`test/isolation.test.mjs` 方法计数期望 182/230，实际 179/227 |
| query | 150/154 通过；配置校验错误信息、回答类型数量、Skill 清单和方法计数断言不一致 |
| 矿压 | 28/29 通过；`test/delivery.test.ts` 的报告展示引用为空对象 |
| 其余工作区包 | 13 个包的测试通过，包括 query-ui；水害插件另计上述 37 项 |

根 `pnpm test` 因首阶段失败不会继续执行工作区测试，后四行结果由单独递归测试取得。复验时可用 `pnpm -r --no-bail --if-present test` 收集各包结果。

该次复验覆盖静态交付。正式应用前需专业核定保护对象实际间距、采厚/采高、类比保护层系数及试算阈值。动态验收另按本节真实上游步骤执行。

### 顶板水害业务全面重构复验（2026-12-18）

基线为 `709269b`，工作分支 `feature/roof-water-warning-static`。在 Windows、Node 24.15.0、pnpm 10.32.1 上，修改前插件 33/33 项通过。修改后增加 7 项纯业务及数据接入测试，覆盖四类动态指标的评级性质、数据覆盖、零基线、阈值、累计回落、同级选择、历史冲突以及静态公式未覆盖的部分交付。插件 40/40 项通过。

现场四份 CSV 与实施方案数据目录逐文件 SHA-256 一致。水文监测点坐标表中 10 个配置编码、名称及单位核对一致。平台数值点号、矿井、子系统、类型及累计属性沿用已有配置和运行时目录核验。本轮使用合成动态数据完成隔离验证。

对相同现场数据执行重构前后的完整结果比较，以下 SHA-256 一致，覆盖静态阶段、所有 CSV 行与列、面积统计、来源及 v2 图件 JSON（包括全部网格布局、代表点、插值、等级、控制高度、保护余量和危险性指数）。

| 项目 | 重构前后共同 SHA-256 |
| --- | --- |
| `stage` | `85e9b3ba9af23172c0beea0014963801f1bd546d1de09d8e0368ea709d802a4e` |
| `tables` | `4e3d7f615c2cf5eb66bcfa6838ab7b9b47d88c7b87e703fb275330bea09959e3` |
| `summaries` | `b372f6e148d61d778d991cc7f07029ce29dffdae1d642b176241762ff8575cfb` |
| `sources` | `fbd5d8426ca73a50e07a3fdf76eb7e0d355ce520046398778b600a341b61d970` |
| `mapData` | `64d3fc35f171f46aa742398f7ef7c6efd13bbd7dcd14d840f43ba002b56b52bf` |
| 动态夹具（雨量周期待确认） | `5c9573b1effb7134a8cf30a4eb60af47b050d8b976d567366740cf760c49998c` |
| 动态夹具（60 分钟增量） | `36213084b1b88679d9806a9ac76ca5f62dd049275ee1a670d66989d6ca289d52` |

动态夹具使用 `test/fixtures/water-hazard.ts` 中 `roofMonitoringFixture()`、`sampleDay`、`fixtureNow`，分析 `I040206` 的单日历史，分别传入 `rainfallIncrementMinutes` 为 `null` 和 `60`，以与静态验收脚本相同的规范化 JSON 方式计算摘要。

现场静态复验使用源码与构建复制目录各执行一次。13 个富水性样点、18 个煤厚位置、三张图、球状 Kriging（0 格回退）、工作面未分级面积 4,410.29 m²（0.850%）一致。浏览器通过 DSH 公开插槽夹具、实际生产 bundle 和公共分析客户端，在本机 Chrome 验证三图、缩放和复位、指针保护对象及计算结果、CSV 下载、会话切换、单图部分交付及刷新后图件过期。HTTP 回归另校验图件一次领取与归属。制品与任务结果回归使用真实本地存储及模拟服务。

实施资料的待核事项如下。

- 排水规则表使用严格超过的分级区间，后续阈值意义说明对蓝色、红色用了大于等于的描述。沿用已确认的严格超过判据，边界测试已覆盖。正式口径需资料责任方核对。
- 保护对象参考间距、裂采比、类比保护层系数和局部煤厚作为采高的方案 A 仍为试算依据。公式在 3 m 处跳变，适用范围 1～10 m，超出范围保持未分级。400 m 示例的 75.7 m 为显示值相减，计算依旧使用全精度。
- 现有资料未核定雨量历史增量周期及持续性，也未给出静态与动态综合预警判据。生产雨量周期保留待确认，综合预警状态为未执行。真实管控平台与模型会话验收需具备现场连接及授权。

本轮工程检查结果如下。

| 命令 | 结果 |
| --- | --- |
| `pnpm --filter @coal/water-hazard-assessment test` | 40/40 通过 |
| `pnpm --filter @coal/water-hazard-assessment build` | 通过 |
| `pnpm --filter @coal/water-hazard-assessment test:browser` | 本地夹具启动成功，Chrome 实际交互通过 |
| 两条 `verify-site-static.ts` | 源码与交付副本通过，完整摘要一致 |
| `pnpm typecheck` | 通过 |
| `pnpm build`（隔离环境变量见上文） | 通过，生产清单已构建 |
| `node scripts/check-structure.mjs` | 通过 |
| `pnpm test` | 24/25 通过，既有 Skill 数量断言 17 与 16 不符 |
| `pnpm -r --no-bail --if-present test` | 14 个工作区通过，3 个工作区既有失败与基线逐项一致 |

递归测试中数据接入 64/65、query 150/154、矿压 28/29，失败项与前述 2026-12-17 复验记录一致，本次修改全部集中在水害插件。构建采用隔离同步配置，正式部署与真实上游验收待授权执行。

### 顶板水害五文件业务重构复验（2026-12-18）

基于 `feature/roof-water-warning-static` 分支上的十二文件实现继续重构，开始时现有 40 项插件测试全部通过。完成后业务目录保留五个 TypeScript 文件及原 `data/`，前端绘制和会话交互归入已有 `src/client.ts`。静态三图的计算步骤、动态评估的四类指标和 DSH 制品交付均已集中到对应业务文件；综合指标在分项结果保存及来源授权后评估，状态仍为「未执行」。测试保留原有 40 项并补充综合状态与结构化评级性质断言。

| 验证项 | 本次结果 |
| --- | --- |
| `pnpm --filter @coal/water-hazard-assessment test` | 40/40 通过 |
| `pnpm typecheck` | 通过 |
| `pnpm build`（隔离构建） | 通过，生产清单已构建 |
| `node scripts/check-structure.mjs` | 通过 |
| 源码及构建 CSV 两次 `verify-site-static.ts` | 五项完整 SHA-256 与上节基线一致 |
| 两种降雨增量周期的动态夹具 | 原阶段状态、时段、评级数与完整表格的 SHA-256 与上节基线一致，另保留内部逐点逐日结构化评级 |
| Chrome 浏览器夹具 | 三图和单富水性图、缩放及复位、危险性图指针保护对象明细、CSV 下载、会话切换、刷新后的图件过期均正常 |
| `pnpm test` | 24/25 通过，既有 Skill 计数断言仍失败（实际 17、期望 16） |
| `pnpm -r --no-bail --if-present test` | 14 个工作区通过；数据接入 64/65、query 150/154、矿压 28/29，和上节既有失败一致 |

现场静态数据复验仍为 13 个富水性样点、18 个煤厚位置和三张图，球状 Kriging 0 格回退；工作面未分级面积 4,410.29 m²，占 0.850%。静态计算使用本地现场 CSV，动态数据使用合成夹具。正式静动态综合判据、真实管控平台与真实模型会话仍需现场确认和验收。

### 顶板水害缺数说明与不可进行契约复验（2026-12-24）

背景：会话 `9f49ab6b-67bb-4568-a8a9-4c467c566d22` 中，用户对红柳煤矿当前工作面 `210601` 询问顶板水害预警。由于该工作面未登记在 `mines.yaml` 的 `workfaces` 中，工具连续 6 次以抛出 `Error` 返回异常回执（其中 `mine: "10001"` 因解析器不匹配 `platformUnitId` 误报矿井未配置），模型随后换参重试并调用十余个无关平台接口拼凑结论，耗时约 70 秒、20 个步骤。

本次修复将「业务上无法评估」与「工具异常」分离：目标解析支持 `platformUnitId`，业务不可评估统一返回结构化 `explanation`（总体说明 + 具体缺数原因），缺口原因由结构化 `gaps` 白名单映射生成，不含内部目录键、文件名、接口路径或点号。

环境为 Windows、Node 24.15.0、pnpm 10.32.1，在独立 worktree 分支 `water-hazard-assessment-dev`（基线 `20d0896`）验证：

| 验证项 | 结果 |
| --- | --- |
| `pnpm --filter @coal/water-hazard-assessment test` | 48/48 通过（原 45 项 + 新增 3 项不可进行与内部细节屏蔽回归，原跨矿异常断言改为断言结构化结果） |
| 根 `pnpm build`（隔离） | 通过；设置 `COAL_SKIP_APP_SYNC=1`、`COAL_SKIP_DEPLOY_SYNC=1` 并将 `DSH_ROOT` 指向临时目录，未同步任何现有应用副本、部署配置或运行实例 |
| `pnpm typecheck` | 通过（工作区公共包构建后执行） |
| `node scripts/check-structure.mjs` | 通过 |
| 源码与 `dist` 两次 `verify-site-static.ts` | 13 个富水性样点、18 个煤厚位置、三张图及 4,410.29 m²（0.850%）未分级面积一致；`stage`、`summaries`、`mapData` 的 SHA-256 与前序记录一致，`tables`、`sources` 计算代码未改动 |
| 根 `pnpm test` | 41/43 通过，2 项既有失败在 `test/windows-configure.test.mjs`（夹具建表 `resources` 缺 `kind` 列，脚本查询该列报 `no such column: kind`），与水害插件无关 |
| `pnpm -r --if-present --no-bail test` | 水害插件、query（156/156）、control-platform-access、gas、gis、page-nav 等通过；既有无关失败为 `dsh-rpc`（Windows 文件权限位 `438 !== 384`）、`a2ui`/`coalqa`（React 模块互操作与源码断言）、`knowledgebase` 仅在被显式设置 `COAL_SKIP_DEPLOY_SYNC=1` 时失败（不设置该变量单独运行 23/23 通过） |

本轮未修改 `mines.yaml` 去补登特定工作面，未修改前端 `client.ts`（不可进行时 `coalWaterHazard` meta 缺省，原逻辑自动不渲染图件），未连接真实上游或真实模型会话验收，未部署到现有服务器。
