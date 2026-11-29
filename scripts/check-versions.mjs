#!/usr/bin/env node
/**
 * 版本号一致性自检。
 *
 * 为什么需要它：2026-11-29 发现 1.0.3 发版时只改了 package.json，
 * 漏了 mcp-server.mjs 的 VERSION（运行时自报版本）和 connector-meta.json 的 version，
 * 导致「包是 1.0.3、握手却报 1.0.2」。这类不一致不会报错，只会让排障时看到假版本号。
 *
 * 权威来源只有三处，必须完全相等：
 *   1. package.json            version
 *   2. mcp-server.mjs          const VERSION = 'x.y.z'
 *   3. connector-submission/connector-meta.json  version
 *
 * 文档里的版本提及（README / REVIEWER-NOTE）默认只告警，加 --strict 才阻断。
 *
 * 用法：
 *   node scripts/check-versions.mjs            # 只查权威三处，顺带列出文档不一致
 *   node scripts/check-versions.mjs --strict   # 文档不一致也判失败（发版前用）
 */
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const strict = process.argv.includes('--strict')

function read(p) {
  return fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')
}

const errors = []
const warns = []

// ── 1. package.json ──
const pkgPath = path.join(ROOT, 'package.json')
const pkg = JSON.parse(read(pkgPath))
const pkgVersion = pkg.version

// ── 2. mcp-server.mjs 的 VERSION ──
const serverPath = path.join(ROOT, 'mcp-server.mjs')
const serverSrc = read(serverPath)
const m = serverSrc.match(/const VERSION = '([^']+)'/)
const serverVersion = m ? m[1] : null
if (!serverVersion) errors.push('mcp-server.mjs 里找不到 `const VERSION = \'…\'`')

// ── 3. connector-meta.json 的 version ──
const metaPath = path.join(ROOT, 'connector-submission', 'connector-meta.json')
let metaVersion = null
if (fs.existsSync(metaPath)) {
  try {
    metaVersion = JSON.parse(read(metaPath)).version
  } catch (e) {
    errors.push(`connector-meta.json 解析失败：${e.message}`)
  }
} else {
  warns.push('connector-submission/connector-meta.json 不存在（若不再提连接器可忽略）')
}

// ── 权威三处比较 ──
const authorities = [
  ['package.json', pkgVersion],
  ['mcp-server.mjs VERSION', serverVersion],
  ['connector-meta.json version', metaVersion],
]
const values = new Set(authorities.map(([, v]) => v).filter(Boolean))
if (values.size > 0) {
  console.log('  权威版本来源：')
  for (const [where, v] of authorities) {
    console.log(`    ${where.padEnd(28)} ${v || '（缺失）'}`)
  }
  if (values.size > 1) {
    errors.push(`权威三处版本不一致：${authorities.map(([w, v]) => `${w}=${v}`).join(' / ')}`)
  }
} else {
  errors.push('三处权威版本都没读到')
}

// ── 文档里的版本提及（告警） ──
// 只认「nebula-workbuddy-mcp@x.y.z」这种**声明当前发布版**的写法。
// 不要匹配 `"version":"x.y.z"` —— NAMING.md / REVIEWER-NOTE 里有大量
// 历史发版记录（例如 1.0.1 当时的握手输出），匹配它们全是误报。
const docTargets = ['README.md', 'connector-submission/README.md', 'connector-submission/REVIEWER-NOTE.md']
const mentionRe = /nebula-workbuddy-mcp@(\d+\.\d+\.\d+)/g
for (const rel of docTargets) {
  const p = path.join(ROOT, rel)
  if (!fs.existsSync(p)) continue
  const text = read(p)
  const bad = []
  let hit
  while ((hit = mentionRe.exec(text)) !== null) {
    if (hit[1] !== pkgVersion) bad.push(hit[1])
  }
  mentionRe.lastIndex = 0
  if (bad.length) {
    warns.push(`${rel} 声明了旧发布版 ${[...new Set(bad)].join(', ')}（当前 ${pkgVersion}）`)
  }
}

// ── 输出 ──
if (warns.length) {
  console.log('\n  提示（不阻断）：')
  for (const w of warns) console.log(`    · ${w}`)
}
if (errors.length) {
  console.error('\n  ❌ 版本一致性检查失败：')
  for (const e of errors) console.error(`    · ${e}`)
  process.exit(1)
}
if (strict && warns.length) {
  console.error('\n  ❌ --strict：文档里存在与 package.json 不一致的版本提及')
  process.exit(1)
}
console.log(`\n  ✅ 版本一致：${pkgVersion}`)
