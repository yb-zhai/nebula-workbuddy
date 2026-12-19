/**
 * storage-adapter.cjs — 可选存储后端抽象（零运行时依赖）。
 *
 * 定位：为 NebulaMemory 的未来多后端存储打基础的**独立可用组件**。
 * 本组件不改动 NebulaMemory 主路径（store.cjs 仍走自己的文件读写），
 * 因此默认召回/写入行为零变化；接入主存储层属另一次高风险重构，需单独评估。
 *
 * IStorage 契约（两种后端行为等价）：
 *   appendNode(rec) / appendEdge(rec)   → {off,len,end}（File 后端返回真实字节位点；SQLite 返回 0）
   *   readNodes() / readEdges()         → Array<Object>（后写覆盖先写，跳过墓碑由调用方决定）
 *   readTextAt(off,len)                → string（File 按位点读原文；SQLite 从 KV 取）
 *   readThinIndex() / writeThinIndex(payload)
 *   writeSnapshot(payload)             // index.json 快照
 *   close()
 *
 * 后端选择：createStorage(dir, { backend })
 *   backend='file'（默认）→ FileStorageAdapter
 *   backend='sqlite'     → 动态 import('node:sqlite')；Node<22.5 / 模块缺失 / 打开失败 → 自动回落 file
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
// 原子写原语复用统一实现（与 store.cjs / 落盘 worker 同语义，tmp 命名也匹配清理正则）
const { atomicWrite } = require('./atomic-write.cjs');

const FILES = Object.freeze({
  nodes: 'nodes.jsonl',
  edges: 'edges.jsonl',
  thin: 'index.thin.json',
  snapshot: 'index.json',
});

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

// ---------------------------------------------------------------------------
// FileStorageAdapter：与 store.cjs 的 JSONL 语义等价
// ---------------------------------------------------------------------------
class FileStorageAdapter {
  constructor(dir) {
    this.dir = dir;
    this.backend = 'file';
    ensureDir(dir);
    this.nodesFile = path.join(dir, FILES.nodes);
    this.edgesFile = path.join(dir, FILES.edges);
    this.thinFile = path.join(dir, FILES.thin);
    this.snapshotFile = path.join(dir, FILES.snapshot);
  }

  _append(file, rec) {
    const data = JSON.stringify(rec) + '\n';
    const len = Buffer.byteLength(data, 'utf8');
    const fd = fs.openSync(file, 'a');
    let end = 0;
    try {
      fs.writeSync(fd, data, null, 'utf8');
      end = fs.fstatSync(fd).size;
    } finally { fs.closeSync(fd) }
    return { off: Math.max(0, end - len), len: len - 1, end };
  }

  appendNode(rec) { return this._append(this.nodesFile, rec) }
  appendEdge(rec) { return this._append(this.edgesFile, rec) }

  _readAll(file) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8') } catch (err) { if (err.code !== 'ENOENT') throw err }
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)) } catch { /* 坏行跳过 */ }
    }
    // 同 id 后写覆盖先写（Map 保序，最后一次写入的值生效）
    const byId = new Map();
    for (const rec of out) if (rec && rec.id != null) byId.set(String(rec.id), rec);
    return [...byId.values()];
  }

  readNodes() { return this._readAll(this.nodesFile) }
  readEdges() {
    const all = this._readAll(this.edgesFile);
    // 边记录无 id：按 a/b 归一去重，保留最后写入
    const byKey = new Map();
    for (const e of all) {
      const a = String(e.a ?? e.source ?? ''), b = String(e.b ?? e.target ?? '');
      if (!a || !b) continue;
      const [lo, hi] = a < b ? [a, b] : [b, a];
      byKey.set(`${lo}\u0000${hi}`, e);
    }
    return [...byKey.values()];
  }

  readTextAt(off, len) {
    if (!Number.isFinite(off) || !Number.isFinite(len) || off < 0 || len <= 0) return '';
    let buf;
    try {
      const fd = fs.openSync(this.nodesFile, 'r');
      try {
        buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, buf, 0, len, off);
        buf = n === len ? buf : buf.subarray(0, n);
      } finally { fs.closeSync(fd) }
    } catch { return '' }
    try {
      const rec = JSON.parse(buf.toString('utf8'));
      return typeof rec.text === 'string' ? rec.text : '';
    } catch { return '' }
  }

  readThinIndex() {
    try { return JSON.parse(fs.readFileSync(this.thinFile, 'utf8')) } catch { return null }
  }

  writeThinIndex(payload) {
    atomicWrite(this.thinFile, JSON.stringify(payload));
  }

  writeSnapshot(payload) {
    atomicWrite(this.snapshotFile, JSON.stringify(payload));
  }

  readSnapshot() {
    try { return JSON.parse(fs.readFileSync(this.snapshotFile, 'utf8')) } catch { return null }
  }

  /** 文件后端：用 nodes.jsonl 的字节数当版本，供外部写入轮询。 */
  version() {
    try { return fs.statSync(this.nodesFile).size } catch { return 0 }
  }

  close() { /* 无持久句柄 */ }
}

// ---------------------------------------------------------------------------
// SqliteStorageAdapter（可选，node:sqlite 动态探测）
// ---------------------------------------------------------------------------
class SqliteStorageAdapter {
  constructor(dir, DatabaseSync) {
    this.dir = dir;
    this.backend = 'sqlite';
    ensureDir(dir);
    const db = new DatabaseSync(path.join(dir, 'storage.sqlite'));
    this.db = db;
    db.exec('CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind, id))');
    db.exec('CREATE TABLE IF NOT EXISTS blobs (name TEXT PRIMARY KEY, data TEXT NOT NULL)');
    this._ins = db.prepare('INSERT OR REPLACE INTO records(kind,id,data) VALUES(?,?,?)');
    this._get = db.prepare('SELECT data FROM records WHERE kind=? AND id=?');
    this._all = db.prepare('SELECT data FROM records WHERE kind=?');
  }

  appendNode(rec) {
    const id = String(rec && rec.id != null ? rec.id : Math.random().toString(36).slice(2));
    this._ins.run('node', id, JSON.stringify(rec));
    return { off: 0, len: 0, end: 0 };
  }

  appendEdge(rec) {
    const e = rec || {};
    const a = String(e.a ?? e.source ?? ''), b = String(e.b ?? e.target ?? '');
    const [lo, hi] = a < b ? [a, b] : [b, a];
    this._ins.run('edge', `${lo}\u0000${hi}`, JSON.stringify(rec));
    return { off: 0, len: 0, end: 0 };
  }

  readNodes() {
    return this._all.all('node').map((r) => JSON.parse(r.data));
  }

  readEdges() {
    return this._all.all('edge').map((r) => JSON.parse(r.data));
  }

  readTextAt(_off, _len) {
    // SQLite 后端整条记录都在 KV 里，无需按位点读；
    // 位点恒为 0，实际文本由调用方从 readNodes() 的记录里取。
    return '';
  }

  readThinIndex() {
    const row = this.db.prepare('SELECT data FROM blobs WHERE name=?').get('thin');
    return row ? JSON.parse(row.data) : null;
  }

  writeThinIndex(payload) {
    this.db.prepare('INSERT OR REPLACE INTO blobs(name,data) VALUES(?,?)').run('thin', JSON.stringify(payload));
  }

  writeSnapshot(payload) {
    this.db.prepare('INSERT OR REPLACE INTO blobs(name,data) VALUES(?,?)').run('snapshot', JSON.stringify(payload));
  }

  readSnapshot() {
    const row = this.db.prepare('SELECT data FROM blobs WHERE name=?').get('snapshot');
    return row ? JSON.parse(row.data) : null;
  }

  /** sqlite 版本：用 PRAGMA data_version（同连接的外部写入计数）。 */
  version() {
    try { return Number(this.db.prepare('PRAGMA data_version').get().data_version) || 0 } catch { return 0 }
  }

  close() {
    try { this.db.close() } catch { /* ignore */ }
  }
}

/**
 * 异步工厂：选后端。
 *   backend='file'（默认）→ FileStorageAdapter
 *   backend='sqlite'      → 动态 import('node:sqlite')；任何失败都回落 file
 * @returns {Promise<{storage: object, backend: string, fallbackReason?: string}>}
 */
async function createStorage(dir, opts = {}) {
  const backend = opts.backend || 'file';
  if (backend === 'file') return { storage: new FileStorageAdapter(dir), backend: 'file' };
  if (backend !== 'sqlite') throw new Error(`未知 storage backend: ${backend}`);
  // 测试钩子：强制走回落分支，用于验证 Node<22.5 无 node:sqlite 时的行为。
  if (opts.__forceFallback) {
    return { storage: new FileStorageAdapter(dir), backend: 'file', fallbackReason: 'forced fallback (test)' };
  }
  try {
    const mod = await import('node:sqlite');
    if (typeof mod.DatabaseSync !== 'function') throw new Error('node:sqlite 无 DatabaseSync');
    return { storage: new SqliteStorageAdapter(dir, mod.DatabaseSync), backend: 'sqlite' };
  } catch (err) {
    return { storage: new FileStorageAdapter(dir), backend: 'file', fallbackReason: err.message };
  }
}

module.exports = {
  FILES,
  FileStorageAdapter,
  SqliteStorageAdapter,
  createStorage,
};
