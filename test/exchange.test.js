'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCtx } = require('./mock-ctx');
const { H2Client, buildJdbcUrl } = require('../backend/h2-client');
const ext = require('../backend/index');

describe('h2 tooldock.sql exchange', () => {
  it('dry-runs with rollback, commits on execute, rejects DDL, and logs audit on real H2 file DB', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-h2-ex-'));
    const dbFile = path.join(dir, 'exdb.mv.db');
    const url = buildJdbcUrl({ mode: 'file', filePath: dbFile });
    const seed = H2Client.spawn();
    await seed.connect({ url, user: 'sa', password: '', autoCommit: true });
    await seed.execute({ sql: 'CREATE TABLE EMP (EMP_NO VARCHAR(10) PRIMARY KEY, HOURS DECIMAL(6,2))', binds: [], maxRows: 10, timeoutSeconds: 10 });
    await seed.execute({ sql: "INSERT INTO EMP VALUES ('A001', 1.00)", binds: [], maxRows: 10, timeoutSeconds: 10 });
    await seed.close();

    const env = createCtx();
    try {
      ext.activate(env.ctx);
      const saved = await env.invoke('saveProfile', { name: 'H2Test', mode: 'file', filePath: dbFile, user: 'sa', emptyPassword: true });
      const profileId = saved.saved.id;

      // DDL rejected
      const ddlP = ext.importSql(env.ctx, {
        id: 'h2-ddl',
        title: 'Bad DDL',
        source: { extId: 'other' },
        payload: { dialect: 'h2', target: { name: 'H2Test' }, statements: [{ id: 's1', sql: 'DROP TABLE EMP' }] },
      }, { origin: 'share', onCancel: () => {} });
      const l1 = await env.invoke('exchange.list');
      assert.ok((await env.invoke('exchange.detail', l1[0].key)).blocked.length > 0);
      await env.invoke('exchange.reject', l1[0].key);
      assert.equal((await ddlP).status, 'rejected');

      // Valid DML + query
      const okP = ext.importSql(env.ctx, {
        id: 'h2-ok',
        title: 'Add hours',
        source: { extId: 'other' },
        payload: {
          dialect: 'h2',
          target: { name: 'H2Test' },
          transaction: 'all',
          params: { emp: { type: 'string', from: 'prompt', label: 'Emp' } },
          statements: [
            { id: 'upd', sql: 'UPDATE EMP SET HOURS = HOURS + 2 WHERE EMP_NO = :emp', expect: { affectedRows: 1 } },
            { id: 'qry', sql: 'SELECT EMP_NO, HOURS FROM EMP WHERE EMP_NO = :emp' },
          ],
        },
      }, { origin: 'share', onCancel: () => {} });
      const l2 = await env.invoke('exchange.list');
      const key = l2.find((x) => x.id === 'h2-ok').key;
      const input = { connectionId: profileId, prompts: { emp: 'A001' } };

      const dry = await env.invoke('exchange.dryRun', key, input);
      assert.equal(dry.dry.data.error, undefined);
      assert.equal(dry.dry.data.totalAffectedRows, 1);

      await env.invoke('exchange.execute', key, input);
      const res = await okP;
      assert.equal(res.status, 'imported');
      assert.equal(res.data.totalAffectedRows, 1);
      assert.equal(res.data.statements[1].results[0].rows[0][1], '3.00');

      const audit = await env.invoke('exchange.audit');
      assert.ok(audit.length >= 2);
      assert.equal(audit[0].result, 'imported');
    } finally {
      await ext.deactivate();
      env.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
