'use strict';
/**
 * H2 JDBC Bridge 客戶端：啟動 Java 子程序並以 NDJSON 透過 stdin/stdout 通訊。
 * 支援 cancel()（送出 Statement.cancel()）、kill()（強制切斷程序）、close()（優雅關閉）。
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { findJava, resolveH2Jar, BRIDGE_JAR } = require('./java-find');

/** 依連線設定組出 H2 JDBC URL（自動移除 .mv.db / .h2.db 副檔名） */
function buildJdbcUrl(profile) {
  const mode = profile.mode || 'file';
  if (mode === 'url') {
    const raw = String(profile.url || '').trim();
    if (!raw.startsWith('jdbc:h2:')) throw new Error('JDBC URL 必須以 jdbc:h2: 開頭');
    return raw;
  }
  const opts = [];
  if (profile.compatMode) opts.push(`MODE=${profile.compatMode}`);
  if (profile.readOnly) opts.push('ACCESS_MODE_DATA=r');
  let base = '';
  if (mode === 'memory') {
    const memName = String(profile.memName || 'test').trim() || 'test';
    base = `jdbc:h2:mem:${memName}`;
    opts.push('DB_CLOSE_DELAY=-1');
  } else if (mode === 'tcp') {
    const host = String(profile.host || 'localhost').trim() || 'localhost';
    const port = Number(profile.port) || 9092;
    let db = String(profile.tcpPath || '~/test').trim();
    db = db.replace(/\.(mv|h2)\.db$/i, '');
    base = `jdbc:h2:tcp://${host}:${port}/${db}`;
  } else {
    let fp = String(profile.filePath || '').trim();
    if (!fp) throw new Error('請指定 H2 資料庫檔案路徑');
    fp = path.resolve(fp).replace(/\.(mv|h2)\.db$/i, '');
    base = `jdbc:h2:file:${fp}`;
    if (profile.autoServer) opts.push('AUTO_SERVER=TRUE');
  }
  return opts.length ? `${base};${opts.join(';')}` : base;
}

class H2Client {
  constructor(proc, javaInfo, h2Jar) {
    this.proc = proc;
    this.javaInfo = javaInfo;
    this.h2Jar = h2Jar;
    this.seq = 1;
    /** @type {Map<number, { resolve: Function, reject: Function }>} */
    this.pending = new Map();
    this.closed = false;
    this.stderr = '';

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg);
      else entry.reject(Object.assign(new Error(msg.error || 'H2 錯誤'), { code: msg.code || 'H2_ERROR' }));
    });
    proc.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-4000);
    });
    proc.on('exit', (code, sig) => {
      this.closed = true;
      const err = new Error(this.stderr.trim() || `H2 Bridge 已結束（${sig || code}）`);
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    });
    proc.on('error', (err) => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    });
  }

  /**
   * @param {{ javaPath?: string, h2JarPath?: string }} [opts]
   */
  static spawn(opts = {}) {
    if (!fs.existsSync(BRIDGE_JAR)) throw new Error(`缺少 H2 Bridge JAR：${BRIDGE_JAR}，請先執行 npm run build:bridge`);
    const java = findJava(opts.javaPath || '');
    if (!java) throw new Error('找不到可用的 Java 執行環境（JDK 11+）。請在設定中指定「Java 執行檔或 JDK 資料夾」。');
    const h2Jar = resolveH2Jar(opts.h2JarPath || '');
    const cp = `${BRIDGE_JAR}${path.delimiter}${h2Jar}`;
    const proc = spawn(java.bin, ['-Dfile.encoding=UTF-8', '-cp', cp, 'H2Bridge'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, JAVA_TOOL_OPTIONS: '' },
    });
    return new H2Client(proc, java, h2Jar);
  }

  /** @param {string} op @param {Record<string, any>} [params] */
  request(op, params = {}) {
    if (this.closed) return Promise.reject(new Error('H2 連線已中斷'));
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.proc.stdin.write(`${JSON.stringify({ id, op, ...params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  connect(params) { return this.request('connect', params); }
  execute(params) { return this.request('execute', params); }
  commit() { return this.request('commit'); }
  rollback() { return this.request('rollback'); }
  setAutoCommit(autoCommit) { return this.request('setAutoCommit', { autoCommit: !!autoCommit }); }
  setSchema(schema) { return this.request('setSchema', { schema }); }
  schemas() { return this.request('meta.schemas'); }
  objects(schema) { return this.request('meta.objects', { schema }); }
  tableDetail(schema, table) { return this.request('meta.tableDetail', { schema, table }); }
  tableModel(schema, tables) { return this.request('meta.tableModel', { schema, tables }); }
  ddlScript(schema, tables, withData = false) { return this.request('meta.ddl', { schema, tables, withData }); }

  async cancel() {
    if (this.closed) return;
    try { await this.request('cancel'); } catch { /* 忽略 */ }
  }

  async close() {
    if (this.closed) return;
    try {
      await Promise.race([
        this.request('close'),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
    } catch { /* 忽略 */ }
    this.kill();
  }

  kill() {
    this.closed = true;
    try { this.proc.kill('SIGKILL'); } catch { /* 忽略 */ }
  }
}

module.exports = { H2Client, buildJdbcUrl };
