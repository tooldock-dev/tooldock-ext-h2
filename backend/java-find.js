'use strict';
/**
 * 跨平台尋找可用的 Java 執行檔與 H2 JAR。
 * 特別處理 macOS：即使 /usr/bin/java 是未安裝提示 stub，也會自動掃描
 * /Library/Java/JavaVirtualMachines、~/Library/Java/JavaVirtualMachines 與 Homebrew OpenJDK。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const BUNDLED_H2_JAR = path.join(__dirname, '..', 'vendor', 'h2-2.3.232.jar');
const BRIDGE_JAR = path.join(__dirname, '..', 'vendor', 'h2-bridge.jar');

const exe = (/** @type {string} */ dir) => path.join(dir, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(dir, d.name));
  } catch {
    return [];
  }
}

/** @param {string} [setting] @returns {{ bin: string, version: string } | null} */
function findJava(setting = '') {
  /** @type {string[]} */
  const cands = [];
  const trimmed = String(setting || '').trim();
  if (trimmed) {
    try {
      cands.push(fs.existsSync(trimmed) && fs.statSync(trimmed).isDirectory() ? exe(trimmed) : trimmed);
    } catch {
      cands.push(trimmed);
    }
  } else {
    if (process.env.JAVA_HOME) cands.push(exe(process.env.JAVA_HOME));
    if (process.platform === 'darwin') {
      try {
        const home = execFileSync('/usr/libexec/java_home', [], { timeout: 3000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        if (home) cands.push(exe(home));
      } catch { /* ignore */ }
      for (const base of ['/Library/Java/JavaVirtualMachines', path.join(os.homedir(), 'Library/Java/JavaVirtualMachines')]) {
        for (const d of listDirs(base)) {
          cands.push(exe(path.join(d, 'Contents', 'Home')));
          cands.push(exe(d));
        }
      }
      for (const base of ['/opt/homebrew/opt', '/usr/local/opt']) {
        for (const d of listDirs(base)) {
          if (/^openjdk/i.test(path.basename(d))) cands.push(exe(d));
        }
      }
    } else {
      cands.push('java');
    }
  }

  for (const bin of [...new Set(cands)]) {
    if (path.isAbsolute(bin) && !fs.existsSync(bin)) continue;
    try {
      const r = spawnSync(bin, ['-version'], {
        timeout: 5000,
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, JAVA_TOOL_OPTIONS: '' },
      });
      if (r.status === 0) {
        const text = `${r.stderr || ''}\n${r.stdout || ''}`;
        const m = /version "([^"]+)"/.exec(text);
        return { bin, version: m ? m[1] : 'unknown' };
      }
    } catch { /* next */ }
  }
  return null;
}

/** @param {string} [customJar] */
function resolveH2Jar(customJar = '') {
  const c = String(customJar || '').trim();
  if (c) {
    if (!fs.existsSync(c)) throw new Error(`找不到指定的 H2 JAR：${c}`);
    return c;
  }
  if (!fs.existsSync(BUNDLED_H2_JAR)) throw new Error(`擴充缺少內附 H2 JAR：${BUNDLED_H2_JAR}`);
  return BUNDLED_H2_JAR;
}

module.exports = { findJava, resolveH2Jar, BUNDLED_H2_JAR, BRIDGE_JAR };
