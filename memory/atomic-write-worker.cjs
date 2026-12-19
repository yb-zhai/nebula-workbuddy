'use strict';

/**
 * atomic-write-worker.cjs — 原子写 worker（CJS，isMainThread 分流）。
 *
 * 主线程通过 AsyncAtomicWriter 发送 {id, file, data}；本 worker 在 worker 线程里
 * 调用与主线程完全相同的 atomicWrite（复用 atomic-write.cjs，EPERM 语义一致），
 * 回传 {id, ok, error}。入参只有纯字符串，绝不含 mem 实例。
 */
const { isMainThread, parentPort } = require('node:worker_threads');

if (!isMainThread && parentPort) {
  const { atomicWrite } = require('./atomic-write.cjs');
  parentPort.on('message', (msg) => {
    if (!msg || msg.id == null) return;
    try {
      atomicWrite(msg.file, msg.data);
      parentPort.postMessage({ id: msg.id, ok: true });
    } catch (err) {
      parentPort.postMessage({ id: msg.id, ok: false, error: err && err.message ? err.message : String(err) });
    }
  });
}
