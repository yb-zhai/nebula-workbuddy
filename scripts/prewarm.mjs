#!/usr/bin/env node
/**
 * 只读预热记忆库到 OS 文件缓存，缩短 MCP 首次冷启动的磁盘 I/O。
 * 不修改任何记忆数据；可与登录计划任务配合使用。
 *
 *   NEBULA_DATA_DIR="C:\\Users\\<you>\\.dsh\\memory-nebula-data" node scripts/prewarm.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dir = path.resolve(
  process.env.NEBULA_DATA_DIR ||
  process.env.MEMORY_NEBULA_DATA_DIR ||
  path.join(os.homedir(), '.workbuddy', 'nebula-memory')
)

// 冷启动真正会读的三个文件；index.json 仅在薄索引失效时才读
const files = ['index.thin.json', 'nodes.jsonl', 'edges.jsonl']
const t0 = Date.now()
let bytes = 0
for (const f of files) {
  const p = path.join(dir, f)
  try {
    bytes += fs.readFileSync(p).length
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[prewarm] skip ${f}: ${e.message}`)
  }
}
console.log(`[prewarm] ${(bytes / 1048576).toFixed(1)} MB in ${Date.now() - t0} ms (${dir})`)
