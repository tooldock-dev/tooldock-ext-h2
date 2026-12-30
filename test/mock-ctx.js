'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const pkg = require('../package.json');

function createCtx({ settings = {}, storage = {} } = {}) {
  const schema = (pkg.tooldock.contributes && pkg.tooldock.contributes.configuration) || {};
  const values = { ...Object.fromEntries(Object.entries(schema).map(([k, v]) => [k, v.default])), ...settings };
  const store = new Map(Object.entries(storage));
  const secrets = new Map();
  const handlers = new Map();
  const commands = new Map();
  const changeListeners = new Set();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), `${pkg.tooldock.id}-test-`));
  const ctx = {
    extension: { id: pkg.tooldock.id, version: pkg.version, manifest: pkg.tooldock, path: path.join(__dirname, '..') },
    paths: { extension: path.join(__dirname, '..'), data, temp: data },
    subscriptions: [],
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ui: {
      handle: (name, fn) => { handlers.set(name, fn); return { dispose() { handlers.delete(name); } }; },
      emit: () => {},
    },
    commands: {
      register: (id, fn) => { commands.set(id, fn); return { dispose() { commands.delete(id); } }; },
      execute: async () => true,
    },
    secrets: {
      available: async () => true,
      get: async (k) => (secrets.has(k) ? secrets.get(k) : null),
      set: async (k, v) => { secrets.set(k, v); },
      delete: async (k) => { secrets.delete(k); },
    },
    settings: {
      get: (key, def) => (values[key] === undefined ? def : values[key]),
      update: (key, value) => { values[key] = value; for (const fn of changeListeners) fn(key, value); },
      onDidChange: (fn) => { changeListeners.add(fn); return { dispose() { changeListeners.delete(fn); } }; },
    },
    storage: {
      get: (key, def) => (store.has(key) ? JSON.parse(JSON.stringify(store.get(key))) : def),
      set: (key, value) => { store.set(key, JSON.parse(JSON.stringify(value))); return true; },
    },
    window: {
      openView: async () => true,
      toast: async () => true,
      setStatus: async () => true,
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog: async () => ({ canceled: true, filePath: '' }),
    },
    exchange: {
      create: (type, payload, meta) => ({ id: 'x-1', type, typeVersion: 1, payload, title: meta && meta.title }),
      share: async () => ({ status: 'delivered', result: { status: 'imported' } }),
    },
  };
  return {
    ctx,
    invoke: async (name, ...args) => {
      const fn = handlers.get(name);
      if (!fn) throw new Error(`沒有註冊 ${name}`);
      return fn(...args);
    },
    cleanup: () => fs.rmSync(data, { recursive: true, force: true }),
  };
}

module.exports = { createCtx };
