// 仅作用于本插件的主区和导出文档。
export const styles = /* css */ `
.wh.workspace {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.wh .workspaceHome,
.wh .resultPage {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.wh .workspaceHome { overflow: auto; }
.wh .workspaceHome .panel { min-height: 0; overflow: auto; }
.wh .resultGrid, .wh .reportScroll { min-height: 0; overflow: auto; }
.wh .workspaceHome header, .wh .resultPage header { flex: none; }
.wh .reportScroll { flex: 1; }
.wh {
  --blue: #1269b8;
  --ink: #19334b;
  --line: #e0e8ef;
  --soft: #657d91;
  background: #f3f6fa;
  color: var(--ink);
  box-sizing: border-box;
  padding: 22px;
  overflow: auto;
  height: 100%;
  width: 100%;
  min-height: 0;
  font:
    14px/1.55 'Microsoft YaHei',
    system-ui,
    sans-serif;
  font-variant-numeric: tabular-nums;
  container-type: inline-size;
}
.wh * {
  box-sizing: border-box;
}
.wh [hidden] {
  display: none !important;
}
.wh h2,
.wh h3,
.wh p {
  margin: 0;
}
.wh h2 {
  font-size: 22px;
  letter-spacing: 0.03em;
  font-weight: 650;
}
.wh h3,
.wh .row,
.wh header,
.wh .sectionTitle,
.wh button,
.wh .hint {
  display: flex;
  align-items: center;
  gap: 8px;
}
.wh h3 {
  font-size: 16px;
  line-height: 28px;
  color: var(--ink);
  font-weight: 650;
}
.wh h3 svg,
.wh .symbol {
  color: var(--blue);
}
.wh p {
  margin: 10px 0;
  overflow-wrap: anywhere;
}
.wh small,
.wh .muted,
.wh .hint {
  display: block;
  color: var(--soft);
  font-size: 12px;
}
.wh .hint {
  display: flex;
  margin: 8px 0 16px;
  justify-content: space-between;
  flex-wrap: wrap;
}
.wh .hint span {
  margin-left: auto;
}
.wh button,
.wh select,
.wh input {
  margin: 0;
  background: white;
  color: var(--ink);
  border: 1px solid #d3dfea;
  border-radius: 7px;
  cursor: pointer;
  justify-content: center;
  font: inherit;
  font-size: 13px;
  padding: 7px 12px;
  min-height: 34px;
  max-width: 100%;
}
.wh button svg {
  flex: none;
}
.wh button:hover:not(:disabled),
.wh .options button[aria-pressed='true'],
.wh .actions button[aria-pressed='true'] {
  color: var(--blue);
  background: #eaf4ff;
  border-color: #bcd9ef;
}
.wh button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}
.wh button.primary {
  background: var(--blue);
  border-color: var(--blue);
  color: white;
  font-weight: 600;
}
.wh button.primary:hover:not(:disabled) {
  background: #075492;
  color: white;
}
.wh button.link {
  padding: 4px;
  border: none;
  background: transparent;
  color: var(--blue);
}
.wh .row,
.wh header {
  flex-wrap: wrap;
}
.wh header,
.wh .sectionTitle {
  justify-content: space-between;
}
.wh .sectionTitle {
  margin-bottom: 8px;
}
.wh .session {
  justify-content: flex-end;
  margin-bottom: 12px;
}
.wh .session select {
  max-width: 270px;
}
.wh .actions select {
  min-width: 150px;
}
.wh .actions .primary {
  padding: 9px 18px;
}
.wh .panel,
.wh article {
  background: white;
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 18px;
  min-width: 0;
  box-shadow: 0 2px 5px #17375204;
}
/* 首页与井田地图 */
.wh .layout {
  display: grid;
  grid-template-columns: minmax(226px, 23%) minmax(320px, 1fr) minmax(
      230px,
      23%
    );
  gap: 14px;
  flex: 1;
  min-height: 0;
  grid-template-rows: minmax(0, 1fr);
}
.wh .static,
.wh .monitor,
.wh .map {
  display: flex;
  flex-direction: column;
}
.wh .item,
.wh .sensor,
.wh .coal {
  border: none;
  border-radius: 0;
  width: 100%;
  text-align: left;
  justify-content: space-between;
  padding: 14px 0;
  border-bottom: 1px solid var(--line);
  flex: 1;
}
.wh .item > span:first-child,
.wh .sensor > span:nth-child(2) {
  flex: 1;
}
.wh .item > svg,
.wh .sensor > svg {
  color: #8096a7;
}
.wh .coal {
  display: block;
  flex: none;
  min-height: fit-content;
  padding: 14px;
  margin: 16px 0 6px;
  border: 0;
  border-radius: 9px;
  background: #f2f7fc;
}
.wh .coal strong {
  display: block;
  margin-bottom: 3px;
}
.wh .times {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  font-size: 12px;
  color: var(--soft);
}
.wh .trend > svg {
  width: 100%;
  height: 175px;
  display: block;
  margin: 10px 0;
}
.wh .coal .trend > svg {
  height: 78px;
}
.wh .sensor {
  gap: 12px;
}
.wh .sensor strong {
  display: block;
  font-size: 20px;
  line-height: 1.7;
}
.wh .sensor em {
  font-size: 12px;
  font-style: normal;
  color: var(--soft);
  font-weight: 400;
}
.wh .symbol {
  padding: 8px;
  display: flex;
  background: #eaf4ff;
  border-radius: 10px;
}
.wh .sensor:nth-of-type(even) .symbol {
  background: #e9f7f4;
  color: #107f78;
}
.wh .all {
  margin-top: 16px;
  color: var(--blue);
}
.wh .viewport {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background-color: #f5fafb;
  background-image:
    linear-gradient(#bdd3df42 1px, transparent 1px),
    linear-gradient(90deg, #bdd3df42 1px, transparent 1px);
  background-size: 28px 28px;
  border: 1px solid #e2edf1;
  border-radius: 8px;
}
.wh .geo {
  width: 100%;
  height: 100%;
  position: absolute;
  inset: 0;
  cursor: grab;
  touch-action: none;
}
.wh .geo:active {
  cursor: grabbing;
}
.wh [data-face],
.wh [data-point] {
  cursor: pointer;
}
.wh polygon[data-face]:hover {
  fill: #8cc3ef;
}
.wh [data-point]:hover {
  fill: #013e46;
}
.wh .zoom,
.wh .north,
.wh .mapLabel {
  position: absolute;
}
.wh .zoom {
  right: 10px;
  bottom: 10px;
  display: grid;
  gap: 4px;
}
.wh .zoom button {
  width: 32px;
  padding: 0;
  font-size: 18px;
}
.wh .north {
  top: 12px;
  right: 16px;
  text-align: center;
  font-size: 13px;
  font-weight: bold;
}
.wh .mapLabel {
  left: 12px;
  bottom: 12px;
  color: #135492;
  background: #fffffff0;
  padding: 6px 11px;
  border: 1px solid #d8e8f2;
  border-radius: 6px;
  font-weight: 600;
  font-size: 12px;
}
.wh .legend {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  padding-top: 8px;
}
.wh .legend button {
  border: none;
  font-size: 12px;
  padding: 4px;
}
.wh .legend button[aria-pressed='false'] {
  opacity: 0.45;
  text-decoration: line-through;
}
.wh .legend i {
  display: block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  background: #719dc2;
}
.wh .legend .areas {
  background: #51bce0;
}
.wh .legend .holes {
  background: #99703c;
  border-radius: 50%;
}
.wh .legend .stations {
  background: #046d6c;
  border-radius: 50%;
}
/* 资料和测点详情弹窗 */
.wh dialog {
  width: min(660px, 98vw);
  height: 100dvh;
  max-height: none;
  margin: 0 0 0 auto;
  border: 0;
  padding: 0;
  background: white;
  color: var(--ink);
  box-shadow: -6px 0 32px #1234;
}
.wh dialog::backdrop {
  background: #102c4650;
}
.wh .drawer {
  overflow-wrap: anywhere;
  padding: 22px;
  min-height: 100%;
}
.wh .drawer .sectionTitle {
  margin-bottom: 20px;
}
.wh .drawer td {
  max-width: 350px;
  overflow-wrap: anywhere;
}
.wh .scroll {
  overflow: auto;
  max-width: 100%;
}
.wh table {
  border-collapse: collapse;
  width: 100%;
  font-size: 13px;
  text-align: left;
}
.wh th,
.wh td {
  padding: 10px 8px;
  border-bottom: 1px solid var(--line);
  text-align: left;
}
.wh th {
  font-size: 12px;
  font-weight: 600;
  color: #476379;
  background: #f3f7fb;
  white-space: nowrap;
}
.wh .pages,
.wh .outputs {
  justify-content: flex-end;
  margin: 12px 0;
}
.wh .options {
  margin: 14px 0;
}
.wh .options button {
  font-size: 12px;
  padding: 5px 10px;
}
.wh .err,
.wh .notice {
  background: #fff5df;
  color: #8d4c09;
  padding: 9px 14px;
  margin: 10px 0;
  border-radius: 7px;
}
.wh .notice {
  background: #e4f2ff;
  color: #125d91;
}
/* 研判概览 */
.wh .overview {
  margin: 16px 0;
}
.wh .summary {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 10px;
  margin: 8px 0 14px;
}
.wh .summary b {
  display: block;
  font-size: 17px;
  margin-top: 4px;
}
.wh .risk1 {
  color: #1466be;
}
.wh .risk2 {
  color: #987500;
}
.wh .risk3 {
  color: #b64f0c;
}
.wh .risk4 {
  color: #c73435;
}
.wh .resultGrid {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);
  gap: 14px;
}
.wh figure {
  max-width: 540px;
  padding: 12px 0;
  margin: auto !important;
}
.wh figure img {
  max-width: 100%;
}
.wh .resultGrid figure {
  max-width: 420px;
}
.wh details {
  border-top: 1px solid var(--line);
  padding: 12px 0;
  margin-top: 10px;
  font-size: 13px;
}
.wh summary {
  cursor: pointer;
  font-weight: 600;
}
/* 在线报告正文独立滚动 */
.wh article {
  max-width: 900px;
  margin: auto;
  padding: 30px;
  line-height: 1.8;
}
.wh article h3 {
  margin: 22px 0 10px;
}
.wh article table {
  font-size: 12px;
}
.wh article td {
  overflow-wrap: anywhere;
}
.wh article details summary {
  list-style: none;
}
@container (max-width:900px) {
  .wh .layout {
    flex: none;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    grid-template-rows: auto;
  }
  .wh .viewport { aspect-ratio: 1.45; flex: none; }
  .wh .map {
    grid-column: 1/-1;
    grid-row: 1;
  }
  .wh .resultGrid {
    grid-template-columns: minmax(0, 1fr);
  }
  .wh .summary {
    grid-template-columns: 1fr 1fr;
  }
  .wh .panel {
    padding: 14px;
  }
}
@container (max-width:540px) {
  .wh .layout {
    grid-template-columns: minmax(0, 1fr);
  }
  .wh h2 {
    font-size: 18px;
  }
  .wh .actions select {
    min-width: 110px;
    flex: 1;
  }
  .wh .summary b {
    font-size: 14px;
  }
  .wh .sectionTitle h3 {
    font-size: 14px;
  }
  .wh article {
    padding: 12px;
  }
  .wh .hint span {
    margin-left: 0;
  }
  .wh .panel {
    padding: 12px;
  }
}
@media (max-width: 620px) {
  .wh {
    padding: 10px;
  }
}
`

// 独立 HTML 文档和 A4 打印。
export const REPORT_PRINT_STYLES = /* css */ `
body{margin:0}
@page{size:A4;margin:15mm}
 @media print{.wh{padding:0!important;background:white!important;print-color-adjust:exact;overflow:visible;height:auto}
.wh article{padding:0!important;max-width:none;line-height:1.6;border:0;box-shadow:none}
.wh article p{margin:6px 0}
.wh article details{padding:8px 0}
.wh article h3{margin:16px 0 6px}
.wh figure,.wh tr{break-inside:avoid}
.wh article figure{max-width:460px;padding:4px 0}
.wh article table{table-layout:fixed}
.wh article td,.wh article th{padding:6px 3px;white-space:normal}
.wh h3{break-after:avoid}
.wh thead{display:table-header-group}
.wh .scroll{overflow:visible}
}
`
