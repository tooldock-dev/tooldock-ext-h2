// @ts-check
/** H2 SQL 工具：查詢結果轉 SQL */
const sx = { result: null, cols: [], keyKind: 'all', sql: '', ticket: 0, timer: 0 };
const sxEl = (id) => /** @type {any} */ (document.getElementById(id));
const sxKind = () => document.querySelector('input[name=sxKind]:checked').value;

async function openSqlExport(result) {
  if (!result.rows.length) { td.toast('查詢結果沒有資料', 'warn'); return; }
  sx.result = result; sxEl('sxTable').value = result.tableGuess || ''; sxEl('sxDlg').showModal(); await sxLoadColumns();
}
async function sxLoadColumns() {
  const ticket = ++sx.ticket;
  const r = await td.invoke('sqlExportInfo', { sid: ui.activeSid, schema: schemaSel.value, table: sxEl('sxTable').value, columns: sx.result.columns });
  if (ticket !== sx.ticket) return;
  sx.cols = r.columns; sx.keyKind = r.keyKind;
  sxEl('sxHint').textContent = sxKind() === 'insert' ? '要寫入的欄位' : `WHERE 條件欄位（${r.keyKind === 'pk' ? '主鍵' : '全部欄位'}）`;
  sxEl('sxCols').innerHTML = sx.result.columns.map((c, i) => `<label><input type="checkbox" data-i="${i}" ${(sxKind() === 'insert' ? r.columns[i].use : r.columns[i].key) ? 'checked' : ''}>${r.columns[i].pk ? '🔑 ' : ''}${td.escape(c.name)}</label>`).join('');
  await sxGenerate();
}
async function sxGenerate() {
  const table = sxEl('sxTable').value; if (!table.trim()) return;
  const pick = (f) => sx.cols.flatMap((c, i) => (c[f] ? [i] : []));
  const r = await td.invoke('generateSql', { kind: sxKind(), table, columns: sx.result.columns, rows: sx.result.rows, use: pick('use'), keys: pick('key') });
  sx.sql = r.sql; sxEl('sxOut').value = r.sql; sxEl('sxWarn').textContent = r.warnings.join('\n'); sxEl('sxCount').textContent = `${r.count} 筆`;
}
document.querySelectorAll('input[name=sxKind]').forEach((x) => x.addEventListener('change', () => sxLoadColumns()));
sxEl('sxTable').addEventListener('input', () => { clearTimeout(sx.timer); sx.timer = setTimeout(sxLoadColumns, 300); });
sxEl('sxCols').addEventListener('change', (e) => { sx.cols[Number(e.target.dataset.i)][sxKind() === 'insert' ? 'use' : 'key'] = e.target.checked; sxGenerate(); });
sxEl('sxClose').onclick = () => sxEl('sxDlg').close();
sxEl('sxCopy').onclick = async () => { await copyText(sx.sql); td.toast('已複製 SQL', 'success'); };
sxEl('sxInsert').onclick = () => { insertSql(sx.sql); sxEl('sxDlg').close(); };
sxEl('sxSave').onclick = async () => { const f = await td.invoke('tools.saveText', { text: sx.sql, name: sxEl('sxTable').value || 'export', ext: 'sql', label: 'SQL' }); if (f) td.toast(`已儲存 ${f}`, 'success'); };
