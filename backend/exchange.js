'use strict';
/** 接收 tooldock.sql（使用獨立 H2 Bridge 程序試跑與執行） */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { analyze, checkPrompts, contextValues, promptKey } = require('./sql-exchange');
const { H2Client, buildJdbcUrl } = require('./h2-client');
const { execute } = require('./exchange-exec');

const MAX_AUDIT = 200;
const MAX_IMPORTED = 2000;

function setup(ctx, deps) {
  const imports = new Map();
  const settings = () => ({
    maxRowsDefault: Math.max(1, Number(ctx.settings.get('h2Sql.exchangeMaxRows', 10000)) || 10000),
    maxRowsCap: 100000,
    timeoutSeconds: Math.max(1, Number(ctx.settings.get('h2Sql.callTimeoutSeconds', 60)) || 60),
    javaPath: String(ctx.settings.get('h2Sql.javaPath', '') || ''),
    h2JarPath: String(ctx.settings.get('h2Sql.h2JarPath', '') || ''),
  });
  const changed = (key) => ctx.ui.emit('exchange.changed', { key });
  const auditFile = () => path.join(ctx.paths.data, 'exchange-audit.jsonl');

  function audit(item, { profile = null, data = null, result, message = '' }) {
    const entry = {
      at: new Date().toISOString(),
      id: item.pkg.id,
      title: item.pkg.title,
      source: item.pkg.source,
      origin: item.info.origin,
      ...(item.info.filePath ? { filePath: item.info.filePath } : {}),
      connection: profile ? `${profile.name}（${buildJdbcUrl(profile)}）` : null,
      statements: data ? data.statements.map((s) => ({ id: s.id, ...(s.affectedRows ? { affectedRows: s.affectedRows } : {}) })) : [],
      committed: data ? data.committed : false,
      result,
      message,
    };
    try {
      fs.mkdirSync(ctx.paths.data, { recursive: true });
      fs.appendFileSync(auditFile(), `${JSON.stringify(entry)}\n`);
    } catch (err) { ctx.log.error(`無法寫入稽核紀錄：${err.message}`); }
    return entry;
  }

  function readAudit(limit = MAX_AUDIT) {
    try {
      return fs.readFileSync(auditFile(), 'utf8').trim().split('\n').filter(Boolean).slice(-limit).reverse().map((l) => JSON.parse(l));
    } catch { return []; }
  }

  const importedIds = () => ctx.storage.get('exchangeImported', {});
  function markImported(pkg) {
    const all = importedIds();
    all[pkg.id] = { at: Date.now(), title: pkg.title };
    const keys = Object.keys(all);
    if (keys.length > MAX_IMPORTED) keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - MAX_IMPORTED).forEach((k) => delete all[k]);
    ctx.storage.set('exchangeImported', all);
  }

  const targetKey = (pkg, target) => `${(pkg.source && pkg.source.extId) || 'file'}::${(target && target.name) || ''}`;
  const fingerprint = (connId, prompts) => JSON.stringify([connId || null, prompts || {}]);
  const safeUser = () => { try { return os.userInfo().username; } catch { return ''; } };

  function analyzeForH2(payload) {
    const a = analyze(payload);
    const blocked = [];
    for (const st of a.statements) {
      if (st.category === 'ddl') blocked.push(`「${st.id}」是 DDL 語句，交換匯入一律拒絕執行`);
      else if (st.category === 'other') blocked.push(`「${st.id}」是不支援的語句類型（${st.keyword || '未知'}）`);
    }
    const dialectWarning = a.dialect && !['h2', 'generic'].includes(a.dialect)
      ? `交換包的方言為「${a.dialect}」，可能與 H2 語法不相容`
      : null;
    return { ...a, blocked: [...(a.errors || []), ...blocked], dialectWarning };
  }

  const getItem = (key) => { const item = imports.get(key); if (!item) throw new Error('找不到這筆匯入項目'); return item; };
  const profileOf = (id) => { const p = deps.profiles().find((x) => x.id === id); if (!p) throw new Error('請選擇有效的 H2 連線設定'); return p; };
  const summary = (item) => ({ key: item.key, id: item.pkg.id, title: item.pkg.title, origin: item.info.origin, status: item.status, receivedAt: item.receivedAt });

  function detail(item) {
    const targets = ctx.storage.get('exchangeTargets', {});
    const savedSet = new Set(deps.savedPasswordIds());
    return {
      ...summary(item),
      description: item.pkg.description || '',
      source: item.pkg.source,
      filePath: item.info.filePath || null,
      dialect: item.analysis.dialect,
      dialectWarning: item.analysis.dialectWarning,
      transaction: item.analysis.transaction || 'all',
      params: item.analysis.prompts || [],
      statements: item.analysis.statements,
      blocked: item.analysis.blocked || [],
      needsDryRun: item.analysis.statements.some((s) => s.category === 'dml'),
      duplicate: importedIds()[item.pkg.id] || null,
      profiles: deps.profiles().map((p) => ({
        id: p.id,
        name: p.name,
        target: buildJdbcUrl(p),
        hasPassword: !!p.emptyPassword || savedSet.has(p.id),
      })),
      suggestedConnectionId: targets[targetKey(item.pkg, item.analysis.target)] || null,
      dry: item.dry,
      result: item.result,
      running: !!item.running,
    };
  }

  function finish(item, result) {
    if (item.status !== 'pending') return;
    item.status = result.status;
    item.resolve(result);
    changed(item.key);
  }

  function preflight(item, input) {
    if (item.status !== 'pending') throw new Error('這筆匯入已結束');
    if (item.analysis.blocked.length) throw new Error(item.analysis.blocked.join('\n'));
    profileOf(input.connectionId);
    const errors = checkPrompts(item.analysis, input.prompts || {});
    if (errors.length) throw new Error(errors.join('\n'));
  }

  async function runOn(item, input, dryRun) {
    const profile = profileOf(input.connectionId);
    const st = settings();
    const pw = profile.emptyPassword ? '' : (input.password !== undefined && input.password !== '' ? input.password : (await deps.savedPassword(profile.id)) || '');
    const client = H2Client.spawn({ javaPath: st.javaPath, h2JarPath: profile.h2JarPath || st.h2JarPath });
    item.running = client;
    changed(item.key);
    try {
      await client.connect({ url: buildJdbcUrl(profile), user: profile.user || 'sa', password: pw, autoCommit: false });
      const data = await execute(client, item.analysis, {
        prompts: input.prompts || {},
        context: contextValues(item.pkg, new Date(), safeUser()),
        dryRun,
        maxRowsDefault: st.maxRowsDefault,
        maxRowsCap: st.maxRowsCap,
        timeoutSeconds: st.timeoutSeconds,
      });
      return { profile, data };
    } finally {
      item.running = null;
      await client.close();
      changed(item.key);
    }
  }

  const withoutResults = (data) => ({ ...data, statements: data.statements.map(({ results, ...rest }) => rest) });

  function importSql(pkg, info) {
    const analysis = analyzeForH2(pkg.payload);
    const key = crypto.randomUUID();
    return new Promise((resolve) => {
      const item = { key, pkg, info, analysis, status: 'pending', receivedAt: Date.now(), resolve, dry: null, result: null, running: null };
      imports.set(key, item);
      info.onCancel(() => {
        if (item.status !== 'pending') return;
        if (item.running) item.running.kill();
        audit(item, { result: 'cancelled', message: '在工作台取消' });
        finish(item, { status: 'cancelled', message: '已在工作台取消' });
      });
      changed(key);
    });
  }

  ctx.ui.handle('exchange.list', () => [...imports.values()].sort((a, b) => b.receivedAt - a.receivedAt).map(summary));
  ctx.ui.handle('exchange.detail', (key) => detail(getItem(key)));
  ctx.ui.handle('exchange.dryRun', async (key, input) => {
    const item = getItem(key);
    preflight(item, input);
    const { data } = await runOn(item, input, true);
    item.dry = { fingerprint: fingerprint(input.connectionId, input.prompts), data };
    changed(key);
    return detail(item);
  });
  ctx.ui.handle('exchange.execute', async (key, input) => {
    const item = getItem(key);
    preflight(item, input);
    const d = detail(item);
    if (d.duplicate && !input.confirmDuplicate) throw new Error('這個交換包已經匯入過，請勾選「仍要再次執行」');
    if (d.needsDryRun) {
      if (!item.dry || item.dry.fingerprint !== fingerprint(input.connectionId, input.prompts)) throw new Error('請先用目前的連線與參數試跑');
      if (item.dry.data.error) throw new Error(`試跑失敗，無法執行：${item.dry.data.error}`);
    }
    const { profile, data } = await runOn(item, input, false);
    if (item.status !== 'pending') return detail(item);
    const targets = ctx.storage.get('exchangeTargets', {});
    targets[targetKey(item.pkg, item.analysis.target)] = profile.id;
    ctx.storage.set('exchangeTargets', targets);
    const ok = data.committed && !data.error;
    if (ok) markImported(item.pkg);
    item.result = data;
    const message = ok ? `已在「${profile.name}」執行${data.totalAffectedRows ? `，影響 ${data.totalAffectedRows} 筆` : ''}` : data.error;
    audit(item, { profile, data, result: ok ? 'imported' : 'failed', message });
    finish(item, { status: ok ? 'imported' : 'rejected', message, data: item.info.origin === 'file' ? withoutResults(data) : data });
    return detail(item);
  });
  ctx.ui.handle('exchange.reject', (key) => {
    const item = getItem(key);
    if (item.status !== 'pending') return true;
    if (item.running) item.running.kill();
    audit(item, { result: 'rejected', message: '使用者拒絕執行' });
    finish(item, { status: 'rejected', message: '使用者拒絕執行' });
    return true;
  });
  ctx.ui.handle('exchange.dismiss', (key) => {
    const item = getItem(key);
    if (item.status === 'pending') throw new Error('請先執行或拒絕');
    imports.delete(key);
    changed(null);
    return true;
  });
  ctx.ui.handle('exchange.audit', () => readAudit());
  ctx.ui.handle('exchange.importFile', () => ctx.commands.execute('exchange.importFile'));

  return {
    importSql,
    dispose() {
      for (const item of imports.values()) {
        if (item.running) item.running.kill();
        finish(item, { status: 'cancelled', message: 'H2 SQL 工具已停止' });
      }
    },
  };
}

module.exports = { setup };
