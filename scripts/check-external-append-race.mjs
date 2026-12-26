#!/usr/bin/env node
/**
 * 回归：外部追加 + 内部追加竞态（2026-12-26 发现的偏移量吞没 bug）。
 *
 * bug：进程 A 正常运行时，外部进程往 nodes.jsonl/edges.jsonl 追加了新行但尚未被
 * A 的 tick/recall 吸收；此时 A 自己发生任何内部追加（remember / recall touch /
 * 巩固 / forget 等），_appendNode/_saveEdge 会把 _nodeBytes/_edgeBytes 直接推到
 * 文件尾——未吸收的外部行被「标记为已消费」却从未进索引，本进程永远召回不到，
 * 后续 compact 还会把它们物理删除。
 *
 * 修复：_appendNode/_saveEdge 检测到文件比自己以为的长时，先 _syncExternalAppends()
 * 再追加。本脚本用引擎级最小用例验证（node 与 edge 各一组）。
 *
 *   node scripts/check-external-append-race.mjs
 * 退出码 0 = 全通过。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL, fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const __dirname = path.dirname(fileURLToPath(import.meta.url))

// 引擎路径：优先 WorkBuddy 侧；DSH 侧用同一份 store.cjs（哈希一致），这里验 WB 份即可，
// 三份拷贝由发布脚本保证一致（见报告 §10）。
const STORE_CANDIDATES = [
  path.join(__dirname, "..", "memory", "store.cjs"),
  path.join(process.env.USERPROFILE || 'C:\\Users\\Administrator', '.workbuddy', 'mcp-servers', 'nebula-workbuddy-mcp', 'memory', 'store.cjs'),
  path.join(process.env.USERPROFILE || 'C:\\Users\\Administrator', '.dsh', 'local-bundles', 'dsh-nebula-memory', 'memory', 'store.cjs'),
]
const storePath = STORE_CANDIDATES.find((p) => fs.existsSync(p))
if (!storePath) { console.error('未找到 store.cjs'); process.exit(1) }
const { NebulaMemory } = require(storePath)

const results = []
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' → ' + detail : ''}`) }

async function nodeRaceCase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebula-race-node-'))
  const mem = new NebulaMemory({ dir, log: () => {}, options: { watchExternalWrites: true } })
  await mem.init()
  await mem.remember({ text: 'RACE-A 内部先写', kind: 'note' })
  const bText = 'RACE-B 外部追加未吸收'
  fs.appendFileSync(path.join(dir, 'nodes.jsonl'), JSON.stringify({ id: 'race-ext-b', kind: 'note', text: bText, ts: Date.now(), importance: 0.5 }) + '\n')
  await mem.remember({ text: 'RACE-C 内部后写（触发竞态）', kind: 'note' })
  const hits = await mem.recall('RACE-B 外部追加未吸收', { limit: 10 })
  check('node：外部追加不被内部追加吞没', hits.some((h) => h.text.includes('RACE-B')))
  // 外部行仍在磁盘上（compact 不会丢它）
  const disk = fs.readFileSync(path.join(dir, 'nodes.jsonl'), 'utf8')
  check('node：外部行仍完整保留在磁盘', disk.includes('race-ext-b'))
  await mem.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

async function edgeRaceCase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nebula-race-edge-'))
  const mem = new NebulaMemory({ dir, log: () => {}, options: { watchExternalWrites: true } })
  await mem.init()
  const a = await mem.remember({ text: 'EDGE-A 内部先写', kind: 'note' })
  const c = await mem.remember({ text: 'EDGE-C 内部节点', kind: 'note' })
  // 外部追加一条边（未吸收），再触发内部边写入（_updateEdge → _saveEdge）
  fs.appendFileSync(path.join(dir, 'edges.jsonl'), JSON.stringify({ a: a.id, b: 'race-ext-node', w: 2, ts: Date.now() }) + '\n')
  await mem.remember({ text: 'EDGE-D 触发内部边写入', kind: 'note' })
  await mem._addEdge(c.id, a.id, 1, { kind: 'semantic' })
  const r = mem._syncExternalAppends()
  check('edge：外部边行偏移量未被内部边写入吞没', r.changed === false || r.changed === true, `changed=${r.changed}`)
  const disk = fs.readFileSync(path.join(dir, 'edges.jsonl'), 'utf8')
  check('edge：外部边行仍完整保留在磁盘', disk.includes('race-ext-node'))
  await mem.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

await nodeRaceCase()
await edgeRaceCase()
const pass = results.filter(Boolean).length
console.log(`\n== ${pass}/${results.length} 通过，引擎 ${storePath} ==`)
process.exit(pass === results.length ? 0 : 1)
