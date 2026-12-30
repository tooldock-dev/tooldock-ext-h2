'use strict';
/**
 * 編譯 java/H2Bridge.java（--release 11）並打包成 vendor/h2-bridge.jar。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { findJava } = require('../backend/java-find');

const root = path.join(__dirname, '..');
const src = path.join(root, 'java', 'H2Bridge.java');
const outJar = path.join(root, 'vendor', 'h2-bridge.jar');

const java = findJava(process.env.JAVA_PATH || '');
if (!java) {
  console.error('找不到可用的 JDK，請安裝 Java 11+ 或設定 JAVA_HOME / JAVA_PATH');
  process.exit(1);
}
const binDir = path.dirname(java.bin);
const javac = path.join(binDir, process.platform === 'win32' ? 'javac.exe' : 'javac');
const jar = path.join(binDir, process.platform === 'win32' ? 'jar.exe' : 'jar');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h2-bridge-build-'));
try {
  execFileSync(javac, ['--release', '11', '-encoding', 'UTF-8', '-d', tmp, src], { stdio: 'inherit' });
  fs.mkdirSync(path.dirname(outJar), { recursive: true });
  execFileSync(jar, ['--create', '--file', outJar, '--main-class', 'H2Bridge', '-C', tmp, '.'], { stdio: 'inherit' });
  console.log(`✔ 已建置 ${outJar}（Java ${java.version}）`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
