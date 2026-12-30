import { formatDialect, postgresql } from 'sql-formatter';
import { splitSql } from '../backend/sql-split.js';

const OPTIONS = {
  dialect: postgresql,
  tabWidth: 2,
  keywordCase: 'upper',
  dataTypeCase: 'upper',
  functionCase: 'upper',
  identifierCase: 'preserve',
  linesBetweenQueries: 1,
  paramTypes: { named: [':'], numbered: [':'] },
};

export function formatSql(text) {
  const src = String(text);
  const result = { text: src, formatted: 0, failed: [] };
  let out = '';
  let pos = 0;
  for (const st of splitSql(src)) {
    out += src.slice(pos, st.start);
    const original = src.slice(st.start, st.end);
    pos = st.end;
    try {
      out += formatDialect(original, OPTIONS).trimEnd().replace(/;$/, '');
      result.formatted++;
    } catch (err) {
      out += original;
      result.failed.push({ sql: st.sql, error: err instanceof Error ? err.message : String(err) });
    }
  }
  out += src.slice(pos);
  result.text = out;
  return result;
}
