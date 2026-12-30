// @ts-check
/** H2 SQL 工具：畫面主邏輯 */
const td = window.tooldock;
const $ = (sel) => /** @type {any} */ (document.querySelector(sel));
const btn = (sel) => /** @type {HTMLButtonElement} */ ($(sel));
const msgOf = (err) => (err instanceof Error ? err.message : String(err));

const editor = /** @type {any} */ (window).SqlEditor.create($('#sql'), {
  placeholder: 'SELECT * FROM INFORMATION_SCHEMA.TABLES;',
  keys: {
    'Mod-Enter': () => run('current'),
    'Shift-Mod-Enter': () => run('all'),
    'Mod-s': () => openSaveSnippet(),
    'Shift-Alt-f': () => formatEditor(),
  },
});

const profileSel = $('#profile');
const schemaSel = $('#schema');
const autoCommit = $('#autoCommit');

const ui = {
  profiles: [], savedPasswords: [], secretsAvailable: false, snippets: [], history: [],
  state: { sessions: [], maxSessions: 5, autoCommit: false, maxRows: 500 },
  activeSid: null, results: [], active: 0, objects: [], schemas: [], currentSchema: 'PUBLIC', selectedObject: '',
  canShare: false, javaInfo: null,
};
const workspaces = new Map();
const lastBinds = {};

const cur = () => ui.state.sessions.find((s) => s.id === ui.activeSid) || null;
const sessName = (s) => `${s.profile.name}${s.seq > 1 ? ` #${s.seq}` : ''}`;
const sessionsOf = (pid) => ui.state.sessions.filter((s) => s.profile.id === pid).sort((a, b) => a.seq - b.seq);
const sqlKey = (sid) => `sql:${sid || '_'}`;
const loadSql = (sid) => { try { return localStorage.getItem(sqlKey(sid)); } catch { return null; } };
const storeSql = () => { try { localStorage.setItem(sqlKey(ui.activeSid), editor.value); } catch { /* ignore */ } };
const setFoot = (text) => { $('#footMsg').textContent = text; };
const insertSql = (text) => { editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, 'end'); editor.focus(); storeSql(); };

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback */ }
  const t = document.createElement('textarea');
  t.value = text; t.style.cssText = 'position:fixed;opacity:0';
  (document.querySelector('dialog[open]') || document.body).appendChild(t);
  t.select(); const ok = document.execCommand('copy'); t.remove(); return ok;
}

function saveWorkspace(sid) {
  if (!sid) return;
  workspaces.set(sid, { sql: editor.value, sel: [editor.selectionStart, editor.selectionEnd], results: ui.results, active: ui.active, objects: ui.objects, schemas: ui.schemas, schema: schemaSel.value, selectedObject: ui.selectedObject });
}

function resetWorkspace() {
  ui.results = []; ui.active = 0; ui.objects = []; ui.schemas = []; ui.selectedObject = '';
  schemaSel.innerHTML = ''; renderObjects(); renderResults();
}

async function switchTo(sid) {
  if (ui.activeSid === sid) return;
  saveWorkspace(ui.activeSid);
  ui.activeSid = sid;
  const w = workspaces.get(sid);
  if (w) {
    editor.value = w.sql; editor.setSelectionRange(w.sel[0], w.sel[1]);
    ui.results = w.results; ui.active = w.active; ui.objects = w.objects; ui.schemas = w.schemas; ui.selectedObject = w.selectedObject;
    renderSchemas(w.schema);
  } else {
    editor.value = loadSql(sid) || '';
    ui.results = []; ui.active = 0; ui.objects = []; ui.selectedObject = '';
    await loadSchemas();
    await refreshObjects();
  }
  renderObjects(); renderResults(); renderSessions(); applyActive();
}

function applyState(s) {
  ui.state = s;
  const ids = new Set(s.sessions.map((x) => x.id));
  for (const id of [...workspaces.keys()]) if (!ids.has(id)) workspaces.delete(id);
  if (ui.activeSid && !ids.has(ui.activeSid)) {
    ui.activeSid = null;
    if (s.sessions[0]) { switchTo(s.sessions[0].id); return; }
    resetWorkspace();
  }
  renderSessions(); renderProfiles(); applyActive();
}

function applyActive() {
  const s = cur(); const st = ui.state;
  btn('#runBtn').disabled = !s || s.running;
  btn('#runAllBtn').disabled = !s || s.running;
  btn('#cancelBtn').disabled = !(s && s.running);
  btn('#cancelBtn').textContent = s && s.stopping ? '■ 強制中斷' : '■ 停止';
  btn('#commitBtn').disabled = !(s && s.pending);
  btn('#rollbackBtn').disabled = !(s && s.pending);
  btn('#ddlOpen').disabled = !s || s.running;
  autoCommit.checked = st.autoCommit;

  const selected = profileSel.value;
  const selectedOpen = sessionsOf(selected).length > 0;
  const onSelected = !!(s && s.profile.id === selected);
  const full = st.sessions.length >= st.maxSessions;
  $('#connectBtn').textContent = selectedOpen ? (onSelected ? '已連線' : '切換') : '連線';
  btn('#connectBtn').disabled = onSelected || (!selectedOpen && full && ui.profiles.length > 0);
  btn('#connectNewBtn').hidden = !selectedOpen;
  btn('#connectNewBtn').disabled = full;

  $('#connInfo').innerHTML = s
    ? `<span class="badge ok">${td.escape(sessName(s))}</span> ${td.escape(s.url)}${s.pending ? ' <span class="badge warn">有未提交交易</span>' : ''}`
    : (ui.javaInfo ? `<span class="badge">未連線</span> <span class="hint">Java ${td.escape(ui.javaInfo.version)}</span>` : '<span class="badge err">找不到 JDK</span>');
  $('#footRight').textContent = s ? `H2 ${s.serverVersion}　最多 ${st.maxRows} 列　${st.autoCommit ? '自動提交' : '手動提交'}` : '';
}

function renderSessions() {
  const list = ui.state.sessions; const bar = $('#sessBar');
  bar.hidden = !list.length;
  bar.innerHTML = list.map((s) => `<button class="sess ${s.id === ui.activeSid ? 'on' : ''}" data-sid="${td.escape(s.id)}">
    <span class="dot ${s.running ? 'running' : s.pending ? 'pending' : ''}"></span><span>${td.escape(sessName(s))}</span><span class="x" data-close="${td.escape(s.id)}">×</span></button>`).join('')
    + `<span id="sessCount">${list.length}/${ui.state.maxSessions}</span>`;
}

function renderProfiles() {
  const keep = profileSel.value;
  if (!ui.profiles.length) { profileSel.innerHTML = '<option value="">（尚未建立連線）</option>'; btn('#editProfile').disabled = true; return; }
  btn('#editProfile').disabled = false;
  profileSel.innerHTML = ui.profiles.map((p) => `<option value="${td.escape(p.id)}">${td.escape(p.name)}</option>`).join('');
  if (ui.profiles.some((p) => p.id === keep)) profileSel.value = keep;
  else if (cur()) profileSel.value = cur().profile.id;
}

function renderSchemas(sel) {
  schemaSel.innerHTML = ui.schemas.map((sc) => `<option value="${td.escape(sc)}">${td.escape(sc)}</option>`).join('');
  if (sel && ui.schemas.includes(sel)) schemaSel.value = sel;
  else if (cur() && ui.schemas.includes(cur().schema)) schemaSel.value = cur().schema;
}

async function loadSchemas() {
  const s = cur(); if (!s) return;
  try {
    const r = await td.invoke('listSchemas', { sid: s.id });
    ui.schemas = r.schemas || ['PUBLIC'];
    renderSchemas(r.currentSchema);
  } catch (err) { td.toast(msgOf(err), 'error'); }
}

schemaSel.onchange = async () => {
  const s = cur(); if (!s) return;
  try { await td.invoke('setSchema', { sid: s.id, schema: schemaSel.value }); await refreshObjects(); } catch (err) { td.toast(msgOf(err), 'error'); }
};

$('#sessBar').addEventListener('click', async (e) => {
  const el = /** @type {HTMLElement} */ (e.target);
  if (el.dataset.close) {
    e.stopPropagation();
    const s = ui.state.sessions.find((x) => x.id === el.dataset.close);
    if (!s) return;
    let commit = false;
    if (s.pending) {
      const r = await td.dialog.message({ type: 'warning', message: `「${sessName(s)}」有未提交的交易`, buttons: ['提交並關閉', '回滾並關閉', '取消'], defaultId: 0, cancelId: 2 });
      if (r.response === 2) return;
      commit = r.response === 0;
    }
    const res = await td.invoke('disconnect', { sid: s.id, commit, force: s.running });
    applyState(res.state);
    return;
  }
  const tab = el.closest('.sess[data-sid]');
  if (tab instanceof HTMLElement && tab.dataset.sid) switchTo(tab.dataset.sid);
});

async function askPassword(p) {
  $('#pwTarget').textContent = p.name;
  $('#rememberRow').hidden = !ui.secretsAvailable;
  const pd = $('#pwDlg'); const pf = $('#pwForm');
  pf.reset();
  return new Promise((resolve) => {
    $('#pwCancel').onclick = () => { pd.close(); resolve(null); };
    pf.onsubmit = (e) => { e.preventDefault(); const out = { password: pf.elements.password.value, remember: pf.elements.remember.checked }; pd.close(); resolve(out); };
    pd.showModal();
  });
}

async function doConnect(another = false) {
  if (!ui.profiles.length) { openProfileDialog(); return; }
  const pid = profileSel.value; if (!pid) return;
  const opened = sessionsOf(pid);
  if (opened.length && !another) { switchTo(opened[0].id); return; }
  try {
    let r = await td.invoke('connect', { profileId: pid, another });
    if (r.needPassword) {
      const pw = await askPassword(r.profile);
      if (!pw) return;
      r = await td.invoke('connect', { profileId: pid, another, ...pw });
    }
    if (r.savedPasswords) ui.savedPasswords = r.savedPasswords;
    applyState(r.state);
    await switchTo(r.sid);
    td.toast('已連線 H2', 'success');
  } catch (err) { td.dialog.message({ type: 'error', message: '無法連線 H2', detail: msgOf(err) }); }
}

$('#connectBtn').onclick = () => doConnect(false);
$('#connectNewBtn').onclick = () => doConnect(true);
profileSel.onchange = () => applyActive();
autoCommit.onchange = async () => { try { await td.invoke('setAutoCommit', autoCommit.checked); } catch { /* ignore */ } };
$('#commitBtn').onclick = async () => { const s = cur(); if (!s) return; try { applyState((await td.invoke('commit', { sid: s.id })).state); td.toast('已提交', 'success'); } catch (e) { td.toast(msgOf(e), 'error'); } };
$('#rollbackBtn').onclick = async () => { const s = cur(); if (!s) return; try { applyState((await td.invoke('rollback', { sid: s.id })).state); td.toast('已回滾', 'info'); } catch (e) { td.toast(msgOf(e), 'error'); } };
$('#cancelBtn').onclick = async () => {
  const s = cur(); if (!s) return;
  const r = await td.invoke('stop', { sid: s.id, force: s.stopping });
  applyState(r.state);
  td.toast(r.forced ? '已強制中斷連線' : '已送出停止要求', 'info');
};

/* ───────── 連線設定 ───────── */
const dlg = $('#dlg'); const form = $('#form');
function syncMode() {
  const m = form.querySelector('input[name=mode]:checked').value;
  $('#modeFile').hidden = m !== 'file';
  $('#modeTcp').hidden = m !== 'tcp';
  $('#modeMem').hidden = m !== 'memory';
  $('#modeUrl').hidden = m !== 'url';
}
form.querySelectorAll('input[name=mode]').forEach((el) => el.addEventListener('change', syncMode));

function openProfileDialog(p = null) {
  form.reset();
  form.elements.profileId.value = p ? p.id : '';
  form.elements.name.value = p ? p.name : '';
  const mode = (p && p.mode) || 'file';
  form.querySelector(`input[name=mode][value=${mode}]`).checked = true;
  form.elements.filePath.value = (p && p.filePath) || '';
  form.elements.autoServer.checked = !!(p && p.autoServer);
  form.elements.host.value = (p && p.host) || 'localhost';
  form.elements.port.value = (p && p.port) || 9092;
  form.elements.tcpPath.value = (p && p.tcpPath) || '~/test';
  form.elements.memName.value = (p && p.memName) || 'test';
  form.elements.url.value = (p && p.url) || '';
  form.elements.user.value = (p && p.user) || 'sa';
  form.elements.compatMode.value = (p && p.compatMode) || '';
  form.elements.emptyPassword.checked = !p || p.emptyPassword !== false;
  form.elements.readOnly.checked = !!(p && p.readOnly);
  form.elements.h2JarPath.value = (p && p.h2JarPath) || '';
  btn('#removeProfile').hidden = !p;
  syncMode(); dlg.showModal();
}

$('#newProfile').onclick = () => openProfileDialog();
$('#editProfile').onclick = () => { const p = ui.profiles.find((x) => x.id === profileSel.value); if (p) openProfileDialog(p); };
$('#cancelDlg').onclick = () => dlg.close();
$('#pickFileBtn').onclick = async () => { const f = await td.invoke('pickFile', 'db'); if (f) form.elements.filePath.value = f; };
$('#createFileBtn').onclick = async () => { const f = await td.invoke('createFile'); if (f) form.elements.filePath.value = f; };
$('#pickJarBtn').onclick = async () => { const f = await td.invoke('pickFile', 'jar'); if (f) form.elements.h2JarPath.value = f; };
$('#removeProfile').onclick = async () => {
  const id = form.elements.profileId.value; if (!id) return;
  const r = await td.invoke('removeProfile', id);
  ui.profiles = r.profiles; renderProfiles(); applyActive(); dlg.close();
};
form.onsubmit = async (e) => {
  e.preventDefault();
  try {
    const mode = form.querySelector('input[name=mode]:checked').value;
    const r = await td.invoke('saveProfile', {
      id: form.elements.profileId.value || undefined,
      name: form.elements.name.value, mode,
      filePath: form.elements.filePath.value, autoServer: form.elements.autoServer.checked,
      host: form.elements.host.value, port: Number(form.elements.port.value), tcpPath: form.elements.tcpPath.value,
      memName: form.elements.memName.value, url: form.elements.url.value,
      user: form.elements.user.value, compatMode: form.elements.compatMode.value,
      emptyPassword: form.elements.emptyPassword.checked, readOnly: form.elements.readOnly.checked,
      h2JarPath: form.elements.h2JarPath.value,
    });
    ui.profiles = r.profiles; renderProfiles(); profileSel.value = r.saved.id; applyActive(); dlg.close();
  } catch (err) { td.dialog.message({ type: 'error', message: '儲存失敗', detail: msgOf(err) }); }
};

/* ───────── 參數與執行 ───────── */
async function askBinds(names) {
  const box = $('#bindRows');
  box.innerHTML = names.map((n) => {
    const prev = lastBinds[n.toUpperCase()] || { type: 'string', value: '' };
    return `<span>:${td.escape(n)}</span><select data-n="${td.escape(n)}"><option value="string" ${prev.type === 'string' ? 'selected' : ''}>文字</option><option value="number" ${prev.type === 'number' ? 'selected' : ''}>數字</option><option value="date" ${prev.type === 'date' ? 'selected' : ''}>日期</option><option value="null" ${prev.type === 'null' ? 'selected' : ''}>NULL</option></select><input data-n="${td.escape(n)}" value="${td.escape(prev.value)}">`;
  }).join('');
  return new Promise((resolve) => {
    const bd = $('#bindDlg');
    $('#bindCancel').onclick = () => { bd.close(); resolve(null); };
    $('#bindForm').onsubmit = (e) => {
      e.preventDefault();
      const out = {};
      for (const n of names) {
        out[n.toUpperCase()] = { type: box.querySelector(`select[data-n="${CSS.escape(n)}"]`).value, value: box.querySelector(`input[data-n="${CSS.escape(n)}"]`).value };
        lastBinds[n.toUpperCase()] = out[n.toUpperCase()];
      }
      bd.close(); resolve(out);
    };
    bd.showModal();
  });
}

function formatEditor() {
  const r = editor.format();
  setFoot(r.failed.length ? `已排版 ${r.formatted} 句，${r.failed.length} 句保持原樣` : r.changed ? '已完成排版' : '不需調整');
  storeSql();
}

async function run(mode) {
  const s = cur(); if (!s) { td.toast('請先連線', 'warn'); return; }
  const sel = editor.selectionStart !== editor.selectionEnd;
  const sql = sel ? editor.value.slice(editor.selectionStart, editor.selectionEnd) : editor.value;
  const cursor = sel ? 0 : editor.selectionStart;
  const runMode = sel ? 'all' : mode;
  storeSql();
  try {
    const info = await td.invoke('inspectBinds', { sql, mode: runMode, cursor });
    let binds = null;
    if (info.names && info.names.length) { binds = await askBinds(info.names); if (!binds) return; }
    setFoot('執行中…');
    const r = await td.invoke('execute', { sid: s.id, sql, mode: runMode, cursor, binds });
    ui.history = r.history; renderHistory();
    ui.results = r.results; ui.active = 0;
    applyState(r.state); renderResults();
    if (r.results.some((x) => x.ok && x.kind === 'dml')) refreshObjects();
    setFoot(`完成 ${r.results.filter((x) => x.ok).length}/${r.results.length} 個指令`);
  } catch (err) { setFoot(msgOf(err)); td.dialog.message({ type: 'error', message: '執行失敗', detail: msgOf(err) }); }
}

$('#runBtn').onclick = () => run('current');
$('#runAllBtn').onclick = () => run('all');
$('#formatBtn').onclick = () => formatEditor();

function renderResults() {
  const tabs = $('#tabs'); const pane = $('#pane');
  if (!ui.results.length) { tabs.innerHTML = ''; pane.innerHTML = '<div class="empty">連線後輸入 SQL 並按 ⌘/Ctrl + Enter 執行</div>'; return; }
  tabs.innerHTML = ui.results.map((r, i) => {
    const lbl = !r.ok ? '錯誤' : r.kind === 'edit' ? `✎ ${r.table}` : r.kind === 'table' ? `結構 ${r.table}` : r.kind === 'query' ? `結果 ${r.rows.length} 列` : `異動 ${r.affectedRows} 列`;
    return `<button class="${i === ui.active ? 'on' : ''} ${r.ok ? '' : 'err'}" data-i="${i}">${td.escape(lbl)}</button>`;
  }).join('');
  const r = ui.results[ui.active] || ui.results[0];
  if (r.kind === 'edit') { renderEdit(r); return; }
  if (r.kind === 'table') {
    const t = r.tableData;
    pane.innerHTML = `<div class="editBar"><b>${td.escape(t.name)}</b><span class="spacer"></span>
      <button class="secondary" id="dEdit">✎ 編輯資料</button><button class="ghost" id="dAlter">修改欄位</button><button class="ghost" id="dIndex">建立索引</button><button class="ghost" id="dDbml">DBML</button><button class="ghost" id="dDump">傾印</button></div>
      <table class="grid"><thead><tr><th>欄位</th><th>型別</th><th>PK</th><th>可 NULL</th><th>預設值</th><th>說明</th></tr></thead>
      <tbody>${t.columns.map((c) => `<tr><td>${td.escape(c.name)}</td><td>${td.escape(c.type)}</td><td>${c.pk ? '🔑' : ''}</td><td>${c.nullable ? 'YES' : 'NO'}</td><td>${c.default != null ? td.escape(c.default) : ''}</td><td>${td.escape(c.comment || '')}</td></tr>`).join('')}</tbody></table>`;
    $('#dEdit').onclick = () => openEdit({ schema: t.owner, table: t.name, alias: '', tail: '', binds: null });
    $('#dAlter').onclick = () => wizardAlterTable(t.name);
    $('#dIndex').onclick = () => wizardCreateIndex(t.name);
    $('#dDbml').onclick = () => openDbmlDialog([t.name]);
    $('#dDump').onclick = () => openDumpDialog([t.name]);
    return;
  }
  if (!r.ok) { pane.innerHTML = `<div class="msg"><span class="badge err">${td.escape(r.code || 'ERROR')}</span> ${td.escape(r.error)}<pre>${td.escape(r.sql)}</pre></div>`; return; }
  if (r.kind === 'dml') { pane.innerHTML = `<div class="msg"><span class="badge ok">成功</span> 影響 ${r.affectedRows} 列　<span class="hint">${r.ms} ms</span><pre>${td.escape(r.sql)}</pre></div>`; return; }
  const head = `<tr><th>#</th>${r.columns.map((c) => `<th>${td.escape(c.name)}<span class="t">${td.escape(c.type)}</span></th>`).join('')}</tr>`;
  const body = r.rows.map((row, i) => `<tr><td class="rn">${i + 1}</td>${row.map((v) => v === null ? '<td class="null">NULL</td>' : `<td title="${td.escape(v)}">${td.escape(v)}</td>`).join('')}</tr>`).join('');
  pane.innerHTML = `<div class="editBar"><span class="muted">${r.rows.length} 列${r.truncated ? '（已截斷）' : ''}　${r.ms} ms</span><span class="spacer"></span>
    ${r.editQuery ? '<button class="secondary" id="rEdit">✎ 編輯資料</button>' : ''}<button class="secondary" id="rSql">轉成 SQL…</button><button class="secondary" id="rShare" ${ui.canShare ? '' : 'hidden'}>⇄ 分享結果…</button><button class="secondary" id="rCsv">匯出 CSV</button></div>
    <table class="grid"><thead>${head}</thead><tbody>${body}</tbody></table>`;
  if (r.editQuery) $('#rEdit').onclick = () => openEdit({ ...r.editQuery, binds: null });
  $('#rSql').onclick = () => openSqlExport(r);
  $('#rCsv').onclick = async () => { const f = await td.invoke('exportCsv', { columns: r.columns, rows: r.rows, name: r.tableGuess || 'result' }); if (f) td.toast(`已匯出 ${f}`, 'success'); };
  if (ui.canShare) $('#rShare').onclick = async () => { const res = await td.invoke('shareTable', { columns: r.columns, rows: r.rows, title: r.tableGuess ? `H2：${r.tableGuess}` : 'H2 查詢結果' }); if (res && res.status === 'delivered') td.toast('已分享查詢結果', 'success'); };
}

$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-i]'); if (b) { ui.active = Number(b.dataset.i); renderResults(); } });

async function refreshObjects() {
  const s = cur(); if (!s) { ui.objects = []; renderObjects(); return; }
  try { const r = await td.invoke('listObjects', { sid: s.id, schema: schemaSel.value || s.schema }); ui.objects = r.objects || []; renderObjects(); }
  catch (err) { td.toast(msgOf(err), 'error'); }
}

function renderObjects() {
  const box = $('#objList');
  if (!cur()) { box.innerHTML = '<div class="sideEmpty">連線後顯示物件</div>'; return; }
  const kind = $('#objKind').value; const kw = $('#objFilter').value.trim().toLowerCase();
  const list = ui.objects.filter((o) => (!kind || o.TYPE === kind) && (!kw || o.NAME.toLowerCase().includes(kw)));
  const kChar = (t) => ({ TABLE: 'T', VIEW: 'V', SEQUENCE: 'S', TRIGGER: 'G' }[t] || '?');
  box.innerHTML = list.length ? list.map((o) => `<div class="obj ${o.NAME === ui.selectedObject ? 'sel' : ''}" data-name="${td.escape(o.NAME)}" data-type="${td.escape(o.TYPE)}"><span class="k ${kChar(o.TYPE)}">${kChar(o.TYPE)}</span><span class="n">${td.escape(o.NAME)}</span>${o.NUM_ROWS != null ? `<span class="c">${o.NUM_ROWS}</span>` : ''}</div>`).join('') : '<div class="sideEmpty">沒有符合的物件</div>';
}

$('#objList').addEventListener('click', async (e) => {
  const row = e.target.closest('.obj[data-name]'); if (!row) return;
  const s = cur(); if (!s) return;
  ui.selectedObject = row.dataset.name; renderObjects();
  if (!['TABLE', 'VIEW'].includes(row.dataset.type)) return;
  const d = await td.invoke('tableDetail', { sid: s.id, schema: schemaSel.value || s.schema, name: row.dataset.name });
  ui.results = [{ ok: true, kind: 'table', table: d.table.name, tableData: d.table }, ...ui.results.filter((x) => x.kind !== 'table')];
  ui.active = 0; renderResults();
});
$('#objList').addEventListener('dblclick', (e) => {
  const row = e.target.closest('.obj[data-name]'); if (!row || !['TABLE', 'VIEW'].includes(row.dataset.type)) return;
  editor.value = `SELECT * FROM "${schemaSel.value}"."${row.dataset.name}" LIMIT 100;`;
  run('current');
});

$('#refreshObjects').onclick = () => refreshObjects();
$('#objKind').onchange = () => renderObjects();
$('#objFilter').oninput = () => renderObjects();
$('#ddlOpen').onclick = () => openDdlDialog();
$('#toggleSide').onclick = () => document.body.classList.toggle('side-hidden');
$('#sideTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-pane]'); if (!b) return;
  document.querySelectorAll('#sideTabs button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.sidePane').forEach((x) => { x.hidden = x.id !== `pane-${b.dataset.pane}`; });
});

function renderSnippets() {
  const kw = $('#snipFilter').value.trim().toLowerCase();
  const list = ui.snippets.filter((x) => !kw || x.name.toLowerCase().includes(kw) || x.sql.toLowerCase().includes(kw));
  $('#snipList').innerHTML = list.length ? list.map((x) => `<div class="snip" data-id="${td.escape(x.id)}"><div class="t"><b>${td.escape(x.name)}</b><button class="ghost" data-del="${td.escape(x.id)}">刪除</button></div><pre>${td.escape(x.sql)}</pre></div>`).join('') : '<div class="sideEmpty">尚無已存的 SQL</div>';
}
function openSaveSnippet() {
  if (!editor.value.trim()) { td.toast('編輯器是空的', 'warn'); return; }
  const sd = $('#snipDlg'); sd.showModal();
  $('#snipCancel').onclick = () => sd.close();
  $('#snipForm').onsubmit = async (e) => {
    e.preventDefault();
    const name = $('#snipForm').elements.name.value;
    ui.snippets = (await td.invoke('saveSnippet', { name, sql: editor.value })).snippets;
    renderSnippets(); sd.close(); td.toast(`已儲存「${name}」`, 'success');
  };
}
$('#saveSnippet').onclick = () => openSaveSnippet();
$('#snipFilter').oninput = () => renderSnippets();
$('#snipList').addEventListener('click', async (e) => {
  if (e.target.dataset.del) { e.stopPropagation(); ui.snippets = (await td.invoke('removeSnippet', e.target.dataset.del)).snippets; renderSnippets(); return; }
  const row = e.target.closest('.snip[data-id]'); if (row) { const s = ui.snippets.find((x) => x.id === row.dataset.id); if (s) { editor.value = s.sql; storeSql(); } }
});
$('#openFile').onclick = async () => { const r = await td.invoke('openSqlFile'); if (r) { editor.value = r.sql; storeSql(); } };
$('#saveFile').onclick = async () => { const f = await td.invoke('saveSqlFile', { sql: editor.value, name: 'query' }); if (f) td.toast(`已儲存 ${f}`, 'success'); };

function renderHistory() {
  $('#historyList').innerHTML = ui.history.length ? ui.history.map((h, i) => `<div data-i="${i}">${td.escape(h)}</div>`).join('') : '<div style="padding:8px;color:var(--fg-faint)">尚無歷史紀錄</div>';
}
$('#historyBtn').onclick = (e) => { e.stopPropagation(); $('#historyList').hidden = !$('#historyList').hidden; };
$('#historyList').addEventListener('click', (e) => { const d = e.target.closest('div[data-i]'); if (d) { editor.value = ui.history[Number(d.dataset.i)] || ''; storeSql(); $('#historyList').hidden = true; } });
document.addEventListener('click', () => { $('#historyList').hidden = true; $('#toolsMenu').hidden = true; });

$('#resizer').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const wrap = $('#editorWrap'); const sy = e.clientY; const sh = wrap.getBoundingClientRect().height;
  const move = (ev) => { wrap.style.height = `${Math.max(110, sh + ev.clientY - sy)}px`; };
  const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
  window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
});
window.addEventListener('keydown', (e) => { if ((e.metaKey || e.ctrlKey) && /^[1-5]$/.test(e.key)) { const t = ui.state.sessions[Number(e.key) - 1]; if (t) { e.preventDefault(); switchTo(t.id); } } });
editor.addEventListener('input', () => storeSql());
td.on('state', (s) => applyState(s));

(async () => {
  const init = await td.invoke('init');
  Object.assign(ui, { profiles: init.profiles, savedPasswords: init.savedPasswords, secretsAvailable: init.secretsAvailable, snippets: init.snippets, history: init.history, canShare: init.canShare, javaInfo: init.javaInfo });
  editor.value = loadSql(null) || '';
  renderProfiles(); renderSnippets(); renderHistory(); applyState(init.state);
  if (init.state.sessions[0]) await switchTo(init.state.sessions[0].id);
  if (typeof loadImports === 'function') loadImports();
})();
