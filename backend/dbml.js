'use strict';
/** 資料表結構 → DBML（database_type: 'H2'） */

const name = (/** @type {string} */ s) => `"${String(s).replace(/"/g, '')}"`;
const note = (/** @type {string} */ s) => {
  const t = String(s).replace(/\r\n?/g, '\n').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return t.includes('\n') ? `'''${t}'''` : `'${t}'`;
};
const type = (/** @type {string} */ t) => (/^[A-Za-z_]\w*(\(\d+(,\d+)?\))?$/.test(t) ? t : name(t));
const defaultValue = (/** @type {string} */ d) => {
  const s = String(d).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  const q = /^'((?:[^']|'')*)'$/.exec(s);
  if (q && !/[\r\n]/.test(s)) return note(q[1].replace(/''/g, "'"));
  return `\`${s.replace(/`/g, "'").replace(/\s+/g, ' ')}\``;
};
const colList = (/** @type {string[]} */ cols) => (cols.length === 1 ? name(cols[0]) : `(${cols.map(name).join(', ')})`);

function toDbml(model) {
  const full = (o, t) => (model.schemaPrefix && o ? `${name(o)}.${name(t)}` : name(t));
  const included = new Set(model.tables.map((t) => `${t.owner || ''}.${t.name}`.toUpperCase()));
  const out = [];
  const skipped = [];
  if (model.title) out.push(`Project ${name(model.title)} {\n  database_type: 'H2'\n}`);
  for (const t of model.tables) {
    const lines = t.columns.map((c) => {
      const s = [];
      if (t.pk.length === 1 && t.pk[0] === c.name) s.push('pk');
      if (c.identity) s.push('increment');
      if (!c.nullable && !(t.pk.length === 1 && t.pk[0] === c.name)) s.push('not null');
      if (t.uniques.some((u) => u.columns.length === 1 && u.columns[0] === c.name)) s.push('unique');
      if (c.default && !c.identity) s.push(`default: ${defaultValue(c.default)}`);
      if (c.comment) s.push(`note: ${note(c.comment)}`);
      return `  ${name(c.name)} ${type(c.type)}${s.length ? ` [${s.join(', ')}]` : ''}`;
    });
    const idx = [];
    if (t.pk.length > 1) idx.push(`    ${colList(t.pk)} [pk]`);
    for (const u of t.uniques) if (u.columns.length > 1) idx.push(`    ${colList(u.columns)} [unique, name: ${note(u.name)}]`);
    for (const i of t.indexes) idx.push(`    ${colList(i.columns)} [${i.unique ? 'unique, ' : ''}name: ${note(i.name)}]`);
    if (idx.length) lines.push('', '  indexes {', ...idx, '  }');
    if (t.comment) lines.push('', `  Note: ${note(t.comment)}`);
    out.push(`Table ${full(t.owner, t.name)} {\n${lines.join('\n')}\n}`);
  }
  for (const t of model.tables) {
    for (const f of t.fks || []) {
      const refKey = `${f.refOwner || t.owner || ''}.${f.refTable}`.toUpperCase();
      if (!included.has(refKey)) { skipped.push(`${t.name}.${f.name} → ${f.refTable}`); continue; }
      const same = (a) => a.length === f.columns.length && a.every((c) => f.columns.includes(c));
      const rel = same(t.pk) || t.uniques.some((u) => same(u.columns)) ? '-' : '>';
      const rule = f.deleteRule === 'CASCADE' ? ' [delete: cascade]' : f.deleteRule === 'SET NULL' ? ' [delete: set null]' : '';
      out.push(`Ref ${name(f.name)}: ${full(t.owner, t.name)}.${colList(f.columns)} ${rel} ${full(f.refOwner || t.owner, f.refTable)}.${colList(f.refColumns)}${rule}`);
    }
  }
  return { dbml: `${out.join('\n\n')}\n`, skipped };
}

module.exports = { toDbml };
