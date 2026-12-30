// @ts-check
'use strict';
/**
 * H2 SQL 工具：後端
 * 透過輕量 Java JDBC Bridge（vendor/h2-bridge.jar）連線 H2 資料庫（內附 H2 2.3.232，可自訂 JAR 相容 1.4/2.x）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { H2Client, buildJdbcUrl } = require('./h2-client');
const { findJava } = require('./java-find');
const { splitSql, statementAt, bindNames } = require('./sql-split');
const { rewrite } = require('./sql-exchange');
const { toDbml } = require('./dbml');
const ddl = require('./ddl');
const sqlGen = require('./sql-gen');
const { dump } = require('./dump');
const { toTable } = require('./table-share');

const MAX_SESSIONS = 5;
/** @type {ReturnType<typeof import('./exchange').setup> | null} */
let exchangeApi = null;
/** @type {Map<string, any>} */
const sessions = new Map();

/** @param {import('tooldock-types').ExtensionContext} ctx */
exports.activate = (ctx) => {
  const profiles = () => ctx.storage.get('profiles', []);
  const savedPasswordIds = () => ctx.storage.get('savedPasswords', []);
  const snippets = () => ctx.storage.get('snippets', []);
  const setting = (key, def) => ctx.settings.get(`h2Sql.${key}`, def);
  const secretKey = (id) => `password:${id}`;

  async function secretsAvailable() {
    try { return !!(ctx.secrets && await ctx.secrets.available()); } catch { return false; }
  }
  async function savedPassword(id) {
    if (!savedPasswordIds().includes(id)) return null;
    try { return await secretsAvailable() ? await ctx.secrets.get(secretKey(id)) : null; } catch { return null; }
  }

  const sessName = (s) => `${s.profile.name}${s.seq > 1 ? ` #${s.seq}` : ''}`;
  const sessionsOf = (pid) => [...sessions.values()].filter((s) => s.profile.id === pid);
  const publicSession = (s) => ({
    id: s.id,
    seq: s.seq,
    profile: s.profile,
    pending: s.pending,
    running: s.running,
    stopping: s.stopping,
    dbName: s.dbName,
    schema: s.schema,
    serverVersion: s.serverVersion,
    url: s.url,
    connectedAt: s.connectedAt,
  });

  const state = () => ({
    sessions: [...sessions.values()].map(publicSession),
    maxSessions: MAX_SESSIONS,
    autoCommit: !!setting('autoCommit', false),
    maxRows: Number(setting('maxRows', 500)),
  });

  const emit = () => {
    ctx.ui.emit('state', state());
    const list = [...sessions.values()];
    const pendingAny = list.some((s) => s.pending);
    ctx.window.setStatus(!list.length ? { text: '' } : {
      text: `💧 ${list.length === 1 ? sessName(list[0]) : `${list.length} 條連線`}${pendingAny ? ' ●' : ''}`,
      tooltip: list.map((s) => `${sessName(s)}（${s.url}）${s.pending ? '：有未提交交易' : ''}`).join('\n'),
      command: 'h2Sql.open',
    }).catch(() => {});
  };

  function session(sid) {
    const s = sessions.get(String(sid || ''));
    if (!s) throw new Error('這條連線已中斷，請重新連線');
    return s;
  }

  async function disconnect(sid, { commit = false, force = false } = {}) {
    const s = sessions.get(sid);
    if (!s) return;
    sessions.delete(sid);
    if (force) {
      s.client.kill();
    } else {
      try { if (commit && s.pending) await s.client.commit(); } catch { /* ignore */ }
      await s.client.close();
    }
    emit();
  }

  async function disconnectAll() {
    await Promise.all([...sessions.keys()].map((id) => disconnect(id)));
  }

  function toBind(name, b) {
    const t = b && b.type ? b.type : 'string';
    const raw = b && b.value != null ? String(b.value) : '';
    if (t === 'null') return { type: 'null', value: null };
    if (t === 'number') {
      const n = Number(raw.replace(/,/g, '').trim());
      if (raw.trim() === '' || Number.isNaN(n)) throw new Error(`參數 :${name} 不是有效的數字：「${raw}」`);
      return { type: Number.isInteger(n) ? 'bigint' : 'decimal', value: raw.replace(/,/g, '').trim() };
    }
    if (t === 'date') return { type: /^\d{4}-\d{2}-\d{2}$/.test(raw.trim()) ? 'date' : 'datetime', value: raw.trim() };
    return { type: 'string', value: raw };
  }

  function prepareBinds(sql, values) {
    const rw = rewrite(sql, 'question', 'generic');
    const upper = new Map(Object.entries(values || {}).map(([k, v]) => [k.toUpperCase(), v]));
    const binds = rw.order.map((name) => {
      const v = upper.get(name.toUpperCase());
      if (!v) throw new Error(`缺少參數 :${name}`);
      return toBind(name, v);
    });
    return { sql: rw.sql, binds };
  }

  function statementsToRun(raw, mode, cursor) {
    if (mode === 'current') {
      const hit = statementAt(raw, Number(cursor) || 0);
      return hit ? [hit] : [];
    }
    return splitSql(raw);
  }

  function pushHistory(sql) {
    const text = sql.trim();
    if (!text) return;
    const h = ctx.storage.get('history', []).filter((x) => x !== text);
    h.unshift(text);
    ctx.storage.set('history', h.slice(0, 50));
  }

  /* ───────── 初始與設定 ───────── */

  ctx.ui.handle('init', async () => {
    const java = findJava(String(setting('javaPath', '') || ''));
    return {
      profiles: profiles(),
      savedPasswords: savedPasswordIds(),
      secretsAvailable: await secretsAvailable(),
      snippets: snippets(),
      history: ctx.storage.get('history', []),
      state: state(),
      canShare: !!ctx.exchange,
      javaInfo: java,
    };
  });

  ctx.ui.handle('setAutoCommit', async (on) => {
    if (typeof (/** @type {any} */ (ctx.settings)).update === 'function') {
      (/** @type {any} */ (ctx.settings)).update('h2Sql.autoCommit', !!on);
    }
    await Promise.all([...sessions.values()].map((s) => s.client.setAutoCommit(!!on).catch(() => {})));
    emit();
    return { autoCommit: !!on };
  });

  ctx.settings.onDidChange((key) => { if (key.startsWith('h2Sql.')) emit(); });

  /* ───────── 連線設定 CRUD ───────── */

  ctx.ui.handle('saveProfile', (p) => {
    const mode = ['file', 'tcp', 'memory', 'url'].includes(p.mode) ? p.mode : 'file';
    const next = {
      id: p.id || crypto.randomUUID(),
      name: String(p.name || '').trim() || (mode === 'memory' ? 'H2 記憶體資料庫' : mode === 'tcp' ? `${p.host || 'localhost'}:${p.port || 9092}` : path.basename(p.filePath || 'h2')),
      mode,
      filePath: String(p.filePath || '').trim(),
      host: String(p.host || 'localhost').trim(),
      port: Number(p.port) || 9092,
      tcpPath: String(p.tcpPath || '').trim(),
      memName: String(p.memName || 'test').trim(),
      url: String(p.url || '').trim(),
      user: String(p.user ?? 'sa').trim() || 'sa',
      emptyPassword: p.emptyPassword !== false,
      compatMode: String(p.compatMode || '').trim(),
      autoServer: !!p.autoServer,
      readOnly: !!p.readOnly,
      h2JarPath: String(p.h2JarPath || '').trim(),
    };
    buildJdbcUrl(next); // 驗證欄位
    const list = profiles();
    const idx = list.findIndex((x) => x.id === next.id);
    if (idx >= 0) list[idx] = next; else list.push(next);
    ctx.storage.set('profiles', list);
    return { profiles: list, saved: next };
  });

  ctx.ui.handle('removeProfile', async (id) => {
    for (const s of sessionsOf(id)) await disconnect(s.id);
    const list = profiles().filter((x) => x.id !== id);
    ctx.storage.set('profiles', list);
    if (await secretsAvailable()) await ctx.secrets.delete(secretKey(id)).catch(() => {});
    ctx.storage.set('savedPasswords', savedPasswordIds().filter((x) => x !== id));
    return { profiles: list, savedPasswords: savedPasswordIds() };
  });

  ctx.ui.handle('forgetPassword', async (id) => {
    if (await secretsAvailable()) await ctx.secrets.delete(secretKey(id)).catch(() => {});
    ctx.storage.set('savedPasswords', savedPasswordIds().filter((x) => x !== id));
    return { savedPasswords: savedPasswordIds() };
  });

  ctx.ui.handle('pickFile', async (kind) => {
    const isJar = kind === 'jar';
    const r = await ctx.window.showOpenDialog({
      title: isJar ? '選擇 H2 JDBC JAR' : '選擇 H2 資料庫檔（.mv.db）',
      properties: ['openFile'],
      filters: isJar
        ? [{ name: 'JAR 檔案', extensions: ['jar'] }]
        : [{ name: 'H2 資料庫', extensions: ['db'] }, { name: '所有檔案', extensions: ['*'] }],
    });
    return r && !r.canceled && r.filePaths && r.filePaths[0] ? r.filePaths[0] : null;
  });

  ctx.ui.handle('createFile', async () => {
    const r = await ctx.window.showSaveDialog({
      title: '新建 H2 資料庫檔',
      defaultPath: 'mydb.mv.db',
      filters: [{ name: 'H2 資料庫', extensions: ['db'] }],
    });
    return r && !r.canceled && r.filePath ? r.filePath : null;
  });

  /* ───────── 連線管理 ───────── */

  ctx.ui.handle('connect', async ({ profileId, password, remember, another }) => {
    const p = profiles().find((x) => x.id === profileId);
    if (!p) throw new Error('找不到這組連線設定');
    const existing = sessionsOf(profileId);
    if (existing.length && !another) return { state: state(), sid: existing[0].id };
    if (sessions.size >= MAX_SESSIONS) throw new Error(`最多同時開啟 ${MAX_SESSIONS} 條連線`);

    let pw = p.emptyPassword ? '' : password;
    if (!p.emptyPassword && pw === undefined) {
      pw = await savedPassword(profileId);
      if (pw === null) return { needPassword: true, profile: p };
    }

    const usedSeq = new Set(existing.map((s) => s.seq));
    let seq = 1;
    while (usedSeq.has(seq)) seq++;
    const sid = seq === 1 ? profileId : `${profileId}#${seq}`;

    const url = buildJdbcUrl(p);
    const client = H2Client.spawn({
      javaPath: String(setting('javaPath', '') || ''),
      h2JarPath: p.h2JarPath || String(setting('h2JarPath', '') || ''),
    });
    try {
      const info = await client.connect({
        url,
        user: p.user || 'sa',
        password: pw || '',
        autoCommit: !!setting('autoCommit', false),
      });
      if (remember && !p.emptyPassword && pw && await secretsAvailable()) {
        await ctx.secrets.set(secretKey(profileId), pw);
        const ids = new Set(savedPasswordIds());
        ids.add(profileId);
        ctx.storage.set('savedPasswords', [...ids]);
      }
      const s = {
        id: sid, seq, profile: p, client, url,
        pending: false, running: false, stopping: false,
        dbName: info.dbName || p.name,
        schema: info.schema || 'PUBLIC',
        serverVersion: info.serverVersion || '',
        connectedAt: Date.now(),
      };
      sessions.set(sid, s);
      ctx.log.info(`已連線 ${sessName(s)}（${url}，H2 ${s.serverVersion}）`);
      emit();
      return { state: state(), sid, savedPasswords: savedPasswordIds() };
    } catch (err) {
      await client.close();
      throw err;
    }
  });

  ctx.ui.handle('disconnect', async ({ sid, commit, force }) => {
    await disconnect(sid, { commit: !!commit, force: !!force });
    return { state: state() };
  });
  ctx.ui.handle('disconnectAll', async () => { await disconnectAll(); return { state: state() }; });

  ctx.ui.handle('commit', async ({ sid }) => {
    const s = session(sid);
    await s.client.commit();
    s.pending = false;
    emit();
    return { state: state() };
  });
  ctx.ui.handle('rollback', async ({ sid }) => {
    const s = session(sid);
    await s.client.rollback();
    s.pending = false;
    emit();
    return { state: state() };
  });

  ctx.ui.handle('stop', async ({ sid, force }) => {
    const s = session(sid);
    if (force) {
      await disconnect(sid, { force: true });
      return { state: state(), forced: true };
    }
    s.stopping = true;
    emit();
    await s.client.cancel();
    return { state: state(), forced: false };
  });

  /* ───────── 執行 SQL ───────── */

  ctx.ui.handle('inspectBinds', ({ sql, mode, cursor }) => {
    const stmts = statementsToRun(String(sql || ''), mode || 'current', cursor);
    const names = [];
    const seen = new Set();
    for (const st of stmts) {
      for (const n of bindNames(st.sql)) {
        const k = n.toUpperCase();
        if (!seen.has(k)) { seen.add(k); names.push(n); }
      }
    }
    return { names };
  });

  ctx.ui.handle('execute', async ({ sid, sql, mode, cursor, binds }) => {
    const s = session(sid);
    const stmts = statementsToRun(String(sql || ''), mode || 'current', cursor);
    if (!stmts.length) throw new Error('沒有可執行的 SQL 指令');
    const maxRows = Math.max(1, Number(setting('maxRows', 500)));
    const timeoutSeconds = Math.max(1, Number(setting('callTimeoutSeconds', 60)));
    const autoCommit = !!setting('autoCommit', false);
    const results = [];
    s.running = true;
    s.stopping = false;
    emit();
    pushHistory(stmts.map((x) => x.sql).join(';\n'));
    try {
      for (const st of stmts) {
        try {
          const p = prepareBinds(st.sql, binds || {});
          const r = await s.client.execute({ sql: p.sql, binds: p.binds, maxRows, timeoutSeconds });
          if (r.kind === 'dml' && !autoCommit) s.pending = true;
          const guess = r.kind === 'query' ? sqlGen.parseSingleTable(st.sql) : null;
          results.push({ ...r, sql: st.sql, tableGuess: guess ? guess.table : '', editQuery: guess });
        } catch (err) {
          results.push({
            ok: false,
            sql: st.sql,
            error: err instanceof Error ? err.message : String(err),
            code: (err && err.code) || 'H2_ERROR',
            ms: 0,
          });
          break;
        }
      }
    } finally {
      s.running = false;
      s.stopping = false;
      emit();
    }
    return { results, state: state(), history: ctx.storage.get('history', []) };
  });

  /* ───────── Schema 與物件 ───────── */

  ctx.ui.handle('listSchemas', async ({ sid }) => {
    const s = session(sid);
    return s.client.schemas();
  });
  ctx.ui.handle('setSchema', async ({ sid, schema }) => {
    const s = session(sid);
    const r = await s.client.setSchema(schema);
    s.schema = r.schema || schema;
    emit();
    return { schema: s.schema, state: state() };
  });
  ctx.ui.handle('listObjects', async ({ sid, schema }) => {
    const s = session(sid);
    return s.client.objects(schema || s.schema);
  });
  ctx.ui.handle('tableDetail', async ({ sid, schema, name }) => {
    const s = session(sid);
    return s.client.tableDetail(schema || s.schema, name);
  });

  /* ───────── 資料編輯（SAVEPOINT） ───────── */

  ctx.ui.handle('editLoad', async ({ sid, schema, table, alias, tail, binds }) => {
    const s = session(sid);
    const sch = schema || s.schema;
    const cleanTail = String(tail || '').trim().replace(/;+\s*$/, '');
    const needBinds = !binds ? bindNames(`SELECT * FROM ${ddl.quoteId(table)} ${cleanTail}`) : [];
    if (needBinds.length) return { needBinds };
    const tdRes = await s.client.tableDetail(sch, table);
    const t = tdRes.table;
    const pkCols = t.pk || [];
    const keyType = pkCols.length ? 'pk' : 'rowid';
    const keyCols = pkCols.length ? pkCols : ['_ROWID_'];
    const selKeys = keyType === 'pk'
      ? pkCols.map((k, i) => `${ddl.quoteId(k)} AS "__td_key_${i}"`).join(', ')
      : '"_ROWID_" AS "__td_key"';
    const selCols = t.columns.map((c) => ddl.quoteId(c.name)).join(', ');
    const sql = `SELECT ${selKeys}, ${selCols} FROM ${ddl.quoteId(sch)}.${ddl.quoteId(table)}${alias ? ` ${alias}` : ''}${cleanTail ? ` ${cleanTail}` : ''}`;
    const p = prepareBinds(sql, binds || {});
    const r = await s.client.execute({ sql: p.sql, binds: p.binds, maxRows: Math.max(1, Number(setting('maxRows', 500))), timeoutSeconds: 60 });
    const kCount = keyCols.length;
    return {
      schema: sch,
      keyType,
      keyCols,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type, editable: true, pk: c.pk, nullable: c.nullable, generated: c.identity })),
      rows: r.rows.map((row) => ({ key: keyType === 'rowid' ? row[0] : row.slice(0, kCount), values: row.slice(kCount) })),
      truncated: r.truncated,
      ms: r.ms,
      binds: binds || null,
    };
  });

  ctx.ui.handle('editPreview', (req) => {
    const stmts = sqlGen.buildChanges(req);
    return { count: stmts.length, sql: stmts.map((x) => x.preview).join('\n') };
  });

  ctx.ui.handle('editApply', async (req) => {
    const s = session(req.sid);
    const stmts = sqlGen.buildChanges(req);
    if (!stmts.length) return { count: 0, state: state() };
    const autoCommit = !!setting('autoCommit', false);
    if (autoCommit) await s.client.setAutoCommit(false);
    await s.client.execute({ sql: 'SAVEPOINT td_edit', binds: [], maxRows: 1, timeoutSeconds: 10 });
    try {
      for (const st of stmts) {
        await s.client.execute({ sql: st.sql, binds: st.binds, maxRows: 1, timeoutSeconds: 60 });
      }
      if (autoCommit) await s.client.commit();
      else s.pending = true;
    } catch (err) {
      await s.client.execute({ sql: 'ROLLBACK TO SAVEPOINT td_edit', binds: [], maxRows: 1, timeoutSeconds: 10 }).catch(() => {});
      throw err;
    } finally {
      if (autoCommit) await s.client.setAutoCommit(true).catch(() => {});
    }
    emit();
    return { count: stmts.length, state: state() };
  });

  /* ───────── SQL 產生、DDL、DBML、傾印、精靈 ───────── */

  ctx.ui.handle('sqlExportInfo', async ({ sid, schema, table, columns }) => {
    const s = sessions.get(String(sid || ''));
    let found = false;
    let pkSet = new Set();
    let genSet = new Set();
    if (s && table) {
      try {
        const res = await s.client.tableDetail(schema || s.schema, table);
        found = true;
        pkSet = new Set((res.table.pk || []).map((x) => x.toUpperCase()));
        genSet = new Set((res.table.columns || []).filter((c) => c.identity).map((c) => c.name.toUpperCase()));
      } catch { /* ignore */ }
    }
    const outCols = columns.map((c) => {
      const pk = pkSet.has(String(c.name).toUpperCase());
      const gen = genSet.has(String(c.name).toUpperCase());
      return { pk, insertable: !gen, use: !gen, comparable: true, key: pk };
    });
    const hasPk = outCols.some((c) => c.pk);
    if (!hasPk) outCols.forEach((c) => { c.key = true; });
    return { found, keyKind: hasPk ? 'pk' : 'all', columns: outCols };
  });

  ctx.ui.handle('generateSql', (req) => sqlGen.generateSql(req));
  ctx.ui.handle('tools.build', ({ kind, spec }) => ddl.build(kind, spec));

  ctx.ui.handle('tools.ddl', async ({ sid, schema, tables, schemaPrefix, includeIndexes, includeComments }) => {
    const s = session(sid);
    const m = await s.client.tableModel(schema || s.schema, tables);
    return ddl.modelsToDdl(m.tables, { schemaPrefix, includeIndexes, includeComments });
  });

  ctx.ui.handle('tools.dbml', async ({ sid, schema, tables, schemaPrefix }) => {
    const s = session(sid);
    if (!tables || !tables.length) throw new Error('請至少選擇一個資料表');
    const m = await s.client.tableModel(schema || s.schema, tables);
    return toDbml({ title: schema || s.schema, schemaPrefix, tables: m.tables });
  });

  ctx.ui.handle('tools.shareDbml', async ({ text, title }) => {
    if (!ctx.exchange) throw new Error('需要 ToolDock 1.4.0 以上');
    const filename = `${String(title || 'schema').replace(/[^\w.-]+/g, '_')}.dbml`;
    const pkg = ctx.exchange.create('tooldock.text', { mime: 'text/x-dbml', text: String(text || ''), filename }, {
      title: `DBML：${title || 'H2 Schema'}`.slice(0, 200),
      description: '由 H2 SQL 工具產生的資料庫結構（DBML）',
    });
    return ctx.exchange.share(pkg);
  });

  ctx.ui.handle('tools.dump', async ({ sid, schema, tables, includeSchema, includeData, schemaPrefix }) => {
    const s = session(sid);
    const save = await ctx.window.showSaveDialog({
      title: '匯出 H2 傾印檔',
      defaultPath: `${String(schema || s.schema).replace(/[^\w.-]+/g, '_')}-dump.sql`,
      filters: [{ name: 'SQL 檔案', extensions: ['sql'] }],
    });
    if (!save || save.canceled || !save.filePath) return null;
    return dump(s.client, { schema: schema || s.schema, tables, includeSchema, includeData, schemaPrefix, filePath: save.filePath });
  });

  ctx.ui.handle('tools.saveText', async ({ text, name, ext, label }) => {
    const save = await ctx.window.showSaveDialog({
      title: `存成 .${ext}`,
      defaultPath: `${String(name || 'export').replace(/[^\w.-]+/g, '_')}.${ext}`,
      filters: [{ name: label || ext.toUpperCase(), extensions: [ext] }],
    });
    if (!save || save.canceled || !save.filePath) return null;
    fs.writeFileSync(save.filePath, String(text || ''), 'utf8');
    return save.filePath;
  });

  ctx.ui.handle('shareTable', async ({ columns, rows, title }) => {
    if (!ctx.exchange) throw new Error('需要 ToolDock 1.4.0 以上');
    const pkg = ctx.exchange.create('tooldock.table', toTable(columns, rows), {
      title: String(title || 'H2 查詢結果').slice(0, 200),
      description: `由 H2 SQL 工具分享的查詢結果，共 ${rows.length} 筆`,
    });
    return ctx.exchange.share(pkg);
  });

  ctx.ui.handle('exportCsv', async ({ columns, rows, name }) => {
    const save = await ctx.window.showSaveDialog({
      title: '匯出 CSV',
      defaultPath: `${String(name || 'result').replace(/[^\w.-]+/g, '_')}.csv`,
      filters: [{ name: 'CSV 檔案', extensions: ['csv'] }],
    });
    if (!save || save.canceled || !save.filePath) return null;
    const esc = (v) => {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = `\uFEFF${[columns.map((c) => esc(c.name)).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\r\n')}\r\n`;
    fs.writeFileSync(save.filePath, csv, 'utf8');
    return save.filePath;
  });

  /* ───────── SQL 片段與檔案 ───────── */

  ctx.ui.handle('saveSnippet', ({ name, sql }) => {
    const title = String(name || '').trim();
    if (!title) throw new Error('請輸入名稱');
    const list = snippets().filter((x) => x.name !== title);
    list.unshift({ id: crypto.randomUUID(), name: title, sql: String(sql || ''), updatedAt: Date.now() });
    ctx.storage.set('snippets', list);
    return { snippets: list };
  });
  ctx.ui.handle('removeSnippet', (id) => {
    const list = snippets().filter((x) => x.id !== id);
    ctx.storage.set('snippets', list);
    return { snippets: list };
  });
  ctx.ui.handle('openSqlFile', async () => {
    const r = await ctx.window.showOpenDialog({
      title: '開啟 SQL 檔案',
      properties: ['openFile'],
      filters: [{ name: 'SQL 檔案', extensions: ['sql', 'txt'] }],
    });
    if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return { filePath: r.filePaths[0], name: path.basename(r.filePaths[0]), sql: fs.readFileSync(r.filePaths[0], 'utf8') };
  });
  ctx.ui.handle('saveSqlFile', async ({ sql, name }) => {
    const save = await ctx.window.showSaveDialog({
      title: '另存為 .sql',
      defaultPath: `${String(name || 'query').replace(/[^\w.-]+/g, '_')}.sql`,
      filters: [{ name: 'SQL 檔案', extensions: ['sql'] }],
    });
    if (!save || save.canceled || !save.filePath) return null;
    fs.writeFileSync(save.filePath, String(sql || ''), 'utf8');
    return save.filePath;
  });

  ctx.commands.register('h2Sql.open', () => ctx.window.openView('h2Sql.main'));
  ctx.commands.register('h2Sql.disconnect', async () => {
    await disconnectAll();
    ctx.window.toast('已中斷所有 H2 連線', 'info');
  });

  exchangeApi = require('./exchange').setup(ctx, { profiles, savedPassword, savedPasswordIds });
  emit();
};

exports.importSql = (ctx, pkg, info) => {
  if (!exchangeApi) throw new Error('H2 SQL 工具尚未啟用');
  return exchangeApi.importSql(pkg, info);
};

exports.onBeforeQuit = async () => {
  for (const s of [...sessions.values()]) {
    try { await s.client.close(); } catch { /* ignore */ }
  }
  sessions.clear();
};

exports.deactivate = async () => {
  if (exchangeApi) { exchangeApi.dispose(); exchangeApi = null; }
  for (const s of [...sessions.values()]) {
    try { await s.client.close(); } catch { /* ignore */ }
  }
  sessions.clear();
};
