'use strict';
/** 在 H2 JDBC Bridge 上執行 tooldock.sql v1 */
const { rewrite, resolveValues } = require('./sql-exchange');

const MAX_RESULT_BYTES = 10 * 1024 * 1024;
class ExpectError extends Error {}

function checkExpect(expect, affectedRows) {
  if (!expect) return;
  if (expect.affectedRows !== undefined && affectedRows !== expect.affectedRows) throw new ExpectError(`預期影響 ${expect.affectedRows} 筆，實際為 ${affectedRows} 筆`);
  if (expect.maxAffectedRows !== undefined && affectedRows > expect.maxAffectedRows) throw new ExpectError(`預期最多影響 ${expect.maxAffectedRows} 筆，實際為 ${affectedRows} 筆`);
}

async function execute(client, analysis, opt) {
  const txMode = opt.dryRun ? 'all' : (analysis.transaction || 'all');
  const autoCommit = txMode === 'none';
  await client.setAutoCommit(autoCommit);

  const statements = [];
  let totalAffectedRows = 0;
  let totalBytes = 0;
  let committed = false;
  let error = null;

  try {
    for (const st of analysis.statements) {
      const rw = rewrite(st.sql, 'question', analysis.dialect);
      const paramRows = st.paramRows && st.paramRows.length ? st.paramRows : [{}];
      let stAffected = 0;
      const stResults = [];

      for (const pRow of paramRows) {
        const resolved = resolveValues(analysis, st, pRow, { prompts: opt.prompts, context: opt.context });
        const binds = rw.order.map((name) => {
          const entry = resolved[name];
          if (!entry) throw new Error(`缺少參數 :${name}`);
          return { type: entry.type, value: entry.value };
        });
        const maxRows = Math.min(opt.maxRowsCap, st.maxRows || opt.maxRowsDefault);
        const r = await client.execute({
          sql: rw.sql,
          binds,
          maxRows: opt.dryRun ? Math.min(maxRows, 100) : maxRows,
          timeoutSeconds: opt.timeoutSeconds || 60,
          exchangeMode: true,
        });
        if (r.kind === 'query') {
          const jsonLen = Buffer.byteLength(JSON.stringify(r.rows), 'utf8');
          if (!opt.dryRun && totalBytes + jsonLen > MAX_RESULT_BYTES) throw new Error('查詢結果總大小超過 10 MB 上限');
          totalBytes += jsonLen;
          stResults.push({
            columns: r.columns.map((c) => ({ name: c.name, type: c.xtype || 'string' })),
            rows: r.rows,
            rowCount: r.rows.length,
            truncated: r.truncated,
          });
        } else {
          stAffected += r.affectedRows;
          if (txMode === 'statement' && !opt.dryRun) await client.commit();
        }
      }

      if (st.category === 'dml') checkExpect(st.expect, stAffected);
      totalAffectedRows += stAffected;
      statements.push({ id: st.id, category: st.category, affectedRows: stAffected, results: stResults });
    }

    if (opt.dryRun) {
      await client.rollback();
      committed = false;
    } else {
      if (txMode === 'all') await client.commit();
      committed = true;
    }
  } catch (err) {
    try { if (!autoCommit) await client.rollback(); } catch { /* ignore */ }
    committed = false;
    error = err instanceof Error ? err.message : String(err);
  }

  return { dryRun: !!opt.dryRun, committed, totalAffectedRows, statements, ...(error ? { error } : {}) };
}

module.exports = { execute, ExpectError };
