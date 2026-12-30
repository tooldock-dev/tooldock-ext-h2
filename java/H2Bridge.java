import java.io.*;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.sql.*;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 輕量 H2 JDBC Bridge（零外部 Java 相依）：
 * 以 UTF-8 NDJSON 透過 stdin/stdout 與 Node.js 後端通訊。
 * SQL 在單一背景執行緒執行，stdin 主執行緒可隨時處理 cancel / close。
 */
public class H2Bridge {
    private static final Object OUT_LOCK = new Object();
    private static Connection conn = null;
    private static final AtomicReference<Statement> activeStmt = new AtomicReference<>(null);
    private static final ExecutorService sqlExec = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "h2-sql-worker");
        t.setDaemon(true);
        return t;
    });

    public static void main(String[] args) throws Exception {
        try {
            Class.forName("org.h2.Driver");
        } catch (ClassNotFoundException ignored) {
            // JDBC 4 自動註冊；連線時若找不到驅動會回報錯誤
        }
        BufferedReader reader = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        String line;
        while ((line = reader.readLine()) != null) {
            line = line.trim();
            if (line.isEmpty()) continue;
            Map<String, Object> req;
            try {
                Object parsed = Json.parse(line);
                if (!(parsed instanceof Map)) continue;
                @SuppressWarnings("unchecked")
                Map<String, Object> m = (Map<String, Object>) parsed;
                req = m;
            } catch (Exception ex) {
                emit(mapOf("id", null, "ok", false, "error", "JSON 解析失敗: " + ex.getMessage()));
                continue;
            }

            Object id = req.get("id");
            String op = str(req.get("op"));
            if ("cancel".equals(op)) {
                handleCancel(id);
            } else if ("close".equals(op)) {
                handleClose(id);
                break;
            } else {
                sqlExec.submit(() -> {
                    try {
                        Map<String, Object> res = dispatch(op, req);
                        res.put("id", id);
                        emit(res);
                    } catch (SQLException se) {
                        Map<String, Object> err = new LinkedHashMap<>();
                        err.put("id", id);
                        err.put("ok", false);
                        err.put("error", se.getMessage() != null ? se.getMessage() : se.toString());
                        err.put("code", se.getSQLState() != null ? "SQLSTATE " + se.getSQLState() : "H2-" + se.getErrorCode());
                        emit(err);
                    } catch (Throwable t) {
                        Map<String, Object> err = new LinkedHashMap<>();
                        err.put("id", id);
                        err.put("ok", false);
                        err.put("error", t.getMessage() != null ? t.getMessage() : t.toString());
                        err.put("code", t.getClass().getSimpleName());
                        emit(err);
                    }
                });
            }
        }
        sqlExec.shutdownNow();
        closeConn();
    }

    private static void handleCancel(Object id) {
        Statement st = activeStmt.get();
        boolean cancelled = false;
        if (st != null) {
            try {
                st.cancel();
                cancelled = true;
            } catch (Throwable ignored) {}
        }
        emit(mapOf("id", id, "ok", true, "cancelled", cancelled));
    }

    private static void handleClose(Object id) {
        Statement st = activeStmt.get();
        if (st != null) {
            try { st.cancel(); } catch (Throwable ignored) {}
        }
        closeConn();
        emit(mapOf("id", id, "ok", true));
    }

    private static void closeConn() {
        Connection c = conn;
        conn = null;
        if (c != null) {
            try {
                if (!c.getAutoCommit()) {
                    try { c.rollback(); } catch (Throwable ignored) {}
                }
            } catch (Throwable ignored) {}
            try { c.close(); } catch (Throwable ignored) {}
        }
    }

    private static void requireConn() throws SQLException {
        if (conn == null || conn.isClosed()) throw new SQLException("尚未連線到 H2 資料庫");
    }

    private static Map<String, Object> dispatch(String op, Map<String, Object> req) throws Exception {
        switch (op) {
            case "connect": return opConnect(req);
            case "execute": return opExecute(req);
            case "commit": requireConn(); conn.commit(); return mapOf("ok", true);
            case "rollback": requireConn(); conn.rollback(); return mapOf("ok", true);
            case "setAutoCommit":
                requireConn();
                conn.setAutoCommit(bool(req.get("autoCommit")));
                return mapOf("ok", true);
            case "setSchema":
                requireConn();
                conn.setSchema(str(req.get("schema")));
                return mapOf("ok", true, "schema", conn.getSchema());
            case "meta.schemas": return opMetaSchemas();
            case "meta.objects": return opMetaObjects(str(req.get("schema")));
            case "meta.tableDetail": return opMetaTableDetail(str(req.get("schema")), str(req.get("table")));
            case "meta.tableModel": return opMetaTableModel(str(req.get("schema")), strList(req.get("tables")));
            case "meta.ddl": return opMetaDdl(str(req.get("schema")), strList(req.get("tables")), bool(req.get("withData")));
            default:
                throw new IllegalArgumentException("不支援的操作：" + op);
        }
    }

    private static Map<String, Object> opConnect(Map<String, Object> req) throws SQLException {
        closeConn();
        String url = str(req.get("url"));
        String user = req.containsKey("user") ? str(req.get("user")) : "sa";
        String password = req.containsKey("password") ? str(req.get("password")) : "";
        boolean autoCommit = bool(req.get("autoCommit"));
        conn = DriverManager.getConnection(url, user, password);
        conn.setAutoCommit(autoCommit);
        DatabaseMetaData md = conn.getMetaData();
        String schema = "PUBLIC";
        try {
            String s = conn.getSchema();
            if (s != null && !s.isEmpty()) schema = s;
        } catch (Throwable ignored) {}
        String dbName = "";
        try {
            dbName = conn.getCatalog();
            if (dbName == null) dbName = "";
        } catch (Throwable ignored) {}
        return mapOf(
            "ok", true,
            "dbName", dbName,
            "schema", schema,
            "serverVersion", md.getDatabaseProductVersion(),
            "majorVersion", md.getDatabaseMajorVersion()
        );
    }

    private static Map<String, Object> opExecute(Map<String, Object> req) throws SQLException {
        requireConn();
        String sql = str(req.get("sql"));
        List<Object> binds = list(req.get("binds"));
        int maxRows = Math.max(1, numInt(req.get("maxRows"), 500));
        int timeoutSec = Math.max(0, numInt(req.get("timeoutSeconds"), 60));
        boolean exchangeMode = bool(req.get("exchangeMode"));

        long t0 = System.currentTimeMillis();
        PreparedStatement ps = conn.prepareStatement(sql);
        activeStmt.set(ps);
        try {
            if (timeoutSec > 0) ps.setQueryTimeout(timeoutSec);
            bindParams(ps, binds);
            boolean hasResult = ps.execute();
            if (hasResult) {
                ResultSet rs = ps.getResultSet();
                try {
                    ResultSetMetaData rmd = rs.getMetaData();
                    int colCount = rmd.getColumnCount();
                    List<Map<String, Object>> columns = new ArrayList<>(colCount);
                    int[] types = new int[colCount];
                    for (int i = 1; i <= colCount; i++) {
                        int jdbcType = rmd.getColumnType(i);
                        types[i - 1] = jdbcType;
                        String typeName = rmd.getColumnTypeName(i);
                        int prec = rmd.getPrecision(i);
                        int scale = rmd.getScale(i);
                        columns.add(mapOf(
                            "name", rmd.getColumnLabel(i),
                            "type", typeName,
                            "xtype", xtypeOf(jdbcType, scale),
                            "precision", prec,
                            "scale", scale
                        ));
                    }
                    List<List<Object>> rows = new ArrayList<>();
                    boolean truncated = false;
                    while (rs.next()) {
                        if (rows.size() >= maxRows) {
                            truncated = true;
                            break;
                        }
                        List<Object> row = new ArrayList<>(colCount);
                        for (int i = 1; i <= colCount; i++) {
                            row.add(readCell(rs, i, types[i - 1], exchangeMode));
                        }
                        rows.add(row);
                    }
                    long ms = System.currentTimeMillis() - t0;
                    return mapOf(
                        "ok", true,
                        "kind", "query",
                        "columns", columns,
                        "rows", rows,
                        "truncated", truncated,
                        "ms", ms
                    );
                } finally {
                    try { rs.close(); } catch (Throwable ignored) {}
                }
            } else {
                int affected = ps.getUpdateCount();
                if (affected < 0) affected = 0;
                long ms = System.currentTimeMillis() - t0;
                return mapOf(
                    "ok", true,
                    "kind", "dml",
                    "affectedRows", affected,
                    "ms", ms
                );
            }
        } finally {
            activeStmt.compareAndSet(ps, null);
            try { ps.close(); } catch (Throwable ignored) {}
        }
    }

    @SuppressWarnings("unchecked")
    private static void bindParams(PreparedStatement ps, List<Object> binds) throws SQLException {
        for (int i = 0; i < binds.size(); i++) {
            int idx = i + 1;
            Object item = binds.get(i);
            if (!(item instanceof Map)) {
                ps.setObject(idx, item);
                continue;
            }
            Map<String, Object> b = (Map<String, Object>) item;
            String t = str(b.get("type"));
            Object v = b.get("value");
            if (v == null || "null".equals(t)) {
                ps.setNull(idx, Types.NULL);
                continue;
            }
            switch (t) {
                case "int":
                    ps.setInt(idx, v instanceof Number ? ((Number) v).intValue() : Integer.parseInt(String.valueOf(v)));
                    break;
                case "bigint":
                    ps.setLong(idx, Long.parseLong(String.valueOf(v)));
                    break;
                case "float":
                    ps.setDouble(idx, v instanceof Number ? ((Number) v).doubleValue() : Double.parseDouble(String.valueOf(v)));
                    break;
                case "decimal":
                    ps.setBigDecimal(idx, new BigDecimal(String.valueOf(v)));
                    break;
                case "bool":
                    ps.setBoolean(idx, bool(v));
                    break;
                case "date":
                    ps.setDate(idx, java.sql.Date.valueOf(String.valueOf(v).trim()));
                    break;
                case "time":
                    ps.setTime(idx, java.sql.Time.valueOf(normalizeTime(String.valueOf(v).trim())));
                    break;
                case "datetime":
                    String ds = String.valueOf(v).trim();
                    try {
                        OffsetDateTime odt = OffsetDateTime.parse(ds);
                        ps.setTimestamp(idx, Timestamp.from(odt.toInstant()));
                    } catch (Exception e1) {
                        String norm = ds.replace('T', ' ');
                        if (norm.length() == 10) norm += " 00:00:00";
                        else if (norm.length() == 16) norm += ":00";
                        ps.setTimestamp(idx, Timestamp.valueOf(norm));
                    }
                    break;
                case "binary":
                    ps.setBytes(idx, Base64.getDecoder().decode(String.valueOf(v)));
                    break;
                default:
                    ps.setString(idx, String.valueOf(v));
                    break;
            }
        }
    }

    private static String normalizeTime(String s) {
        if (s.length() == 5) return s + ":00";
        return s;
    }

    private static String xtypeOf(int jdbcType, int scale) {
        switch (jdbcType) {
            case Types.TINYINT:
            case Types.SMALLINT:
            case Types.INTEGER:
                return "int";
            case Types.BIGINT:
                return "bigint";
            case Types.FLOAT:
            case Types.REAL:
            case Types.DOUBLE:
                return "float";
            case Types.NUMERIC:
            case Types.DECIMAL:
                return scale > 0 ? "decimal" : "decimal";
            case Types.BOOLEAN:
            case Types.BIT:
                return "bool";
            case Types.DATE:
                return "date";
            case Types.TIME:
            case Types.TIME_WITH_TIMEZONE:
                return "time";
            case Types.TIMESTAMP:
            case Types.TIMESTAMP_WITH_TIMEZONE:
                return "datetime";
            case Types.BINARY:
            case Types.VARBINARY:
            case Types.LONGVARBINARY:
            case Types.BLOB:
                return "binary";
            default:
                return "string";
        }
    }

    private static Object readCell(ResultSet rs, int idx, int jdbcType, boolean exchangeMode) throws SQLException {
        switch (jdbcType) {
            case Types.TINYINT:
            case Types.SMALLINT:
            case Types.INTEGER: {
                int v = rs.getInt(idx);
                return rs.wasNull() ? null : v;
            }
            case Types.BIGINT: {
                long v = rs.getLong(idx);
                if (rs.wasNull()) return null;
                return exchangeMode ? String.valueOf(v) : (Math.abs(v) <= 9007199254740991L ? (Object) v : String.valueOf(v));
            }
            case Types.FLOAT:
            case Types.REAL:
            case Types.DOUBLE: {
                double v = rs.getDouble(idx);
                return rs.wasNull() ? null : v;
            }
            case Types.NUMERIC:
            case Types.DECIMAL: {
                BigDecimal bd = rs.getBigDecimal(idx);
                if (bd == null) return null;
                return bd.stripTrailingZeros().scale() <= 0 && !exchangeMode
                    ? bd.toPlainString()
                    : bd.toPlainString();
            }
            case Types.BOOLEAN:
            case Types.BIT: {
                boolean b = rs.getBoolean(idx);
                return rs.wasNull() ? null : b;
            }
            case Types.DATE: {
                java.sql.Date d = rs.getDate(idx);
                return d == null ? null : d.toLocalDate().toString();
            }
            case Types.TIME:
            case Types.TIME_WITH_TIMEZONE: {
                java.sql.Time t = rs.getTime(idx);
                return t == null ? null : t.toLocalTime().toString();
            }
            case Types.TIMESTAMP:
            case Types.TIMESTAMP_WITH_TIMEZONE: {
                Timestamp ts = rs.getTimestamp(idx);
                if (ts == null) return null;
                if (exchangeMode) {
                    return ts.toInstant().atZone(ZoneId.systemDefault()).format(DateTimeFormatter.ISO_OFFSET_DATE_TIME);
                }
                LocalDateTime ldt = ts.toLocalDateTime();
                return ldt.format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss" + (ldt.getNano() > 0 ? ".SSS" : "")));
            }
            case Types.BINARY:
            case Types.VARBINARY:
            case Types.LONGVARBINARY:
            case Types.BLOB: {
                byte[] bytes = rs.getBytes(idx);
                if (bytes == null) return null;
                if (exchangeMode) return Base64.getEncoder().encodeToString(bytes);
                if (bytes.length <= 32) {
                    StringBuilder sb = new StringBuilder("0x");
                    for (byte by : bytes) sb.append(String.format("%02X", by));
                    return sb.toString();
                }
                return "<BLOB " + bytes.length + " bytes>";
            }
            case Types.CLOB:
            case Types.NCLOB: {
                Clob clob = rs.getClob(idx);
                if (clob == null) return null;
                long len = Math.min(clob.length(), 1024L * 1024L);
                String s = clob.getSubString(1, (int) len);
                try { clob.free(); } catch (Throwable ignored) {}
                return s;
            }
            default: {
                Object obj = rs.getObject(idx);
                if (obj == null) return null;
                if (obj instanceof byte[]) {
                    byte[] bytes = (byte[]) obj;
                    if (exchangeMode) return Base64.getEncoder().encodeToString(bytes);
                    return "<BLOB " + bytes.length + " bytes>";
                }
                return String.valueOf(obj);
            }
        }
    }

    private static Map<String, Object> opMetaSchemas() throws SQLException {
        requireConn();
        List<String> schemas = new ArrayList<>();
        try (ResultSet rs = conn.getMetaData().getSchemas()) {
            while (rs.next()) {
                schemas.add(rs.getString("TABLE_SCHEM"));
            }
        }
        String current = "PUBLIC";
        try {
            String s = conn.getSchema();
            if (s != null && !s.isEmpty()) current = s;
        } catch (Throwable ignored) {}
        return mapOf("ok", true, "schemas", schemas, "currentSchema", current);
    }

    private static Map<String, Object> opMetaObjects(String schema) throws SQLException {
        requireConn();
        String sch = (schema == null || schema.isEmpty()) ? conn.getSchema() : schema;
        List<Map<String, Object>> out = new ArrayList<>();
        DatabaseMetaData md = conn.getMetaData();
        try (ResultSet rs = md.getTables(null, sch, "%", new String[]{"TABLE", "BASE TABLE", "VIEW"})) {
            while (rs.next()) {
                String name = rs.getString("TABLE_NAME");
                String rawType = rs.getString("TABLE_TYPE");
                String type = (rawType != null && rawType.toUpperCase().contains("VIEW")) ? "VIEW" : "TABLE";
                String remarks = rs.getString("REMARKS");
                Long count = null;
                if ("TABLE".equals(type)) {
                    try (Statement s = conn.createStatement()) {
                        s.setQueryTimeout(5);
                        try (ResultSet cr = s.executeQuery("SELECT COUNT(*) FROM " + quoteId(sch) + "." + quoteId(name))) {
                            if (cr.next()) count = cr.getLong(1);
                        }
                    } catch (Throwable ignored) {}
                }
                out.add(mapOf(
                    "NAME", name,
                    "TYPE", type,
                    "NUM_ROWS", count,
                    "COMMENTS", remarks,
                    "STATUS", "VALID"
                ));
            }
        }
        // 相容 H2 1.4 與 2.x 的 Sequences / Triggers 查詢
        try (PreparedStatement ps = conn.prepareStatement("SELECT SEQUENCE_NAME FROM INFORMATION_SCHEMA.SEQUENCES WHERE SEQUENCE_SCHEMA = ? ORDER BY SEQUENCE_NAME")) {
            ps.setString(1, sch);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    out.add(mapOf("NAME", rs.getString(1), "TYPE", "SEQUENCE", "NUM_ROWS", null, "COMMENTS", null, "STATUS", "VALID"));
                }
            }
        } catch (Throwable ignored) {}
        try (PreparedStatement ps = conn.prepareStatement("SELECT TRIGGER_NAME FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME")) {
            ps.setString(1, sch);
            try (ResultSet rs = ps.executeQuery()) {
                while (rs.next()) {
                    out.add(mapOf("NAME", rs.getString(1), "TYPE", "TRIGGER", "NUM_ROWS", null, "COMMENTS", null, "STATUS", "VALID"));
                }
            }
        } catch (Throwable ignored) {}
        out.sort((a, b) -> {
            int o1 = typeOrder(str(a.get("TYPE")));
            int o2 = typeOrder(str(b.get("TYPE")));
            if (o1 != o2) return Integer.compare(o1, o2);
            return str(a.get("NAME")).compareToIgnoreCase(str(b.get("NAME")));
        });
        return mapOf("ok", true, "objects", out);
    }

    private static int typeOrder(String t) {
        switch (t) {
            case "TABLE": return 1;
            case "VIEW": return 2;
            case "SEQUENCE": return 3;
            case "TRIGGER": return 4;
            default: return 5;
        }
    }

    private static Map<String, Object> buildSingleTableModel(String schema, String table) throws SQLException {
        DatabaseMetaData md = conn.getMetaData();
        String comment = "";
        try (ResultSet rs = md.getTables(null, schema, table, null)) {
            if (rs.next()) {
                String r = rs.getString("REMARKS");
                if (r != null) comment = r;
            }
        }
        Map<String, Integer> pkMap = new HashMap<>();
        try (ResultSet rs = md.getPrimaryKeys(null, schema, table)) {
            while (rs.next()) {
                pkMap.put(rs.getString("COLUMN_NAME"), (int) rs.getShort("KEY_SEQ"));
            }
        }
        List<Map<String, Object>> cols = new ArrayList<>();
        try (ResultSet rs = md.getColumns(null, schema, table, "%")) {
            while (rs.next()) {
                String colName = rs.getString("COLUMN_NAME");
                String typeName = rs.getString("TYPE_NAME");
                int size = rs.getInt("COLUMN_SIZE");
                int digits = rs.getInt("DECIMAL_DIGITS");
                boolean digitsNull = rs.wasNull();
                String fullType = formatColType(typeName, size, digitsNull ? null : digits);
                boolean nullable = rs.getInt("NULLABLE") != DatabaseMetaData.columnNoNulls;
                String def = rs.getString("COLUMN_DEF");
                String rem = rs.getString("REMARKS");
                boolean isAuto = false;
                try { isAuto = "YES".equalsIgnoreCase(rs.getString("IS_AUTOINCREMENT")); } catch (Throwable ignored) {}
                int pkOrd = pkMap.getOrDefault(colName, 0);
                cols.add(mapOf(
                    "name", colName,
                    "type", fullType,
                    "nullable", nullable && pkOrd == 0,
                    "default", def,
                    "comment", rem == null ? "" : rem,
                    "pk", pkOrd > 0,
                    "pkOrder", pkOrd,
                    "identity", isAuto
                ));
            }
        }
        List<String> pk = new ArrayList<>(pkMap.keySet());
        pk.sort(Comparator.comparingInt(pkMap::get));

        Map<String, List<String[]>> idxMap = new LinkedHashMap<>();
        Map<String, Boolean> idxUniq = new HashMap<>();
        try (ResultSet rs = md.getIndexInfo(null, schema, table, false, true)) {
            while (rs.next()) {
                String idxName = rs.getString("INDEX_NAME");
                String colName = rs.getString("COLUMN_NAME");
                if (idxName == null || colName == null) continue;
                if (idxName.startsWith("PRIMARY_KEY")) continue;
                boolean unique = !rs.getBoolean("NON_UNIQUE");
                int ord = rs.getShort("ORDINAL_POSITION");
                idxMap.computeIfAbsent(idxName, k -> new ArrayList<>()).add(new String[]{String.valueOf(ord), colName});
                idxUniq.put(idxName, unique);
            }
        } catch (Throwable ignored) {}
        List<Map<String, Object>> uniques = new ArrayList<>();
        List<Map<String, Object>> indexes = new ArrayList<>();
        for (Map.Entry<String, List<String[]>> e : idxMap.entrySet()) {
            List<String[]> parts = e.getValue();
            parts.sort(Comparator.comparingInt(a -> Integer.parseInt(a[0])));
            List<String> idxCols = new ArrayList<>();
            for (String[] p : parts) idxCols.add(p[1]);
            boolean uniq = Boolean.TRUE.equals(idxUniq.get(e.getKey()));
            if (uniq && e.getKey().toUpperCase().startsWith("CONSTRAINT_INDEX")) {
                uniques.add(mapOf("name", e.getKey(), "columns", idxCols));
            } else {
                indexes.add(mapOf("name", e.getKey(), "unique", uniq, "columns", idxCols));
            }
        }

        Map<String, List<Map<String, Object>>> fkGroups = new LinkedHashMap<>();
        try (ResultSet rs = md.getImportedKeys(null, schema, table)) {
            while (rs.next()) {
                String fkName = rs.getString("FK_NAME");
                if (fkName == null || fkName.isEmpty()) fkName = "fk_" + table + "_" + rs.getString("PKTABLE_NAME");
                int seq = rs.getShort("KEY_SEQ");
                int delRule = rs.getShort("DELETE_RULE");
                int updRule = rs.getShort("UPDATE_RULE");
                fkGroups.computeIfAbsent(fkName, k -> new ArrayList<>()).add(mapOf(
                    "seq", seq,
                    "fkCol", rs.getString("FKCOLUMN_NAME"),
                    "pkSchema", rs.getString("PKTABLE_SCHEM"),
                    "pkTable", rs.getString("PKTABLE_NAME"),
                    "pkCol", rs.getString("PKCOLUMN_NAME"),
                    "deleteRule", fkRuleName(delRule),
                    "updateRule", fkRuleName(updRule)
                ));
            }
        } catch (Throwable ignored) {}
        List<Map<String, Object>> fks = new ArrayList<>();
        for (Map.Entry<String, List<Map<String, Object>>> e : fkGroups.entrySet()) {
            List<Map<String, Object>> list = e.getValue();
            list.sort(Comparator.comparingInt(m -> numInt(m.get("seq"), 0)));
            List<String> fkCols = new ArrayList<>();
            List<String> refCols = new ArrayList<>();
            for (Map<String, Object> m : list) {
                fkCols.add(str(m.get("fkCol")));
                refCols.add(str(m.get("pkCol")));
            }
            Map<String, Object> first = list.get(0);
            fks.add(mapOf(
                "name", e.getKey(),
                "columns", fkCols,
                "refOwner", str(first.get("pkSchema")),
                "refTable", str(first.get("pkTable")),
                "refColumns", refCols,
                "deleteRule", str(first.get("deleteRule")),
                "updateRule", str(first.get("updateRule"))
            ));
        }
        return mapOf(
            "owner", schema,
            "name", table,
            "comment", comment,
            "columns", cols,
            "pk", pk,
            "uniques", uniques,
            "indexes", indexes,
            "fks", fks
        );
    }

    private static String fkRuleName(int rule) {
        switch (rule) {
            case DatabaseMetaData.importedKeyCascade: return "CASCADE";
            case DatabaseMetaData.importedKeySetNull: return "SET NULL";
            case DatabaseMetaData.importedKeyRestrict: return "RESTRICT";
            case DatabaseMetaData.importedKeySetDefault: return "SET DEFAULT";
            default: return "NO ACTION";
        }
    }

    private static String formatColType(String raw, int size, Integer digits) {
        if (raw == null) return "VARCHAR";
        String u = raw.toUpperCase();
        if (u.contains("CHARACTER VARYING") || u.equals("VARCHAR") || u.equals("CHAR") || u.equals("CHARACTER")) {
            return size > 0 && size < 100000000 ? raw + "(" + size + ")" : raw;
        }
        if (u.equals("NUMERIC") || u.equals("DECIMAL")) {
            if (size > 0) return digits != null && digits > 0 ? raw + "(" + size + "," + digits + ")" : raw + "(" + size + ")";
        }
        return raw;
    }

    private static Map<String, Object> opMetaTableDetail(String schema, String table) throws SQLException {
        requireConn();
        String sch = (schema == null || schema.isEmpty()) ? conn.getSchema() : schema;
        return mapOf("ok", true, "table", buildSingleTableModel(sch, table));
    }

    private static Map<String, Object> opMetaTableModel(String schema, List<String> tables) throws SQLException {
        requireConn();
        String sch = (schema == null || schema.isEmpty()) ? conn.getSchema() : schema;
        List<Map<String, Object>> out = new ArrayList<>();
        for (String t : tables) {
            out.add(buildSingleTableModel(sch, t));
        }
        return mapOf("ok", true, "tables", out);
    }

    private static Map<String, Object> opMetaDdl(String schema, List<String> tables, boolean withData) throws SQLException {
        requireConn();
        String sch = (schema == null || schema.isEmpty()) ? conn.getSchema() : schema;
        String sql = withData ? "SCRIPT SIMPLE" : "SCRIPT SIMPLE NODATA";
        StringBuilder sb = new StringBuilder();
        try (Statement st = conn.createStatement(); ResultSet rs = st.executeQuery(sql)) {
            while (rs.next()) {
                sb.append(rs.getString(1)).append('\n');
            }
        }
        return mapOf("ok", true, "schema", sch, "script", sb.toString());
    }

    private static String quoteId(String s) {
        return "\"" + s.replace("\"", "\"\"") + "\"";
    }

    private static void emit(Map<String, Object> obj) {
        String json = Json.stringify(obj);
        synchronized (OUT_LOCK) {
            System.out.println(json);
            System.out.flush();
        }
    }

    private static Map<String, Object> mapOf(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i < kv.length; i += 2) {
            m.put(String.valueOf(kv[i]), kv[i + 1]);
        }
        return m;
    }

    private static String str(Object o) { return o == null ? "" : String.valueOf(o); }
    private static boolean bool(Object o) {
        if (o instanceof Boolean) return (Boolean) o;
        if (o instanceof Number) return ((Number) o).intValue() != 0;
        return "true".equalsIgnoreCase(String.valueOf(o));
    }
    private static int numInt(Object o, int def) {
        if (o instanceof Number) return ((Number) o).intValue();
        if (o == null) return def;
        try { return Integer.parseInt(String.valueOf(o)); } catch (Exception e) { return def; }
    }
    @SuppressWarnings("unchecked")
    private static List<Object> list(Object o) {
        return o instanceof List ? (List<Object>) o : Collections.emptyList();
    }
    private static List<String> strList(Object o) {
        List<Object> raw = list(o);
        List<String> out = new ArrayList<>(raw.size());
        for (Object x : raw) out.add(String.valueOf(x));
        return out;
    }

    /* ───────── 精簡 RFC 8259 JSON 解析與序列化 ───────── */
    static class Json {
        private final String s;
        private int p = 0;
        private Json(String s) { this.s = s; }

        static Object parse(String s) {
            Json j = new Json(s);
            Object v = j.readValue();
            j.skipWs();
            if (j.p != j.s.length()) throw new IllegalArgumentException("Unexpected trailing char at " + j.p);
            return v;
        }

        private void skipWs() {
            while (p < s.length()) {
                char c = s.charAt(p);
                if (c == ' ' || c == '\t' || c == '\r' || c == '\n') p++;
                else break;
            }
        }

        private Object readValue() {
            skipWs();
            if (p >= s.length()) throw new IllegalArgumentException("Unexpected EOF");
            char c = s.charAt(p);
            if (c == '{') return readObject();
            if (c == '[') return readArray();
            if (c == '"') return readString();
            if (c == 't') { expect("true"); return Boolean.TRUE; }
            if (c == 'f') { expect("false"); return Boolean.FALSE; }
            if (c == 'n') { expect("null"); return null; }
            return readNumber();
        }

        private void expect(String lit) {
            if (!s.startsWith(lit, p)) throw new IllegalArgumentException("Expected " + lit + " at " + p);
            p += lit.length();
        }

        private Map<String, Object> readObject() {
            p++;
            Map<String, Object> m = new LinkedHashMap<>();
            skipWs();
            if (p < s.length() && s.charAt(p) == '}') { p++; return m; }
            while (true) {
                skipWs();
                String k = readString();
                skipWs();
                if (p >= s.length() || s.charAt(p) != ':') throw new IllegalArgumentException("Expected ':' at " + p);
                p++;
                Object v = readValue();
                m.put(k, v);
                skipWs();
                char c = s.charAt(p++);
                if (c == '}') break;
                if (c != ',') throw new IllegalArgumentException("Expected ',' or '}' at " + (p - 1));
            }
            return m;
        }

        private List<Object> readArray() {
            p++;
            List<Object> arr = new ArrayList<>();
            skipWs();
            if (p < s.length() && s.charAt(p) == ']') { p++; return arr; }
            while (true) {
                arr.add(readValue());
                skipWs();
                char c = s.charAt(p++);
                if (c == ']') break;
                if (c != ',') throw new IllegalArgumentException("Expected ',' or ']' at " + (p - 1));
            }
            return arr;
        }

        private String readString() {
            if (s.charAt(p) != '"') throw new IllegalArgumentException("Expected '\"' at " + p);
            p++;
            StringBuilder sb = new StringBuilder();
            while (p < s.length()) {
                char c = s.charAt(p++);
                if (c == '"') return sb.toString();
                if (c == '\\') {
                    char e = s.charAt(p++);
                    switch (e) {
                        case '"': sb.append('"'); break;
                        case '\\': sb.append('\\'); break;
                        case '/': sb.append('/'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'n': sb.append('\n'); break;
                        case 'r': sb.append('\r'); break;
                        case 't': sb.append('\t'); break;
                        case 'u':
                            String hex = s.substring(p, p + 4);
                            sb.append((char) Integer.parseInt(hex, 16));
                            p += 4;
                            break;
                        default: sb.append(e);
                    }
                } else {
                    sb.append(c);
                }
            }
            throw new IllegalArgumentException("Unterminated string");
        }

        private Number readNumber() {
            int start = p;
            if (s.charAt(p) == '-') p++;
            while (p < s.length() && Character.isDigit(s.charAt(p))) p++;
            boolean isFloat = false;
            if (p < s.length() && s.charAt(p) == '.') {
                isFloat = true;
                p++;
                while (p < s.length() && Character.isDigit(s.charAt(p))) p++;
            }
            if (p < s.length() && (s.charAt(p) == 'e' || s.charAt(p) == 'E')) {
                isFloat = true;
                p++;
                if (p < s.length() && (s.charAt(p) == '+' || s.charAt(p) == '-')) p++;
                while (p < s.length() && Character.isDigit(s.charAt(p))) p++;
            }
            String num = s.substring(start, p);
            if (isFloat) return Double.parseDouble(num);
            long lv = Long.parseLong(num);
            if (lv >= Integer.MIN_VALUE && lv <= Integer.MAX_VALUE) return (int) lv;
            return lv;
        }

        static String stringify(Object v) {
            StringBuilder sb = new StringBuilder();
            write(sb, v);
            return sb.toString();
        }

        private static void write(StringBuilder sb, Object v) {
            if (v == null) { sb.append("null"); return; }
            if (v instanceof Boolean) { sb.append(v); return; }
            if (v instanceof Number) {
                if (v instanceof Double && (((Double) v).isNaN() || ((Double) v).isInfinite())) {
                    sb.append("null");
                } else {
                    sb.append(v);
                }
                return;
            }
            if (v instanceof String) {
                writeString(sb, (String) v);
                return;
            }
            if (v instanceof Map) {
                sb.append('{');
                boolean first = true;
                for (Map.Entry<?, ?> e : ((Map<?, ?>) v).entrySet()) {
                    if (!first) sb.append(',');
                    first = false;
                    writeString(sb, String.valueOf(e.getKey()));
                    sb.append(':');
                    write(sb, e.getValue());
                }
                sb.append('}');
                return;
            }
            if (v instanceof Iterable) {
                sb.append('[');
                boolean first = true;
                for (Object item : (Iterable<?>) v) {
                    if (!first) sb.append(',');
                    first = false;
                    write(sb, item);
                }
                sb.append(']');
                return;
            }
            writeString(sb, String.valueOf(v));
        }

        private static void writeString(StringBuilder sb, String s) {
            sb.append('"');
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '"': sb.append("\\\""); break;
                    case '\\': sb.append("\\\\"); break;
                    case '\b': sb.append("\\b"); break;
                    case '\f': sb.append("\\f"); break;
                    case '\n': sb.append("\\n"); break;
                    case '\r': sb.append("\\r"); break;
                    case '\t': sb.append("\\t"); break;
                    default:
                        if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                        else sb.append(c);
                }
            }
            sb.append('"');
        }
    }
}
