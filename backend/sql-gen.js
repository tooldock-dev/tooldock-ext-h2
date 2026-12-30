'use strict';
/** H2 SQL 指令產生與單一資料表編輯判斷 */

const quoteIdent = (/** @type {string} */ s) => `"${String(s).replace(/"/g, '""')}"`;

function literal(v, type = '') {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  const s = String(v);
  const t = String(type || '').toUpperCase();
  if (/^<BLOB\s+\d+\s+bytes>$/.test(s)) return null;
  if (/^0x[0-9A-F]+$/i.test(s) && /BIN|BLOB/.test(t)) return `X'${s.slice(2).toUpperCase()}'`;
  if (/INT|DECIMAL|NUMERIC|DOUBLE|FLOAT|REAL|BIGINT/.test(t) && /^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s.trim())) {
    return s.trim();
  }
  if (/BOOL/.test(t) && /^(true|false)$/i.test(s.trim())) return s.trim().toUpperCase();
  return `'${s.replace(/'/g, "''")}'`;
}

function parseSingleTable(sql) {
  const clean = String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim()
    .replace(/;+\s*$/, '');
  if (!/^SELECT\b/i.test(clean)) return null;
  if (/^SELECT\s+DISTINCT\b/i.test(clean)) return null;
  if (/\b(?:JOIN|UNION|INTERSECT|EXCEPT|GROUP\s+BY|HAVING)\b/i.test(clean)) return null;
  const fromMatch = /\bFROM\s+(?:(?:"([^"]+)"|([A-Za-z_]\w*))\s*\.\s*)?(?:"([^"]+)"|([A-Za-z_]\w*))(?:\s+(?:AS\s+)?(?!(?:WHERE|ORDER|LIMIT|OFFSET|FETCH)\b)([A-Za-z_]\w*))?([\s\S]*)$/i.exec(clean);
  if (!fromMatch) return null;
  const schema = fromMatch[1] || fromMatch[2] || '';
  const table = fromMatch[3] || fromMatch[4];
  const alias = fromMatch[5] || '';
  const tail = (fromMatch[6] || '').trim();
  if (/\s*,\s*/.test(tail.split(/\bWHERE\b|\bORDER\b|\bLIMIT\b|\bFETCH\b/i)[0] || '')) return null;
  return { schema, table, alias, tail };
}

function generateSql({ kind, table, columns, rows, use, keys }) {
  const tbl = quoteIdent(table.trim());
  const warnings = [];
  const lit = (val, col) => {
    const out = literal(val, col.type);
    if (out === null) { warnings.push(`欄位 ${col.name} 含大型 BLOB，已改為 NULL`); return 'NULL'; }
    return out;
  };
  if (kind === 'insert') {
    const idx = use && use.length ? use : columns.map((_, i) => i);
    const cols = idx.map((i) => quoteIdent(columns[i].name)).join(', ');
    const lines = rows.map((row) => `INSERT INTO ${tbl} (${cols}) VALUES (${idx.map((i) => lit(row[i], columns[i])).join(', ')});`);
    return { sql: lines.join('\n'), count: lines.length, warnings: [...new Set(warnings)] };
  }
  const keyIdx = keys && keys.length ? keys : columns.map((_, i) => i);
  const cond = (row) => keyIdx.map((i) => {
    const v = row[i];
    return v === null || v === undefined ? `${quoteIdent(columns[i].name)} IS NULL` : `${quoteIdent(columns[i].name)} = ${lit(v, columns[i])}`;
  }).join(' AND ');
  if (kind === 'delete') {
    const lines = rows.map((row) => `DELETE FROM ${tbl} WHERE ${cond(row)};`);
    return { sql: lines.join('\n'), count: lines.length, warnings: [...new Set(warnings)] };
  }
  if (keyIdx.length === 1) {
    const ci = keyIdx[0];
    const hasNull = rows.some((r) => r[ci] == null);
    const vals = [...new Set(rows.filter((r) => r[ci] != null).map((r) => lit(r[ci], columns[ci])))];
    const parts = [];
    if (vals.length) parts.push(`${quoteIdent(columns[ci].name)} IN (${vals.join(', ')})`);
    if (hasNull) parts.push(`${quoteIdent(columns[ci].name)} IS NULL`);
    return { sql: `SELECT * FROM ${tbl}\nWHERE ${parts.join(' OR ') || '1 = 0'};`, count: rows.length, warnings: [...new Set(warnings)] };
  }
  return { sql: `SELECT * FROM ${tbl}\nWHERE\n${rows.map((r) => `  (${cond(r)})`).join('\n  OR\n') || '  1 = 0'};`, count: rows.length, warnings: [...new Set(warnings)] };
}

function buildChanges({ table, schema, keyType, keyCols, columns, inserts, updates, deletes }) {
  const full = schema ? `${quoteIdent(schema)}.${quoteIdent(table)}` : quoteIdent(table);
  const colTypeMap = new Map(columns.map((c) => [c.name, c.type]));
  const stmts = [];
  const toBind = (v, type) => {
    if (v === null || v === undefined) return { type: 'null', value: null };
    const t = String(type || '').toUpperCase();
    if (/BOOL/.test(t)) return { type: 'bool', value: v === true || String(v).toLowerCase() === 'true' || String(v) === '1' };
    if (/INT/.test(t)) return { type: 'bigint', value: String(v) };
    if (/DEC|NUM/.test(t)) return { type: 'decimal', value: String(v) };
    if (/FLOAT|DOUBLE|REAL/.test(t)) return { type: 'float', value: Number(v) };
    return { type: 'string', value: String(v) };
  };
  const whereFor = (keyVal) => {
    if (keyType === 'rowid') {
      return { sql: '"_ROWID_" = ?', binds: [{ type: 'bigint', value: String(keyVal) }], preview: `"_ROWID_" = ${keyVal}` };
    }
    const vals = Array.isArray(keyVal) ? keyVal : [keyVal];
    const parts = [];
    const binds = [];
    const pv = [];
    keyCols.forEach((k, i) => {
      const v = vals[i];
      if (v == null) { parts.push(`${quoteIdent(k)} IS NULL`); pv.push(`${quoteIdent(k)} IS NULL`); }
      else { parts.push(`${quoteIdent(k)} = ?`); binds.push(toBind(v, colTypeMap.get(k))); pv.push(`${quoteIdent(k)} = ${literal(v, colTypeMap.get(k))}`); }
    });
    return { sql: parts.join(' AND '), binds, preview: pv.join(' AND ') };
  };
  for (const ins of inserts || []) {
    const entries = Object.entries(ins.values || {}).filter(([, v]) => v !== undefined);
    const cols = entries.map(([k]) => quoteIdent(k)).join(', ');
    const marks = entries.map(() => '?').join(', ');
    stmts.push({
      sql: entries.length ? `INSERT INTO ${full} (${cols}) VALUES (${marks})` : `INSERT INTO ${full} DEFAULT VALUES`,
      binds: entries.map(([k, v]) => toBind(v, colTypeMap.get(k))),
      preview: entries.length ? `INSERT INTO ${full} (${cols}) VALUES (${entries.map(([k, v]) => literal(v, colTypeMap.get(k)) ?? 'NULL').join(', ')});` : `INSERT INTO ${full} DEFAULT VALUES;`,
    });
  }
  for (const upd of updates || []) {
    const entries = Object.entries(upd.changes || {});
    if (!entries.length) continue;
    const w = whereFor(upd.key);
    stmts.push({
      sql: `UPDATE ${full} SET ${entries.map(([k]) => `${quoteIdent(k)} = ?`).join(', ')} WHERE ${w.sql}`,
      binds: [...entries.map(([k, v]) => toBind(v, colTypeMap.get(k))), ...w.binds],
      preview: `UPDATE ${full} SET ${entries.map(([k, v]) => `${quoteIdent(k)} = ${literal(v, colTypeMap.get(k)) ?? 'NULL'}`).join(', ')} WHERE ${w.preview};`,
    });
  }
  for (const del of deletes || []) {
    const w = whereFor(del.key);
    stmts.push({ sql: `DELETE FROM ${full} WHERE ${w.sql}`, binds: w.binds, preview: `DELETE FROM ${full} WHERE ${w.preview};` });
  }
  return stmts;
}

module.exports = { quoteIdent, literal, parseSingleTable, generateSql, buildChanges };
