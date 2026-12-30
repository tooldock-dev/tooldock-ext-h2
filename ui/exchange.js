// @ts-check
/** H2 SQL 工具：接收 tooldock.sql */
const xui = { list: [], key: null, inputs: new Map() };
const esc = (v) => td.escape(v == null ? '' : String(v));

function showImportCol(on) {
  $('#mainCol').hidden = on;
  $('#importCol').hidden = !on;
  if (!on) { xui.key = null; renderImportList(); }
}

async function loadImports() {
  try { xui.list = await td.invoke('exchange.list'); } catch { xui.list = []; }
  renderImportList();
}

function renderImportList() {
  const pending = xui.list.filter((x) => x.status === 'pending').length;
  const count = $('#importCount');
  count.hidden = !pending; count.textContent = String(pending);
  const map = { pending: ['待確認', 'warn'], imported: ['已執行', 'ok'], rejected: ['未執行', 'err'], cancelled: ['已取消', ''] };
  $('#importList').innerHTML = xui.list.length ? xui.list.map((x) => {
    const [t, c] = map[x.status] || map.pending;
    return `<div class="imp ${x.key === xui.key ? 'sel' : ''}" data-key="${esc(x.key)}"><span>⇄</span><span class="t">${esc(x.title)}</span><span class="${c}">${esc(t)}</span></div>`;
  }).join('') : '<div class="sideEmpty">其他工具分享的 SQL 會出現在這裡。</div>';
}

$('#importList').addEventListener('click', (e) => { const el = e.target.closest('.imp[data-key]'); if (el) openImport(el.dataset.key); });
$('#openTdx').onclick = () => td.invoke('exchange.importFile').catch((err) => td.toast(msgOf(err), 'error'));
$('#showAudit').onclick = async () => {
  showImportCol(true);
  const entries = await td.invoke('exchange.audit');
  $('#importCol').innerHTML = `<div class="row" style="justify-content:space-between"><h1>稽核紀錄</h1><button class="secondary" id="xBack">返回</button></div>${entries.length ? `<table class="grid"><thead><tr><th>時間</th><th>標題</th><th>連線</th><th>結果</th><th>說明</th></tr></thead><tbody>${entries.map((e) => `<tr><td>${esc(e.at)}</td><td>${esc(e.title)}</td><td>${esc(e.connection || '')}</td><td>${esc(e.result)}</td><td>${esc(e.message)}</td></tr>`).join('')}</tbody></table>` : '<div class="empty">尚無稽核紀錄</div>'}`;
  $('#xBack').onclick = () => showImportCol(false);
};

async function openImport(key) {
  xui.key = key; showImportCol(true); renderImportList();
  try { renderImportDetail(await td.invoke('exchange.detail', key)); } catch (err) { td.toast(msgOf(err), 'error'); }
}

function renderImportDetail(d) {
  const inp = xui.inputs.get(d.key) || { connectionId: d.suggestedConnectionId || (d.profiles[0] && d.profiles[0].id) || '', prompts: {}, password: '', confirmDuplicate: false };
  xui.inputs.set(d.key, inp);
  const prof = d.profiles.find((p) => p.id === inp.connectionId);
  const needPw = prof && !prof.hasPassword;
  const promptParams = (d.params || []).filter((p) => p.from === 'prompt');
  $('#importCol').innerHTML = `<div class="row" style="justify-content:space-between"><h1>${esc(d.title)}</h1><button class="secondary" id="xBack">返回</button></div>
    ${d.blocked.length ? `<div class="xbanner err">${d.blocked.map(esc).join('<br>')}</div>` : ''}
    ${d.dialectWarning ? `<div class="xbanner warn">${esc(d.dialectWarning)}</div>` : ''}
    ${d.duplicate ? `<div class="xbanner warn">此交換包已匯入過。<label style="margin-left:8px"><input type="checkbox" id="xDup" ${inp.confirmDuplicate ? 'checked' : ''}>仍要再次執行</label></div>` : ''}
    <dl class="kv"><dt>連線設定</dt><dd><select id="xConn">${d.profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === inp.connectionId ? 'selected' : ''}>${esc(p.name)}（${esc(p.target)}）</option>`).join('')}</select></dd>${needPw ? `<dt>密碼</dt><dd><input type="password" id="xPw" value="${esc(inp.password)}"></dd>` : ''}</dl>
    ${promptParams.map((p) => `<div class="f"><label>${esc(p.label || p.name)}</label><input class="xPrompt" data-name="${esc(p.name)}" value="${esc(inp.prompts[p.name] || '')}"></div>`).join('')}
    ${d.statements.map((st) => `<div class="stmt"><div class="hd"><b>${esc(st.id)}</b><span class="badge">${esc(st.category)}</span></div><pre>${esc(st.sql)}</pre></div>`).join('')}
    ${d.dry ? `<div class="xbanner ${d.dry.data.error ? 'err' : 'ok'}">${d.dry.data.error ? `試跑失敗：${esc(d.dry.data.error)}` : `試跑成功（已回滾），影響 ${d.dry.data.totalAffectedRows} 筆`}</div>` : ''}
    ${d.result ? `<div class="xbanner ${d.result.error ? 'err' : 'ok'}">${d.result.error ? `執行失敗：${esc(d.result.error)}` : `執行完成，影響 ${d.result.totalAffectedRows} 筆`}</div>` : ''}
    <div class="xactions">${d.status === 'pending' ? `<button class="danger" id="xReject">拒絕</button><span class="spacer"></span><button class="secondary" id="xDry" ${d.blocked.length ? 'disabled' : ''}>試跑</button><button id="xExec" ${d.blocked.length ? 'disabled' : ''}>確認執行</button>` : `<span class="spacer"></span><button class="secondary" id="xDismiss">移除</button>`}</div>`;
  $('#xBack').onclick = () => showImportCol(false);
  if ($('#xConn')) $('#xConn').onchange = (e) => { inp.connectionId = e.target.value; renderImportDetail(d); };
  if ($('#xPw')) $('#xPw').oninput = (e) => { inp.password = e.target.value; };
  if ($('#xDup')) $('#xDup').onchange = (e) => { inp.confirmDuplicate = e.target.checked; };
  document.querySelectorAll('.xPrompt').forEach((el) => el.addEventListener('input', (e) => { inp.prompts[e.target.dataset.name] = e.target.value; }));
  if ($('#xReject')) $('#xReject').onclick = async () => { await td.invoke('exchange.reject', d.key); loadImports(); openImport(d.key); };
  if ($('#xDismiss')) $('#xDismiss').onclick = async () => { await td.invoke('exchange.dismiss', d.key); loadImports(); showImportCol(false); };
  if ($('#xDry')) $('#xDry').onclick = async () => { try { renderImportDetail(await td.invoke('exchange.dryRun', d.key, inp)); } catch (err) { td.toast(msgOf(err), 'error'); } };
  if ($('#xExec')) $('#xExec').onclick = async () => { try { renderImportDetail(await td.invoke('exchange.execute', d.key, inp)); loadImports(); } catch (err) { td.toast(msgOf(err), 'error'); } };
}

td.on('exchange.changed', () => { loadImports(); if (xui.key) td.invoke('exchange.detail', xui.key).then(renderImportDetail).catch(() => {}); });
