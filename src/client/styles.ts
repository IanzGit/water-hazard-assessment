// 样式作用于水害插件的内容区、聊天图件和独立报告。
export const styles = /* css */ `
.wh {
  --ink: #202832;
  --muted: #5c6673;
  --line: #e0e4e9;
  --light: #f6f7f9;
  --blue: #0065ed;
  color: var(--ink);
  font: 13px/1.5 "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
  text-align: left;
}
.wh, .wh *, .wh *::before, .wh *::after { box-sizing: border-box; }
.wh [hidden] { display: none !important; }
.wh h2, .wh h3, .wh h4, .wh p, .wh figure { margin: 0; }
.wh h2 { font-size: 18px; font-weight: 650; }
.wh h3 { font-size: 15px; font-weight: 650; }
.wh h4 { font-size: 13px; font-weight: 650; }
.wh small { color: var(--muted); font-size: 12px; }
.wh .muted { color: var(--muted); }
.wh .err { color: #a32128; }
.wh.workspace {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: #fff;
}
.wh .workspaceHome, .wh .resultPage, .wh .overview {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.wh .session { padding: 7px 14px; background: var(--light); }
.wh .pageBar {
  flex: none;
  min-height: 57px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--line);
  background: #fff;
}
.wh .row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; }
.wh button, .wh select, .wh input {
  font: inherit;
  color: inherit;
  max-width: 100%;
  min-height: 29px;
  padding: 3px 9px;
  border: 1px solid #cfd6de;
  border-radius: 3px;
  background: #fff;
}
.wh button { cursor: pointer; white-space: nowrap; }
.wh button:hover:not(:disabled) { background: #f2f5f9; }
.wh button:focus-visible, .wh input:focus-visible, .wh select:focus-visible, .wh summary:focus-visible {
  outline: 2px solid var(--blue);
  outline-offset: 2px;
}
.wh button:disabled, .wh select:disabled { opacity: .55; cursor: default; }
.wh .primary, .wh .primary:hover:not(:disabled) { color: #fff; border-color: var(--blue); background: var(--blue); }
.wh .primary:hover:not(:disabled) { filter: brightness(.94); }
.wh .link { color: #0058c9; background: transparent; border-color: transparent; padding: 0 4px; min-height: 24px; }
.wh .notice { flex: none; padding: 5px 12px; background: var(--light); overflow-wrap: anywhere; }
.wh .workspaceHome > p { padding: 12px; }
.wh .homeGrid {
  display: grid;
  grid-template-columns: minmax(215px, 1fr) minmax(315px, 2fr) minmax(210px, 1fr);
  flex: 1;
  min-height: 0;
  gap: 8px;
  padding: 8px;
  overflow: auto hidden;
}
.wh .staticColumn, .wh .monitorColumn { display: grid; min-width: 0; min-height: 0; gap: 8px; }
.wh .staticColumn { grid-template-rows: minmax(0, 1fr) minmax(0, .84fr) minmax(0, 1.25fr); }
.wh .monitorColumn { grid-template-rows: minmax(0, 1fr) minmax(145px, .43fr); }
.wh .panel {
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line);
  border-radius: 3px;
  background: #fff;
  overflow: hidden;
}
.wh .sectionTitle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 7px;
  padding: 5px 9px;
  min-height: 36px;
  flex: none;
  border-bottom: 1px solid var(--line);
}
.wh .sectionTitle > span { color: var(--muted); }
.wh .parameters { display: grid; grid-template-columns: 1fr 1fr; background: #fafbfc; border-bottom: 1px solid var(--line); }
.wh .parameters > div { padding: 6px 7px; display: flex; flex-wrap: wrap; gap: 1px 6px; justify-content: space-between; }
.wh .parameters > div + div { border-left: 1px solid var(--line); }
.wh .scroll { overflow: auto; min-height: 0; }
.wh table { width: 100%; border-spacing: 0; text-align: left; font-size: 13px; }
.wh th, .wh td { padding: 5px 8px; border-bottom: 1px solid var(--line); vertical-align: middle; overflow-wrap: anywhere; }
.wh th { background: #f5f6f8; font-weight: 400; }
.wh .scroll thead th { position: sticky; top: 0; z-index: 1; }
.wh tbody tr:last-child td { border-bottom: 0; }
.wh td .link { padding: 0; min-height: 22px; white-space: normal; text-align: left; }
.wh .staticColumn tbody tr[data-clickable], .wh .gradeTable tbody tr { cursor: pointer; }
.wh .staticColumn tbody tr[data-clickable]:hover, .wh .gradeTable tbody tr:hover { background: #f3f7fd; }
.wh .monitorColumn td:nth-child(3) { font-variant-numeric: tabular-nums; }
.wh .empty { color: var(--muted); padding: 8px 9px; overflow-wrap: anywhere; }
.wh .viewport, .wh .roofViewport { position: relative; min-height: 0; background: #f8fafc; }
.wh .viewport { flex: 1; overflow: hidden; }
.wh .geo, .wh .roofViewport canvas { display: block; width: 100%; height: 100%; }
.wh .geo, .wh .interactive canvas { cursor: grab; touch-action: none; }
.wh .geo:active, .wh .interactive canvas:active { cursor: grabbing; }
.wh .geo [data-point], .wh .geo [data-cluster], .wh .geo [data-face] { cursor: pointer; }
.wh .mapCommand {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 1;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
}
.wh .mapCommand button {
  min-height: 25px;
  padding: 2px 8px;
  font-size: 12px;
  line-height: 19px;
  border-color: #d4dee7;
  color: #354858;
  background: #fff;
  box-shadow: 0 1px 2px #22394c0a;
}
.wh .mapCommand button:hover:not(:disabled), .wh .mapCommand button[aria-pressed=true] {
  color: #0b61c0;
  border-color: #9bbedd;
  background: #edf5ff;
}
.wh .legend {
  display: flex;
  flex: none;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  padding: 6px 8px;
  font-size: 12px;
  color: #435465;
  border-top: 1px solid var(--line);
  background: #fff;
}
.wh .legend span, .wh .legendToggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.wh .legendToggle {
  border: 0;
  padding: 0 2px;
  min-height: 20px;
  background: transparent;
  color: #435465;
  font-size: 12px;
  border-radius: 2px;
}
.wh .legendToggle:hover:not(:disabled) { background: #f0f5fa; color: #174b89; }
.wh .legendToggle[aria-pressed=false] { opacity: .42; text-decoration: line-through; }
.wh .mapKey {
  display: inline-block;
  width: 11px;
  height: 11px;
  flex: none;
  border-radius: 1px;
  background: var(--key);
  border: 1px solid #58778930;
  print-color-adjust: exact;
  -webkit-print-color-adjust: exact;
}
.wh .mapKey.boundary { background: transparent; border: 2px solid var(--key); }
.wh .mapKey.line { width: 15px; height: 2px; border: 0; border-radius: 1px; }
.wh .mapKey.circle { width: 8px; height: 8px; border-radius: 50%; border: 0; }
.wh .mapKey.hollow { width: 8px; height: 8px; border-radius: 50%; background: #fff; border: 1.5px solid var(--key); }
.wh .mapKey.diamond { width: 8px; height: 8px; border: 0; transform: rotate(45deg); margin: 0 2px; }
.wh .mapKey.hatch {
  border: 1px solid #bec8d2;
  background: repeating-linear-gradient(135deg, #e5e9ee 0 3px, #bac5d1 3px 4px, #e5e9ee 4px 6px);
}
.wh .historyControls { padding: 5px 8px; border-bottom: 1px solid var(--line); }
.wh .historyControls small { display: block; margin-top: 3px; overflow-wrap: anywhere; }
.wh .historyDates { display: grid; gap: 4px; margin-top: 5px; }
.wh .historyDates input { width: 100%; }
.wh .historyCharts { flex: 1; }
.wh .historyChart { min-height: 105px; padding: 4px 8px 6px; border-bottom: 1px solid var(--line); }
.wh .historyChart:last-child { border-bottom: 0; }
.wh .historyChart .sectionTitle { border: 0; min-height: 22px; padding: 0; }
.wh .historyChart small { display: block; }
.wh .historyChart select { min-height: 24px; padding: 0 4px; }
.wh .historyChart .empty { padding: 10px 0; }
.wh .rawChart { position: relative; min-width: 0; }
.wh .rawChart svg { display: block; width: 100%; height: auto; overflow: visible; }
.wh .rawChart text { font-size: 9px; fill: var(--muted); }
.wh .chartTime { font-variant-numeric: tabular-nums; }
.wh .chartAxes { fill: none; stroke: #d4dbe4; }
.wh .chartTrace { fill: none; stroke: #1672d4; stroke-linecap: round; stroke-linejoin: round; }
.wh .chartCursor { fill: none; stroke: #68788b; stroke-dasharray: 3 2; }
.wh .chartTooltip {
  position: absolute; z-index: 2; bottom: 22px; right: 0; pointer-events: none;
  border: 1px solid #bec9d7; background: #fff; padding: 3px 6px; font-size: 12px;
}
.wh .dataNotice { flex: none; padding: 3px 10px; color: var(--muted); background: var(--light); }
.wh .dataNotice div { max-height: 65px; overflow: auto; }

.wh .tabs { display: flex; gap: 2px; min-width: 0; }
.wh .tabs button { border: 0; border-radius: 0; border-bottom: 2px solid transparent; }
.wh .tabs button[aria-pressed=true] { color: #005acb; font-weight: 650; border-bottom-color: var(--blue); }
.wh .overview { gap: 8px; padding: 8px; }
.wh .summary { flex: none; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); border: 1px solid var(--line); border-radius: 3px; }
.wh .summary > * { position: relative; min-width: 0; padding: 8px 12px; text-align: left; }
.wh .summary > :not(:first-child) { border-left: 1px solid var(--line); }
.wh .summary button { border-top: 0; border-right: 0; border-bottom: 0; border-radius: 0; padding-right: 25px; white-space: normal; }
.wh .summary small { display: block; margin-bottom: 2px; }
.wh .summary strong { font-size: 19px; }
.wh .summary b { font-size: 14px; }
.wh .chevron { color: #6b7685; }
.wh .summary .chevron { position: absolute; right: 9px; top: 50%; transform: translateY(-50%); }
.wh .responseMeasures { flex: none; border: 1px solid var(--line); padding: 7px 10px; min-width: 0; overflow-wrap: anywhere; }
.wh .responseMeasures p { margin: 0; }
.wh .responseAlert + p, .wh .responseAlert + .responseColumns { margin-top: 5px; }
.wh .responseColumns { margin: 0; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.wh .responseColumns > div { min-width: 0; padding-right: 10px; }
.wh .responseColumns > div + div { border-left: 1px solid var(--line); padding: 0 0 0 10px; }
.wh .responseColumns dt { font-weight: 650; }
.wh .responseColumns dd { margin: 2px 0 0; }
.wh .responseAlert { border-left: 2px solid #ad4600; padding-left: 6px; }
.wh .responseAlert span + span { margin-left: 8px; }
.wh .resultGrid {
  flex: 1; display: grid; grid-template-columns: minmax(315px, 57fr) minmax(230px, 43fr);
  grid-template-rows: minmax(0, 1fr); min-height: 0; gap: 8px; overflow: auto hidden;
}
.wh .mapTabs { border-bottom: 1px solid var(--line); flex: none; padding: 0 6px; }
.wh .mapTabs button { min-height: 35px; }
.wh .roofFigure { min-width: 0; margin: 0; }
.wh .roofFigure figcaption { font-weight: 650; text-align: center; padding: 5px; }
.wh .roofViewport { aspect-ratio: 16 / 9; overflow: hidden; }
.wh .roofViewport img { display: block; width: 100%; height: auto; }
.wh .interactive { flex: 1; display: flex; flex-direction: column; min-height: 0; }
.wh .interactive .roofViewport { aspect-ratio: auto; flex: 1; }
.wh .resultTables { display: flex; flex-direction: column; gap: 8px; }
/* 两个面板分配剩余高度，表格行高随内容。 */
.wh .resultTables > .panel { flex: 1 0 auto; }
.wh .resultTables .gradeTable { table-layout: fixed; }
.wh .gradeTable th { width: 50%; }
.wh .gradeTable td { position: relative; }
.wh .gradeTable td:last-child { padding-right: 20px; }
.wh .gradeTable .chevron { position: absolute; right: 9px; top: 50%; transform: translateY(-50%); }
.wh .gradeReason { overflow: hidden; text-overflow: ellipsis; display: block; white-space: nowrap; max-width: 17em; }
.wh .assessmentNote { padding: 0 4px; color: var(--muted); font-size: 12px; }
.wh .risk0, .wh .zone1, .wh .zone2 { color: #216339; }
.wh .risk1 { color: #075ab6; }
.wh .risk2, .wh .zone3 { color: #816000; }
.wh .risk3, .wh .zone4 { color: #ad4600; }
.wh .risk4, .wh .zone5 { color: #b71924; }

.wh .dialog {
  color: var(--ink);
  font: inherit;
  padding: 0;
  max-width: calc(100% - 24px);
  max-height: min(84vh, 760px);
  border: 1px solid #bfc8d3;
  border-radius: 4px;
  width: 780px;
  background: #fff;
  overflow: hidden;
}
.wh .dialog::backdrop { background: #18233466; }
.wh .dialog > section { display: flex; flex-direction: column; max-height: min(84vh, 760px); }
.wh .dialog .sectionTitle { padding: 8px 12px; }
.wh .dialogContent { overflow: auto; min-height: 0; padding: 10px 12px 14px; overflow-wrap: anywhere; }
.wh .dialogContent p, .wh .dialogContent h4 { margin: 0 0 7px; }
.wh .dialogContent h4 { margin-top: 12px; }
.wh .dialogContent dl { display: grid; grid-template-columns: minmax(100px, 1fr) 3fr; gap: 6px 10px; margin: 0; }
.wh .dialogContent dt { color: var(--muted); }
.wh .dialogContent dd { margin: 0; }
.wh .stationChoices { display: flex; flex-direction: column; gap: 5px; align-items: start; }
.wh .historyReadings { max-height: 275px; margin: 6px 0; }
.wh .ruleTableScroll { overflow: auto; margin: 7px 0 12px; border: 1px solid var(--line); }
.wh .ruleMatrix td, .wh .ruleMatrix th { text-align: center; border-right: 1px solid var(--line); }
.wh .ruleMatrix td.risk0, .wh .ruleMatrix td.zone1 { background: #edf6ef; }
.wh .ruleMatrix td.risk1 { background: #eaf3ff; }
.wh .ruleMatrix td.zone2 { background: #f0f7e8; }
.wh .ruleMatrix td.risk2, .wh .ruleMatrix td.zone3 { background: #fff8dc; }
.wh .ruleMatrix td.risk3, .wh .ruleMatrix td.zone4 { background: #fff0e3; }
.wh .ruleMatrix td.risk4, .wh .ruleMatrix td.zone5 { background: #fdecef; }
.wh .matchedRow > td, .wh .matchedAxis { background: #e7f0ff; font-weight: 650; }
.wh .matchedCell { outline: 2px solid var(--blue); outline-offset: -2px; font-weight: 750; }

.wh .reportScroll { flex: 1; min-height: 0; overflow: auto; background: var(--light); padding: 12px; }
.wh .paper {
  max-width: 960px; margin: 0 auto; padding: 23px clamp(14px, 4%, 36px);
  border: 1px solid var(--line); background: #fff; overflow-wrap: anywhere;
}
.wh .paper > h2, .wh .reportMeta { text-align: center; }
.wh .reportMeta, .wh .paper p { margin: 6px 0 9px; }
.wh .reportMeta { color: var(--muted); }
.wh .paper > h3 { margin: 19px 0 9px; padding-bottom: 4px; border-bottom: 1px solid var(--line); font-size: 16px; }
.wh .paper h4 { margin: 12px 0 4px; display: flex; align-items: center; justify-content: space-between; font-size: 14px; }
.wh .paper .gradeTable { border: 1px solid var(--line); }
.wh .paper .roofFigure { max-width: 720px; margin: 8px auto 14px; border: 1px solid var(--line); }
.wh .paper .roofFigure .legend { justify-content: center; }
.wh.standalone { padding: 14px; background: var(--light); }

@media (max-width: 850px) {
  .wh .pageBar { padding: 7px 9px; }
  .wh .homeGrid { grid-template-columns: minmax(170px, 1fr) minmax(250px, 2fr) minmax(175px, 1fr); }
  .wh .summary > * { padding: 6px 8px; }
  .wh .summary button { padding-right: 14px; }
  .wh .summary .chevron { right: 4px; }
}
`

// 只写入导出的报告和打印 iframe。
export const REPORT_PRINT_STYLES = /* css */ `
@page { size: A4; margin: 13mm; }
@media print {
  .wh.standalone { padding: 0; background: #fff; }
  .wh .paper { border: 0; padding: 0; max-width: none; }
  .wh .paper h2, .wh .paper h3, .wh .paper h4 { break-after: avoid; }
  .wh .paper table, .wh .paper figure, .wh .paper .summary, .wh .reportSection:has(figure) { break-inside: avoid; }
  .wh .paper .roofFigure { max-width: 168mm; }
  .wh .paper .gradeTable button, .wh .paper .summary button { color: inherit; pointer-events: none; }
  .wh .paper .mapCommand, .wh .paper h4 button, .wh .paper .chevron, .wh dialog { display: none !important; }
  .wh .paper { print-color-adjust: exact; -webkit-print-color-adjust: exact; }
}
`
