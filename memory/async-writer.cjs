'use strict';

/**
 * async-writer.cjs — 主线程侧的异步落盘门面。
 *
 * 把 atomicWrite(file, data) 的 fsync/rename 放进常驻 worker 线程，
 * 让调用方的 async 方法在 await 期间不阻塞主线程事件循环。
 *
 * 零依赖：只用 node:worker_threads。
 * 不传 mem：入参只有 (file, data-string)。
 * 状态只主线程改：worker 只回 ok/error，不碰任何实例状态。
 * 降级：worker 不可用/崩溃时自动回退主线程同步 atomicWrite，功能不丢。
 */
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { atomicWrite } = require('./atomic-write.cjs');

class AsyncAtomicWriter {
  constructor() {
    this._worker = null;
    this._nextId = 1;
    this._pending = new Map();
    this._disabled = false;
  }

  _ensureWorker() {
    if (this._disabled || this._worker) return this._worker;
    try {
      const worker = new Worker(path.join(__dirname, 'atomic-write-worker.cjs'));
      worker.on('message', (msg) => {
        const p = this._pending.get(msg.id);
        if (!p) return;
        this._pending.delete(msg.id);
        if (msg.ok) p.resolve();
        else p.reject(new Error(msg.error || 'worker atomicWrite failed'));
      });
      worker.on('error', () => this._fallbackAll(new Error('atomic-write worker error')));
      worker.on('exit', () => {
        this._worker = null;
        this._fallbackAll(new Error('atomic-write worker exited'));
      });
      this._worker = worker;
    } catch {
      this._disabled = true; // 环境不支持 worker → 永久回退同步
    }
    return this._worker;
  }

  _fallbackAll(err) {
    // worker 意外退出：把在途请求全部用主线程同步写兜底，避免丢数据。
    for (const [, p] of this._pending) {
      try {
        atomicWrite(p.file, p.data);
        p.resolve();
      } catch (e) {
        p.reject(e);
      }
    }
    this._pending.clear();
    this._disabled = true;
  }

  /** 异步原子写。payload 由调用方（主线程）生成，这里只传纯字符串。 */
  write(file, data) {
    if (this._disabled) {
      try { atomicWrite(file, data); return Promise.resolve(); }
      catch (e) { return Promise.reject(e); }
    }
    const worker = this._ensureWorker();
    if (!worker) {
      try { atomicWrite(file, data); return Promise.resolve(); }
      catch (e) { return Promise.reject(e); }
    }
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject, file, data });
      worker.postMessage({ id, file, data });
    });
  }

  /** 关闭 worker（实例 close 时调用，避免残留线程阻止进程退出）。 */
  close() {
    // 先把在途 promise 结算掉（能同步兜底就兜底），避免调用方 await 永远挂起。
    this._fallbackAll(new Error('atomic-write worker closed'));
    const worker = this._worker;
    this._worker = null;
    if (worker) {
      try { worker.unref?.() } catch { /* ignore */ }
      try { worker.terminate() } catch { /* ignore */ }
    }
    this._pending.clear();
  }
}

module.exports = { AsyncAtomicWriter };
