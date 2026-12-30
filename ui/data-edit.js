// @ts-check
/** H2 SQL 工具：資料編輯（SAVEPOINT） */
const editDirty = (r) => !!r && r.kind === 'edit' && (r.inserts.length > 0 || r.rows.some((x) => x.deleted || Object.keys(x.edits).length > 0));
const editCount = (r) => r.inserts.length + r.rows.filter((x) => x.deleted || Object.keys(x.edits).length).length;

async function fetchEdit(sid, q) {
  let r = await td.invoke('editLoad', { sid, ...q });
  if (r.needBinds) { const binds = await askBinds(r.needBinds); if (!binds) return null; r = await td.invoke('editLoad', { sid, ...q, binds }); }
  return { ok: true, kind: 'edit', schema: r.schema, table: q.table, alias: q.alias, tail: q.tail, binds: r.binds, keyType: r.keyType, keyCols: r.keyCols, columns: r.columns, rows: r.rows.map((x) => ({ ...x, edits: {}, deleted: false })), inserts: [] };
}

async function openEdit(q) {
  if (!ui.activeSid) return;
  try {
    const st = await fetchEdit(ui.activeSid, q); if (!st) return;
    ui.results = [...ui.results.filter((x) => x.kind !== 'edit'), st];
    ui.active = ui.results.length - 1; renderResults();
  } catch (err) { td.dialog.message({ type: 'error', message: `無法編輯 ${q.table}`, detail: msgOf(err) }); }
}

function renderEdit(r) {
  const cv = (row, c, ci) => (row.isNew ? row.values[c.name] : (c.name in row.edits ? row.edits[c.name] : row.values[ci]));
  const head = `<tr><th>#</th><th></th>${r.columns.map((c) => `<th>${c.pk ? '🔑 ' : ''}${td.escape(c.name)}<span class="t">${td.escape(c.type)}</span></th>`).join('')}</tr>`;
  const rowHtml = (row, key, no) => `<tr class="${row.isNew ? 'new' : row.deleted ? 'del' : ''}" data-r="${key}"><td class="rn">${no}</td><td><button class="ghost" data-act="${row.isNew ? 'drop' : row.deleted ? 'restore' : 'delete'}">${row.isNew ? '移除' : row.deleted ? '復原' : '刪除'}</button></td>${r.columns.map((c, ci) => {
    const v = cv(row, c, ci);
    return `<td class="ed ${!row.isNew && c.name in row.edits ? 'changed' : ''} ${v == null ? 'null' : ''}" data-c="${ci}">${v === undefined ? (c.generated ? '自動' : '預設') : v === null ? 'NULL' : td.escape(v)}</td>`;
  }).join('')}</tr>`;
  $('#pane').innerHTML = `<div class="editBar"><code>${td.escape(r.schema)}.${td.escape(r.table)}</code><input id="edTail" value="${td.escape(r.tail)}" placeholder="WHERE ... ORDER BY ..."><button class="secondary" id="edReload">重查</button><button class="secondary" id="edAdd">＋ 新增一列</button><button id="edSave" ${editDirty(r) ? '' : 'disabled'}>儲存 (${editCount(r)})</button></div><table class="grid edit"><thead>${head}</thead><tbody>${r.inserts.map((x, i) => rowHtml(x, `n${i}`, '＋')).join('')}${r.rows.map((x, i) => rowHtml(x, String(i), i + 1)).join('')}</tbody></table>`;
  $('#edReload').onclick = async () => { const s = await fetchEdit(ui.activeSid, { schema: r.schema, table: r.table, alias: r.alias, tail: $('#edTail').value, binds: null }); if (s) { ui.results[ui.active] = s; renderResults(); } };
  $('#edAdd').onclick = () => { r.inserts.unshift({ isNew: true, values: {} }); renderResults(); };
  $('#edSave').onclick = async () => {
    const payload = { schema: r.schema, table: r.table, keyType: r.keyType, keyCols: r.keyCols, columns: r.columns, inserts: r.inserts.map((x) => ({ values: x.values })), updates: r.rows.filter((x) => !x.deleted && Object.keys(x.edits).length).map((x) => ({ key: x.key, changes: x.edits })), deletes: r.rows.filter((x) => x.deleted).map((x) => ({ key: x.key })) };
    const pv = await td.invoke('editPreview', payload);
    const ed = $('#edDlg');
    $('#edSummary').textContent = `將執行 ${pv.count} 個指令（於 SAVEPOINT 內執行，失敗自動回復）`;
    $('#edSql').value = pv.sql;
    $('#edCopy').onclick = async () => { await copyText(pv.sql); td.toast('已複製', 'success'); };
    $('#edCancel').onclick = () => ed.close();
    $('#edRun').onclick = async () => {
      try {
        const res = await td.invoke('editApply', { sid: ui.activeSid, ...payload });
        ed.close(); applyState(res.state); td.toast(`已套用 ${res.count} 項變更`, 'success');
        const reloaded = await fetchEdit(ui.activeSid, { schema: r.schema, table: r.table, alias: r.alias, tail: r.tail, binds: r.binds });
        if (reloaded) { ui.results[ui.active] = reloaded; renderResults(); }
        refreshObjects();
      } catch (err) { td.dialog.message({ type: 'error', message: '儲存失敗', detail: msgOf(err) }); }
    };
    ed.showModal();
  };
  $('#pane table.edit').addEventListener('click', (e) => {
    const tr = e.target.closest('tr[data-r]'); if (!tr) return;
    const rk = tr.dataset.r; const isNew = rk.startsWith('n');
    const row = isNew ? r.inserts[Number(rk.slice(1))] : r.rows[Number(rk)];
    const act = e.target.dataset.act;
    if (act === 'delete') { row.deleted = true; renderResults(); return; }
    if (act === 'restore') { row.deleted = false; renderResults(); return; }
    if (act === 'drop') { r.inserts.splice(Number(rk.slice(1)), 1); renderResults(); return; }
    const tdEl = e.target.closest('td.ed[data-c]'); if (!tdEl || tdEl.classList.contains('editing') || row.deleted) return;
    const ci = Number(tdEl.dataset.c); const c = r.columns[ci];
    const ta = document.createElement('textarea');
    ta.value = cv(row, c, ci) == null ? '' : String(cv(row, c, ci));
    tdEl.classList.add('editing'); tdEl.innerHTML = ''; tdEl.appendChild(ta); ta.focus(); ta.select();
    const finish = (save) => { if (save) { const nv = ta.value === '' ? null : ta.value; if (row.isNew) row.values[c.name] = nv; else if (nv === row.values[ci]) delete row.edits[c.name]; else row.edits[c.name] = nv; } renderResults(); };
    ta.onblur = () => finish(true);
    ta.onkeydown = (ev) => { if (ev.key === 'Escape') { ta.onblur = null; finish(false); } else if (ev.key === 'Enter' && !ev.shiftKey) { ev.preventDefault(); ta.blur(); } };
  });
}
