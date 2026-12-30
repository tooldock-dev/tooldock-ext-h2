# H2 SQL 工具

ToolDock 擴充：透過輕量 Java JDBC Bridge（`vendor/h2-bridge.jar`）連線 H2 資料庫（內附 H2 `2.3.232`，亦可自訂 H2 1.4/2.x JAR）。

## 功能

- **多種連線模式**：本地檔案（`.mv.db`，支援 `AUTO_SERVER`）、遠端 TCP、記憶體模式（`mem:`）、自訂 JDBC URL；支援相容模式（Oracle / PostgreSQL / MySQL / MSSQLServer）。
- **多連線分頁**：最多同時開啟 5 條連線，各自保留編輯器內容、查詢結果、Schema 與交易狀態。
- **記住密碼**：透過 `ctx.secrets` 以作業系統鑰匙圈加密保存；空密碼（H2 預設）免輸入密碼。
- **停止與強制中斷**：送出 JDBC `Statement.cancel()` 中止執行中查詢，或強制切斷 Bridge 程序。
- **結構瀏覽、DDL、DBML 與傾印**：透過 JDBC `DatabaseMetaData` 取得資料表、檢視表、主鍵、索引與外鍵（相容 H2 1.4 與 2.x），支援一鍵「在 DBML 工具開啟」。
- **資料編輯**：在 `SAVEPOINT` 內套用新增／修改／刪除（使用主鍵或 `_ROWID_`）。
- **資料交換**：接收 `tooldock.sql` v1（預覽、試跑並回滾、拒絕 DDL、防止重複、稽核紀錄）、分享查詢結果為 `tooldock.table`。

## 開發

```bash
npm install
npm run build:bridge
npm run build:editor
npm test
npm run validate
npm run pack
```
