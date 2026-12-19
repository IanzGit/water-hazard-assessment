# 水害评估

在 DSH 调用 `analyze_roof_water_warning`，按矿井和工作面选择对象。插件交付可用的静态图、详细 CSV、动态监测和综合预警状态。操作口径见 [水害评估 Skill](skills/water-hazard-assessment-guide/SKILL.md)。

```json
{"mine":"hongliu","workface":"I040206","static_only":true}
```

`mine` 可填矿井 ID、名称或别名，优先用 ID。省略时，工作面须能在本部署的可用矿井中唯一定位；多矿同号时提示指定矿井。`static_only` 可省略；动态评估使用目标工作面配置的测点。`start_time` 和 `end_time` 成对提供，按北京时间自然日含首尾；省略两项时分析当天至执行时刻。

## 代码结构

```text
mines.yaml                       矿井、工作面、测点及判据的现场目录
src/
├── index.ts、agent.ts、host.ts
├── client.ts                     DSH 插槽、图件绘制、缩放及指针交互
├── tools/analyze-roof-water-warning.ts
└── services/roof-water-warning/
    ├── index.ts                    总入口、各阶段编排、制品、图件 v2 及 DSH 任务结果
    ├── config.ts                   公共公式常数、类型和数据动作
    ├── mine-catalog.ts             目录校验与分析对象解析
    ├── static-assessment.ts        CSV、几何网格、插值、静态三图与计算明细
    ├── dynamic-assessment.ts       平台取数、四类监测判定与逐日明细
    ├── comprehensive-assessment.ts 静态与动态指标综合研判
    └── data/                      四份静态 CSV 的默认维护目录
```

阅读业务时从 [总入口](src/services/roof-water-warning/index.ts) 的 `analyzeRoofWaterWarning` 开始。它核验授权和可信会话，启动静态和动态评估，保存完整分项制品，使用实际可交付的分项结果进行综合评估，汇总状态并交付图件与 DSH 任务结果。

| 阅读或修改的业务 | 对应实现 |
| --- | --- |
| 现场信息、测点、公式参数、权重及分级判据 | [mines.yaml](mines.yaml) |
| 静态三图及面积统计 | [static-assessment.ts](src/services/roof-water-warning/static-assessment.ts) 的 `analyzeStaticRisk` |
| 四类动态监测从获取数据到预警等级 | [dynamic-assessment.ts](src/services/roof-water-warning/dynamic-assessment.ts) 的 `analyzeDynamicWarnings` 及各指标分析函数 |
| 静动态综合规则 | [comprehensive-assessment.ts](src/services/roof-water-warning/comprehensive-assessment.ts) 的 `assessComprehensiveWarning` |
| 完整制品、图件传输、任务结果、展示 | [index.ts](src/services/roof-water-warning/index.ts) 与 [client.ts](src/client.ts) |

静态入口顺序完成 CSV 读取及核验、富水性模型和矿区分区、工作面进尺与煤厚换算、导水裂隙带几何校核、同格危险性叠加及面积统计。保留 CSV 解析、几何裁剪、插值和独立公式供重复使用和数值验证。同一入口也可接收已解析的静态业务数据用于离线测试。

动态评估按日查询历史数据，使用标记完整的响应行并校验测点与采样时间。`analyzeRainfall`、`analyzeInflow`、`analyzeDrainage`、`analyzeBoreholeWaterLevel` 在各自业务中执行相关取数及计算，日评级公式可以离开 DSH 验证。长观孔共享批量请求，按测点保存各自的历史、评级和覆盖情况。综合评估使用结构化分项结果。现行综合判据待确认，交付状态维持「未执行」。

插件入口原有 `RoofMetric`、`SensorBinding` 类型名保留为 `MonitoringMetric` 和 `MonitoringPointConfig` 的兼容导出。图件的简短字段在交付边界序列化，核心计算使用明确的物理量、保护对象身份、资料覆盖面积和分级面积。动态日判定使用 `rated`、`candidate`、`minimum`、`unavailable` 四种状态，单独记录覆盖完整性与是否全窗获评，同级按后一个有计算值的结果保留其判定性质。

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
$env:COAL_SKIP_DEPLOY_SYNC = '1'
$env:DSH_ROOT = Join-Path $env:TEMP 'coal-roof-isolated-no-deployment'
pnpm build
node scripts/check-structure.mjs
```

实数验收脚本不传目录时读取插件内 `data/`；传入 `dist/static-data/` 可核验交付副本。脚本逐项核对 I040206 的 18 个位置、公式资料中 4 个示例的显示值及三图覆盖，并输出完整结果的规范化 JSON SHA-256（排序对象字段，保留数组顺序与计算精度）。实施方案中 400 m 的第四系余量 75.7 m 由一位小数显示值相减，计算明细保留全精度 75.618 m，分级使用全精度。浏览器夹具使用合成 CSV 和实际构建客户端，可检查三图、仅富水性图、缩放、指针、CSV 下载、切换会话和刷新。

真实上游只读验收使用 `pnpm exec tsx plugins/water-hazard-assessment/test/live-control-platform.ts`。在受限环境中提供 `UPSTREAM_BASE`、`WATER_HAZARD_ACCEPTANCE_START` 和 `WATER_HAZARD_ACCEPTANCE_END`，用 `WATER_HAZARD_ACCEPTANCE_MINE`、`WATER_HAZARD_ACCEPTANCE_FACE` 指定对象；工作面默认 `I040206`，跨矿同号时必填矿井。可用 `WATER_HAZARD_MINE_CATALOG_FILE` 指定现场目录。选取有足够历史基线的时段；红柳长观孔需起始日前 30 天。脚本输出点位状态、评级覆盖和请求次数，零个有效评级时返回失败状态。现场复核分为平台点号、历史完整性、样本计算和 DSH 授权制品四项。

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
