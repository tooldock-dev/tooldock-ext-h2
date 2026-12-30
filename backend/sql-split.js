'use strict';
/** H2 SQL 腳本切分與參數抽取（支援 $$...$$ 字串、'...'、"..."、--、/* *\/） */

function splitSql(text) {
  const src = String(text);
  const out = [];
  let start = -1;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const nx = src[i + 1];
    if (start < 0) {
      if (/\s/.test(c)) { i++; continue; }
      if (c === '-' && nx === '-') { const end = src.indexOf('\n', i); i = end < 0 ? n : end + 1; continue; }
      if (c === '/' && nx === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? n : end + 2; continue; }
      if (c === ';') { i++; continue; }
      start = i;
    }
    if (c === '-' && nx === '-') { const end = src.indexOf('\n', i); i = end < 0 ? n : end + 1; continue; }
    if (c === '/' && nx === '*') { const end = src.indexOf('*/', i + 2); i = end < 0 ? n : end + 2; continue; }
    if (c === '$' && nx === '$') {
      const end = src.indexOf('$$', i + 2);
      i = end < 0 ? n : end + 2;
      continue;
    }
    if (c === "'" || c === '"') {
      i++;
      while (i < n) {
        if (src[i] === c) { if (src[i + 1] === c) { i += 2; continue; } i++; break; }
        i++;
      }
      continue;
    }
    if (c === ';') {
      const sql = src.slice(start, i).trim();
      if (sql) out.push({ sql, start, end: i });
      start = -1;
      i++;
      continue;
    }
    i++;
  }
  if (start >= 0) {
    const sql = src.slice(start).trim();
    if (sql) out.push({ sql, start, end: n });
  }
  return out;
}

function statementAt(text, cursor) {
  const list = splitSql(text);
  if (!list.length) return null;
  const hit = list.find((s) => cursor >= s.start && cursor <= s.end + 1);
  if (hit) return hit;
  const before = list.filter((s) => s.end < cursor);
  return before.length ? before[before.length - 1] : list[0];
}

function bindNames(sql) {
  const text = String(sql);
  const names = [];
  const seen = new Set();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const nx = text[i + 1];
    if (c === "'" || c === '"') {
      for (i++; i < text.length; i++) {
        if (text[i] === c) { if (text[i + 1] === c) i++; else break; }
      }
      continue;
    }
    if (c === '$' && nx === '$') { const end = text.indexOf('$$', i + 2); i = end < 0 ? text.length : end + 1; continue; }
    if (c === '-' && nx === '-') { const end = text.indexOf('\n', i); i = end < 0 ? text.length : end; continue; }
    if (c === '/' && nx === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 1; continue; }
    if (c === ':' && text[i - 1] !== ':' && nx !== '=' && nx !== ':') {
      const m = text.slice(i + 1).match(/^([A-Za-z_][A-Za-z0-9_]*|\d+)/);
      if (m) {
        const key = m[1].toUpperCase();
        if (!seen.has(key)) { seen.add(key); names.push(m[1]); }
        i += m[1].length;
      }
    }
  }
  return names;
}

module.exports = { splitSql, statementAt, bindNames };
