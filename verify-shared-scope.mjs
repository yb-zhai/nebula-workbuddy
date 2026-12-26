#!/usr/bin/env node
/**
 * 多端共享隔离验收（方案 Step 1 + Step 2）：
 *   - remember 透传 scope / agentId
 *   - recall / explain_recall / recall_context 透传 agentId
 *   - 环境变量 NEBULA_AGENT_ID 作为 agentId 缺省值（显式参数优先）
 * 全部用临时库，不触碰真实 ~/.dsh/memory-nebula-data。
 *
 *   node verify-shared-scope.mjs
 *
 * 退出码 0 = 全通过；1 = 有失败项。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const results = []
function check(name, cond, detail) {
  results.push({ name, ok: !!cond })
  console.log(`${cond ? '[PASS]' : '[FAIL]'} ${name}${detail ? ' → ' + detail : ''}`)
}

function startServer(dataDir, extraEnv = {}) {
  const env = { ...process.env, NEBULA_DATA_DIR: dataDir }
  delete env.NEBULA_AGENT_ID
  delete env.MEMORY_NEBULA_DATA_DIR
  Object.assign(env, extraEnv)
  const child = spawn(process.execPath, [path.join(__dirname, 'mcp-server.mjs')], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const pending = new Map()
  let nextId = 1
  let buf = ''
  const stderrLog = []
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim()
      buf = buf.slice(i + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { console.log('[非 JSON 输出]', line.slice(0, 200)); continue }
      const r = pending.get(msg.id)
      if (r) { pending.delete(msg.id); r(msg) }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d) => stderrLog.push(d))
  const call = (method, params, timeoutMs = 60000) => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), timeoutMs)
      pending.set(id, (m) => { clearTimeout(t); resolve(m) })
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }
  const tool = async (name, args) => {
    const res = await call('tools/call', { name, arguments: args })
    if (res.error) throw new Error(`${name}: ${res.error.message}`)
    return res.result?.content?.[0]?.text || ''
  }
  const close = async () => {
    child.stdin.end()
    await new Promise((resolve) => {
      const t = setTimeout(() => { child.kill(); resolve() }, 3000)
      child.once('exit', () => { clearTimeout(t); resolve() })
    })
  }
  return { call, tool, close, stderrLog }
}

const stamp = `${Date.now()}-${process.pid}`
const dirPlain = path.join(os.tmpdir(), `nebula-scope-plain-${stamp}`)
const dirEnv = path.join(os.tmpdir(), `nebula-scope-env-${stamp}`)
fs.mkdirSync(dirPlain, { recursive: true })
fs.mkdirSync(dirEnv, { recursive: true })

const TOK = {
  privA: 'ZebraQuartzPrivateAlpha731',
  privB: 'LanternCobaltPrivateBeta942',
  shared: 'HarborWalnutSharedFact518',
  env: 'MeadowSaffronEnvDefault264',
  explicit: 'CinderBasaltExplicitOver865',
  plainShared: 'FennelOpalPlainShared307',
  guard: 'QuartzEmberNoAgentGuard914',
}

let plain
let envSrv
try {
  // ── 1) 工具 schema：新参数对模型可见 ────────────────────────────────
  plain = startServer(dirPlain)
  await plain.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'scope-verify', version: '0' } })
  const list = await plain.call('tools/list', {})
  const tools = Object.fromEntries((list.result?.tools || []).map((t) => [t.name, t]))
  const props = (n) => tools[n]?.inputSchema?.properties || {}
  check('schema: remember.scope 为 shared|private 枚举', Array.isArray(props('remember').scope?.enum)
    && props('remember').scope.enum.includes('shared') && props('remember').scope.enum.includes('private'))
  check('schema: remember.agentId 存在', props('remember').agentId?.type === 'string')
  for (const t of ['recall', 'explain_recall', 'recall_context']) {
    check(`schema: ${t}.agentId 存在`, props(t).agentId?.type === 'string')
  }

  // private 但没有 agentId（且无 env 缺省）必须直接报错，避免写入永远不可见的孤儿记忆。
  let guardMsg = ''
  try {
    await plain.tool('remember', { text: `无端名的私有笔记 ${TOK.guard}`, kind: 'note', scope: 'private' })
  } catch (e) { guardMsg = e.message }
  check('private 缺 agentId 报错', /agentId/.test(guardMsg), guardMsg)
  check('private 缺 agentId 时未落库', !(await plain.tool('recall', { query: TOK.guard, limit: 5 })).includes(TOK.guard))

  // ── 2) 显式 agentId：private 只对同 agent 可见 ───────────────────
  const remA = JSON.parse(await plain.tool('remember', {
    text: `临时隔离笔记甲 ${TOK.privA}`, kind: 'note', scope: 'private', agentId: 'agent-a',
  }))
  check('private 写入返回 id', !!remA.id, JSON.stringify(remA))
  const remB = JSON.parse(await plain.tool('remember', {
    text: `临时隔离笔记乙 ${TOK.privB}`, kind: 'note', scope: 'private', agentId: 'agent-b',
  }))
  check('另一 agent 的 private 写入返回 id', !!remB.id, JSON.stringify(remB))
  const shared = JSON.parse(await plain.tool('remember', {
    text: `共享稳定事实 ${TOK.shared}`, kind: 'fact',
  }))
  check('默认写入（不带 scope）返回 id', !!shared.id, JSON.stringify(shared))
  const plainShared = JSON.parse(await plain.tool('remember', {
    text: `普通随手记 ${TOK.plainShared}`, kind: 'note', agentId: 'agent-a',
  }))
  check('不带 scope 的 note 写入返回 id', !!plainShared.id, JSON.stringify(plainShared))

  const rec = (args) => plain.tool('recall', { query: args.query, limit: 10, ...args })
  check('recall: A 带 agentId 可见自己的 private note',
    (await rec({ query: TOK.privA, agentId: 'agent-a' })).includes(TOK.privA))
  check('recall: B 带 agentId 看不到 A 的 private note',
    !(await rec({ query: TOK.privA, agentId: 'agent-b' })).includes(TOK.privA))
  check('recall: 不带 agentId 看不到任何 private note',
    !(await rec({ query: TOK.privA })).includes(TOK.privA))
  check('recall: A 看不到 B 的 private note',
    !(await rec({ query: TOK.privB, agentId: 'agent-a' })).includes(TOK.privB))
  check('recall: B 可见自己的 private note',
    (await rec({ query: TOK.privB, agentId: 'agent-b' })).includes(TOK.privB))
  check('recall: 任一带/不带 agentId 都能召回 shared fact',
    (await rec({ query: TOK.shared, agentId: 'agent-b' })).includes(TOK.shared)
    && (await rec({ query: TOK.shared })).includes(TOK.shared))
  check('recall: 不带 scope 的 note 仍是 shared，其他端可见',
    (await rec({ query: TOK.plainShared, agentId: 'agent-b' })).includes(TOK.plainShared))

  const expA = await plain.tool('explain_recall', { query: TOK.privA, agentId: 'agent-a' })
  const expB = await plain.tool('explain_recall', { query: TOK.privA, agentId: 'agent-b' })
  check('explain_recall: A 能看到并解释自己的 private note', expA.includes(TOK.privA))
  check('explain_recall: B 看不到 A 的 private note', !expB.includes(TOK.privA))

  const ctxA = await plain.tool('recall_context', { query: TOK.privA, agentId: 'agent-a', maxChars: 400 })
  const ctxB = await plain.tool('recall_context', { query: TOK.privA, agentId: 'agent-b', maxChars: 400 })
  check('recall_context: A 的记忆块含自己的 private note', ctxA.includes(TOK.privA))
  check('recall_context: B 的记忆块不含 A 的 private note', !ctxB.includes(TOK.privA))

  // ── 3) NEBULA_AGENT_ID 缺省值：不手填 agentId 也隔离 ─────────────
  envSrv = startServer(dirEnv, { NEBULA_AGENT_ID: 'workbuddy-env' })
  await envSrv.call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'scope-verify-env', version: '0' } })
  const remEnv = JSON.parse(await envSrv.tool('remember', {
    text: `环境缺省私有笔记 ${TOK.env}`, kind: 'note', scope: 'private',
  }))
  check('env: 不传 agentId 的 private 写入返回 id', !!remEnv.id, JSON.stringify(remEnv))
  check('env: 同服务不传 agentId 的 recall 可见（缺省=NEBULA_AGENT_ID）',
    (await envSrv.tool('recall', { query: TOK.env, limit: 10 })).includes(TOK.env))
  check('env: 传其他 agentId 看不到 env private note',
    !(await envSrv.tool('recall', { query: TOK.env, limit: 10, agentId: 'dsh' })).includes(TOK.env))
  check('env: explain_recall 缺省可见',
    (await envSrv.tool('explain_recall', { query: TOK.env })).includes(TOK.env))
  check('env: recall_context 缺省可见',
    (await envSrv.tool('recall_context', { query: TOK.env, maxChars: 400 })).includes(TOK.env))

  const remExplicit = JSON.parse(await envSrv.tool('remember', {
    text: `显式覆盖私有笔记 ${TOK.explicit}`, kind: 'note', scope: 'private', agentId: 'explicit-agent',
  }))
  check('env: 显式 agentId 的 private 写入返回 id', !!remExplicit.id, JSON.stringify(remExplicit))
  check('env: 显式 agentId 覆盖 env，传 explicit-agent 可见',
    (await envSrv.tool('recall', { query: TOK.explicit, limit: 10, agentId: 'explicit-agent' })).includes(TOK.explicit))
  check('env: 显式覆盖后，缺省 env agentId 看不到该条',
    !(await envSrv.tool('recall', { query: TOK.explicit, limit: 10 })).includes(TOK.explicit))
} catch (e) {
  check('整体流程', false, e.message + (e.stack ? ' @ ' + e.stack.split('\n')[1]?.trim() : ''))
} finally {
  try { if (plain) await plain.close() } catch { /* ignore */ }
  try { if (envSrv) await envSrv.close() } catch { /* ignore */ }
  for (const d of [dirPlain, dirEnv]) {
    try { fs.rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
  const failed = results.filter((r) => !r.ok)
  if (failed.length) {
    for (const srv of [plain, envSrv]) {
      if (srv && srv.stderrLog.length) console.log('[stderr]', srv.stderrLog.join('').slice(0, 800))
    }
  }
  console.log(`\n== ${results.length - failed.length}/${results.length} 通过（临时库已清理）==`)
  process.exit(failed.length ? 1 : 0)
}
