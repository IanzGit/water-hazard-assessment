/** 静态、动态阶段共用的业务输出。表格仍保留完整行，交付阶段负责制品和预览。 */
export type Stage = { stage: string; status: '成功' | '部分完成' | '失败' | '未执行'; reason: string }
export type Row = Record<string, string | number | null>
export type Table = { title: string; columns: string[]; rows: Row[]; complete?: boolean }

export function makeTable(title: string, rows: Row[], complete = true): Table {
  return { title, columns: rows.length ? Object.keys(rows[0]) : [], rows, complete }
}
