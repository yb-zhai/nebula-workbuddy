'use strict';

/**
 * atomic-write.cjs — 原子写原语（零依赖，主线程与 worker 共用）。
 *
 * 从 store.cjs 抽出，行为逐字保持一致：写 tmp → fsync → rename 覆盖，
 * Windows 句柄占用（EPERM/EBUSY/EACCES）时 5 次、15+25i ms 退避重试。
 * 抽出的目的：让落盘 worker 能复用同一份实现，避免复制导致的语义漂移。
 */

const fs = require('node:fs');
const crypto = require('node:crypto');

/** 同步小睡（Windows 上 rename 撞杀软/句柄时会重试） */
function sleepMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* 极端环境不支持 SharedArrayBuffer 时退化成忙等（可忽略） */
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

/** 原子写：写 tmp → fsync → rename 覆盖；Windows 句柄占用时短暂重试 */
function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data, 'utf8');
    try {
      fs.fsyncSync(fd);
    } catch {
      /* 某些文件系统不支持 fsync，忽略 */
    }
  } finally {
    fs.closeSync(fd);
  }
  let lastErr = null;
  for (let i = 0; i < 5; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) break;
      sleepMs(15 + i * 25);
    }
  }
  try {
    fs.rmSync(tmp, { force: true });
  } catch {
    /* ignore */
  }
  throw lastErr;
}

module.exports = { atomicWrite, sleepMs };
