'use strict';
/** H2 傾印檔匯出（.sql） */
const fs = require('fs');
const { modelsToDdl, sortTablesByFk, quoteId } = require('./ddl');
const { literal } = require('./sql-gen');

async function dump(client, { schema, tables, includeSchema = true, includeData = true, schemaPrefix = false, filePath }) {
  if (!tables || !tables.length) throw new Error('請至少選擇一個資料表');
  const mres = await client.tableModel(schema, tables);
  const ordered = sortTablesByFk(mres.tables);
  const warnings = [];
  const counts = [];
  const lines = [
    `-- H2 傾印檔（由 ToolDock H2 SQL 工具匯出）`,
    `-- Schema：${schema}`,
    `-- 時間：${new Date().toISOString()}`,
    '',
  ];
  if (includeSchema) {
    lines.push(modelsToDdl(ordered, { schemaPrefix, includeIndexes: true, includeComments: true }).ddl);
  }
  if (includeData) {
    for (const t of ordered) {
      const cols = t.columns.map((c) => quoteId(c.name)).join(', ');
      const full = schemaPrefix ? `${quoteId(t.owner)}.${quoteId(t.name)}` : quoteId(t.name);
      const q = await client.execute({ sql: `SELECT ${cols} FROM ${quoteId(t.owner)}.${quoteId(t.name)}`, binds: [], maxRows: 500000, timeoutSeconds: 120 });
      counts.push({ table: t.name, rows: q.rows.length });
      if (!q.rows.length) continue;
      lines.push(`-- 資料內容：${t.name}（${q.rows.length} 列）`);
      for (const row of q.rows) {
        const vals = row.map((v, i) => {
          const lit = literal(v, t.columns[i].type);
          if (lit === null) { warnings.push(`${t.name}.${t.columns[i].name} 含大型 BLOB，已改為 NULL`); return 'NULL'; }
          return lit;
        });
        lines.push(`INSERT INTO ${full} (${cols}) VALUES (${vals.join(', ')});`);
      }
      lines.push('');
    }
  }
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  return { file: filePath, tables: ordered.length, counts, warnings: [...new Set(warnings)] };
}

module.exports = { dump };
