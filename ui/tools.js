// @ts-check
/** H2 SQL 工具：輔助精靈、DDL、DBML（支援傳送到 DBML 工具）、傾印 */
const toolDlg = $('#toolDlg');
const D = (sel) => toolDlg.querySelector(sel);
const allTableNames = () => ui.objects.filter((o) => o.TYPE === 'TABLE').map((o) => o.NAME);

function showSqlPreviewModal(title, sql, name) {
  toolDlg.innerHTML = `<h2>${td.escape(title)}</h2><textarea class="sqlPreview" id="tpSql" style="height:340px">${td.escape(sql)}</textarea><div class="wfoot"><span class="spacer"></span><button class="secondary" id="tpClose">關閉</button><button class="secondary" id="tpSave">存成 .sql</button><button class="secondary" id="tpInsert">插入編輯器</button><button id="tpCopy">複製</button></div>`;
  D('#tpClose').onclick = () => toolDlg.close();
  D('#tpCopy').onclick = async () => { await copyText(D('#tpSql').value); td.toast('已複製', 'success'); };
  D('#tpInsert').onclick = () => { insertSql(D('#tpSql').value); toolDlg.close(); };
  D('#tpSave').onclick = async () => { const f = await td.invoke('tools.saveText', { text: D('#tpSql').value, name, ext: 'sql', label: 'SQL' }); if (f) td.toast(`已儲存 ${f}`, 'success'); };
  toolDlg.showModal();
}

function openDdlDialog() {
  const s = cur(); if (!s) return;
  const tables = allTableNames();
  toolDlg.innerHTML = `<h2>產生 DDL</h2><div class="wform"><label class="ck"><input type="checkbox" id="dlPrefix">加上 schema 前綴</label><label class="ck"><input type="checkbox" id="dlIdx" checked>包含索引</label><label class="ck"><input type="checkbox" id="dlCom" checked>包含註解</label></div><div class="picker">${tables.map((t) => `<label><input type="checkbox" class="dlTbl" value="${td.escape(t)}" checked>${td.escape(t)}</label>`).join('')}</div><div class="wfoot"><span class="spacer"></span><button class="secondary" id="dlClose">關閉</button><button id="dlRun">產生 DDL</button></div>`;
  D('#dlClose').onclick = () => toolDlg.close();
  D('#dlRun').onclick = async () => {
    const selected = [...toolDlg.querySelectorAll('.dlTbl:checked')].map((x) => x.value);
    const r = await td.invoke('tools.ddl', { sid: s.id, schema: schemaSel.value || s.schema, tables: selected, schemaPrefix: D('#dlPrefix').checked, includeIndexes: D('#dlIdx').checked, includeComments: D('#dlCom').checked });
    showSqlPreviewModal(`DDL（${r.count} 個資料表）`, r.ddl, schemaSel.value || 'schema');
  };
  toolDlg.showModal();
}

function openDbmlDialog(preselect = []) {
  const s = cur(); if (!s) return;
  const tables = allTableNames(); const pre = new Set(preselect.length ? preselect : tables);
  toolDlg.innerHTML = `<h2>產生 DBML</h2><label class="opt"><input type="checkbox" id="dbPrefix">加上 schema 前綴</label><div class="picker" style="height:22vh">${tables.map((t) => `<label><input type="checkbox" class="dbTbl" value="${td.escape(t)}" ${pre.has(t) ? 'checked' : ''}>${td.escape(t)}</label>`).join('')}</div><div id="dbOut"></div><div class="wfoot"><span class="spacer"></span><button class="secondary" id="dbClose">關閉</button><button id="dbRun">產生 DBML</button></div>`;
  D('#dbClose').onclick = () => toolDlg.close();
  D('#dbRun').onclick = async () => {
    const selected = [...toolDlg.querySelectorAll('.dbTbl:checked')].map((x) => x.value);
    const r = await td.invoke('tools.dbml', { sid: s.id, schema: schemaSel.value || s.schema, tables: selected, schemaPrefix: D('#dbPrefix').checked });
    D('#dbOut').innerHTML = `${r.skipped.length ? `<div class="xbanner warn">略過未選取的外鍵：${r.skipped.map(td.escape).join('、')}</div>` : ''}<textarea class="sqlPreview" id="dbText" style="height:220px;margin-top:8px">${td.escape(r.dbml)}</textarea><div class="wfoot"><button class="secondary" id="dbCopy">複製</button><button class="secondary" id="dbSave">存成 .dbml</button><button id="dbShare" ${ui.canShare ? '' : 'hidden'}>在 DBML 工具開啟</button></div>`;
    D('#dbCopy').onclick = async () => { await copyText(D('#dbText').value); td.toast('已複製 DBML', 'success'); };
    D('#dbSave').onclick = async () => { const f = await td.invoke('tools.saveText', { text: D('#dbText').value, name: schemaSel.value || 'schema', ext: 'dbml', label: 'DBML' }); if (f) td.toast(`已儲存 ${f}`, 'success'); };
    if (ui.canShare) D('#dbShare').onclick = async () => { const res = await td.invoke('tools.shareDbml', { text: D('#dbText').value, title: schemaSel.value || s.dbName }); if (res && res.status === 'delivered') td.toast('已傳送至 DBML 工具', 'success'); };
  };
  toolDlg.showModal();
}

function openDumpDialog(preselect = []) {
  const s = cur(); if (!s) return;
  const tables = allTableNames(); const pre = new Set(preselect.length ? preselect : tables);
  toolDlg.innerHTML = `<h2>匯出傾印檔</h2><div class="wform"><label class="ck"><input type="checkbox" id="dmSchema" checked>結構</label><label class="ck"><input type="checkbox" id="dmData" checked>資料</label><label class="ck"><input type="checkbox" id="dmPrefix">schema 前綴</label></div><div class="picker">${tables.map((t) => `<label><input type="checkbox" class="dmTbl" value="${td.escape(t)}" ${pre.has(t) ? 'checked' : ''}>${td.escape(t)}</label>`).join('')}</div><div id="dmOut"></div><div class="wfoot"><span class="spacer"></span><button class="secondary" id="dmClose">關閉</button><button id="dmRun">匯出 .sql…</button></div>`;
  D('#dmClose').onclick = () => toolDlg.close();
  D('#dmRun').onclick = async () => {
    const selected = [...toolDlg.querySelectorAll('.dmTbl:checked')].map((x) => x.value);
    const r = await td.invoke('tools.dump', { sid: s.id, schema: schemaSel.value || s.schema, tables: selected, includeSchema: D('#dmSchema').checked, includeData: D('#dmData').checked, schemaPrefix: D('#dmPrefix').checked });
    if (r) D('#dmOut').innerHTML = `<div class="xbanner ok">已匯出 ${r.tables} 個資料表：${td.escape(r.file)}</div>`;
  };
  toolDlg.showModal();
}

function wizardCreateTable() {
  const cols = [{ name: 'id', type: 'BIGINT', pk: true, identity: true, notNull: true, unique: false, default: '' }, { name: 'name', type: 'VARCHAR(100)', pk: false, identity: false, notNull: true, unique: false, default: '' }];
  const render = () => {
    toolDlg.innerHTML = `<h2>建立資料表</h2><div class="wform"><label class="grow">資料表名稱<input id="wtName" value="${td.escape(D('#wtName')?.value || 'new_table')}"></label></div><div class="wtable"><table><thead><tr><th>欄位</th><th>型別</th><th>PK</th><th>Identity</th><th>NOT NULL</th><th>UNIQUE</th><th>預設值</th><th></th></tr></thead><tbody>${cols.map((c, i) => `<tr><td><input data-i="${i}" data-f="name" value="${td.escape(c.name)}"></td><td><input data-i="${i}" data-f="type" value="${td.escape(c.type)}"></td><td><input type="checkbox" data-i="${i}" data-f="pk" ${c.pk ? 'checked' : ''}></td><td><input type="checkbox" data-i="${i}" data-f="identity" ${c.identity ? 'checked' : ''}></td><td><input type="checkbox" data-i="${i}" data-f="notNull" ${c.notNull ? 'checked' : ''}></td><td><input type="checkbox" data-i="${i}" data-f="unique" ${c.unique ? 'checked' : ''}></td><td><input data-i="${i}" data-f="default" value="${td.escape(c.default)}"></td><td><button class="ghost" data-del="${i}">×</button></td></tr>`).join('')}</tbody></table></div><button class="secondary" id="wtAdd">＋ 新增欄位</button><div class="wfoot"><span class="spacer"></span><button class="secondary" id="wtClose">取消</button><button id="wtBuild">產生 SQL</button></div>`;
    D('#wtClose').onclick = () => toolDlg.close();
    D('#wtAdd').onclick = () => { cols.push({ name: `col_${cols.length + 1}`, type: 'VARCHAR(100)', pk: false, identity: false, notNull: false, unique: false, default: '' }); render(); };
    toolDlg.querySelectorAll('[data-f]').forEach((el) => el.addEventListener('change', (ev) => { cols[Number(ev.target.dataset.i)][ev.target.dataset.f] = ev.target.type === 'checkbox' ? ev.target.checked : ev.target.value; }));
    toolDlg.querySelectorAll('[data-del]').forEach((el) => el.addEventListener('click', () => { cols.splice(Number(el.dataset.del), 1); render(); }));
    D('#wtBuild').onclick = async () => { const sql = await td.invoke('tools.build', { kind: 'createTable', spec: { name: D('#wtName').value, columns: cols } }); showSqlPreviewModal('建立資料表 SQL', sql, D('#wtName').value); };
  };
  render(); toolDlg.showModal();
}

function wizardAlterTable(pre = '') {
  const tables = allTableNames();
  toolDlg.innerHTML = `<h2>修改資料表欄位</h2><div class="wform"><label class="grow">資料表<select id="waTbl">${tables.map((t) => `<option ${t === pre ? 'selected' : ''}>${td.escape(t)}</option>`).join('')}</select></label><label>動作<select id="waOp"><option value="add">新增</option><option value="rename">改名</option><option value="drop">刪除</option></select></label><label>欄位<input id="waCol"></label><label>型別<input id="waType" value="VARCHAR(100)"></label><label>新名稱<input id="waNew"></label></div><div class="wfoot"><span class="spacer"></span><button class="secondary" id="waClose">取消</button><button id="waBuild">產生 SQL</button></div>`;
  D('#waClose').onclick = () => toolDlg.close();
  D('#waBuild').onclick = async () => {
    const op = D('#waOp').value;
    const sql = await td.invoke('tools.build', { kind: 'alterTable', spec: { table: D('#waTbl').value, ops: [op === 'add' ? { op: 'add', name: D('#waCol').value, type: D('#waType').value } : op === 'rename' ? { op: 'rename', oldName: D('#waCol').value, newName: D('#waNew').value } : { op: 'drop', name: D('#waCol').value }] } });
    showSqlPreviewModal('修改資料表 SQL', sql, D('#waTbl').value);
  };
  toolDlg.showModal();
}

function wizardCreateIndex(pre = '') {
  const tables = allTableNames();
  toolDlg.innerHTML = `<h2>建立索引</h2><div class="wform"><label class="grow">索引名稱<input id="wiName"></label><label class="grow">資料表<select id="wiTbl">${tables.map((t) => `<option ${t === pre ? 'selected' : ''}>${td.escape(t)}</option>`).join('')}</select></label><label class="grow">欄位（逗號分隔）<input id="wiCols"></label><label class="ck"><input type="checkbox" id="wiUniq">UNIQUE</label></div><div class="wfoot"><span class="spacer"></span><button class="secondary" id="wiClose">取消</button><button id="wiBuild">產生 SQL</button></div>`;
  D('#wiClose').onclick = () => toolDlg.close();
  D('#wiBuild').onclick = async () => { const sql = await td.invoke('tools.build', { kind: 'createIndex', spec: { name: D('#wiName').value, table: D('#wiTbl').value, columns: D('#wiCols').value.split(',').map((s) => s.trim()).filter(Boolean), unique: D('#wiUniq').checked } }); showSqlPreviewModal('建立索引 SQL', sql, D('#wiName').value); };
  toolDlg.showModal();
}

function wizardCreateView() {
  toolDlg.innerHTML = `<h2>建立檢視表</h2><div class="wform"><label class="grow">名稱<input id="wvName"></label></div><textarea class="sqlPreview" id="wvQuery" style="height:140px">SELECT * FROM my_table;</textarea><div class="wfoot"><span class="spacer"></span><button class="secondary" id="wvClose">取消</button><button id="wvBuild">產生 SQL</button></div>`;
  D('#wvClose').onclick = () => toolDlg.close();
  D('#wvBuild').onclick = async () => { const sql = await td.invoke('tools.build', { kind: 'createView', spec: { name: D('#wvName').value, query: D('#wvQuery').value } }); showSqlPreviewModal('建立檢視表 SQL', sql, D('#wvName').value); };
  toolDlg.showModal();
}

const TOOL_ACTIONS = { createTable: wizardCreateTable, alterTable: wizardAlterTable, createIndex: wizardCreateIndex, createView: wizardCreateView, ddl: openDdlDialog, dbml: openDbmlDialog, dump: openDumpDialog };
$('#toolsBtn').onclick = (e) => { e.stopPropagation(); $('#toolsMenu').hidden = !$('#toolsMenu').hidden; };
$('#toolsMenu').addEventListener('click', (e) => { const b = e.target.closest('[data-tool]'); if (b && TOOL_ACTIONS[b.dataset.tool]) { $('#toolsMenu').hidden = true; TOOL_ACTIONS[b.dataset.tool](); } });
