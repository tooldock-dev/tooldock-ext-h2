'use strict';
/** 查詢結果 → tooldock.table（v1） */

const tableType = (xtype) => (!xtype || xtype === 'binary' ? 'string' : xtype);

function toValue(v, type) {
  if (v === null || v === undefined) return null;
  switch (type) {
    case 'int':
    case 'float': {
      const n = Number(v);
      return Number.isFinite(n) ? n : String(v);
    }
    case 'decimal':
    case 'bigint': return String(v);
    case 'bool': return v === true || v === 1 || v === '1' || String(v).toUpperCase() === 'TRUE';
    case 'json':
      try { return typeof v === 'string' ? JSON.parse(v) : v; } catch { return String(v); }
    default: return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
}

function toTable(columns, rows) {
  const types = columns.map((c) => tableType(c.xtype));
  return {
    columns: columns.map((c, i) => ({ name: String(c.name), type: types[i] })),
    rows: rows.map((row) => types.map((t, i) => toValue(row[i], t))),
  };
}

module.exports = { toTable };
