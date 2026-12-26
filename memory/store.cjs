'use strict';

/**
 * 记忆星云 Lite — 存储 + 检索 + 巩固（NebulaMemory）
 *
 * 契约见 ARCHITECTURE.md §6.2。设计要点：
 *
 *  1. 存储全部是「追加写 JSONL + 快照」的纯文件方案，零外部依赖、单目录可迁移：
 *       nodes.jsonl  每行一个节点（同一 id 后写覆盖先写，天然支持更新与 tombstone）
 *       edges.jsonl  每行一条边（a/b/w，无向，a<b 归一化）
 *       index.json   倒排索引快照 + 版本（历史格式，仍照写，供外部工具读取）
 *       index.thin.json  薄索引：元数据 + 词频 + 原文偏移 + 边表，**不含原文**
 *
 *     启动优先读 index.thin.json（只读骨架，实测 2.4 万节点 2.4s → 0.8s），
 *     命中后 node.text 是惰性 getter，按字节偏移回 nodes.jsonl 读那一行；
 *     版本不符或 jsonl 字节数对不上就回落「全量解析 jsonl 重建」并重写薄索引。
 *     nodes.jsonl 始终是唯一事实来源，薄索引丢了也能重建。
 *
 *  2. 检索打分（可在构造时用 weights 调整）：
 *       score = tfidf^w.tfidf × exp(-w.decay·age/半衰期) × (0.5 + w.importance·importance)
 *               × (1 + w.graph·min(cap, 邻居权重和/2)) × (dormant ? 0.55 : 1)
 *     - tfidf：中文 bigram + ASCII 词的 TF-IDF 余弦（见 tokenize.js），idf 用 BM25 式平滑；
 *     - 时间衰减：age = now - lastAccessAt（没访问过就用 ts），半衰期默认 30 天；
 *     - importance：0..1，显式记忆最高；
 *     - 图邻居加成：本轮回召候选里，与它相连的边的权重和（星云式「一起被想起」）。
 *
 *  3. 隔离：目录里出现 `.dsh` 这一段就直接拒绝（见 assertSafeDir），
 *     绝不写 DSH 自己的 Hindsight / Postgres 记忆。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');

const { MEM_KIND } = require('../shared/constants.cjs');
const tx = require('./tokenize.cjs');
const extract = require('./extract.cjs');
const dynamics = require('./dynamics.cjs');
const recallArms = require('./recall.cjs');
const fragmentsView = require('./fragments.cjs');
const recallSynonyms = require('./synonyms.cjs');
const profileRecall = require('./profile-recall.cjs');
const typoCorrect = require('./typo-fix.cjs');
const pii = require('./pii.cjs');
const conflict = require('./conflict.cjs');
const pinyin = require('./pinyin.cjs');
// 异步落盘门面（常驻 worker）：仅新增能力，原有同步 atomicWrite 路径逐字不变。
const { AsyncAtomicWriter } = require('./async-writer.cjs');
// 可选存储后端（默认 file 路径完全不依赖本模块；sqlite 才动态加载 adapter）。
const storageAdapter = require('./storage-adapter.cjs');
// 原子写原语统一一份实现（主线程与落盘 worker 共用；EPERM 重试语义不变）。
const { atomicWrite } = require('./atomic-write.cjs');

const { LAYER, EDGE_KIND, SUMMARY_KIND } = dynamics;

// ---------------------------------------------------------------------------
// 常量与默认参数
// ---------------------------------------------------------------------------

const APP = 'dsh-companion-memory';
const INDEX_VERSION = 2; // v2：节点多了 layer/stability/archived/act，边多了 kind/lastFired/fireCount
/**
 * 薄索引（Thin Index）文件版本。
 *
 * 为什么需要它：index.json 虽然落盘了完整倒排，但 init() 从不读它，仍然全量解析
 * nodes.jsonl 重建索引。实测 47,549 行 / 28.68 MB 的库冷启动 2.1~2.3 秒，而只解析
 * 一个同样大的 index.json 只要 189ms —— 慢在读原文、重算 TF，不是慢在倒排。
 *
 * index.thin.json 存「检索骨架」，绝不存原文：
 *   - 每个节点的元数据（kind / tags / importance / ts / 动力学状态…）
 *   - 每个节点的词频表 tf（省掉一次分词）
 *   - 每个节点在 nodes.jsonl 里的字节偏移，供原文懒加载
 *   - 边表（含 kind / lastFired / fireCount），可直接重建邻接表
 *
 * 原文仍然只存在于 nodes.jsonl，访问 node.text 时才按偏移读那一行。
 */
const THIN_VERSION = 1;
/** 合法 kind：MEM_KIND 四个 + L3 摘要（constants 尚未收录 summary，这里本地兜底） */
const KIND_SET = new Set([...Object.values(MEM_KIND), SUMMARY_KIND]);
const DAY_MS = 86400000;
const MAX_TEXT = 2000; // 单条记忆正文上限（字符）
const MAX_TAGS = 16;
// 原文位点缓存（LRU）总字节上限。_textCache 是节点级热点一级缓存，
// 这里是实例级二级缓存，按不可变文件位点 `${off}:${len}` 索引。
const TEXT_LRU_BYTES = 20 * 1024 * 1024;

/** 全部可调的打分 / 行为参数（构造时用 options 覆盖，或直接传同名字段） */
const DEFAULTS = {
  halfLifeDays: 30, // 时间衰减 e-folding 半衰期（天）
  decayHalfLifeDays: 90, // consolidate 里 importance 的衰减半衰期（天）
  dormantDays: 60, // 超过这么多天没访问的 episode 标记 dormant（不删除）
  dormantPenalty: 0.55, // dormant 节点在检索里的乘子
  dedupeThreshold: 0.92, // remember 去重阈值（同 kind、tf-idf 余弦）
  redact: 'on', // 写入前敏感信息脱敏：'on'（默认替换）| 'off'（完全关闭）| 'report'（只统计）
  // 每次 recall 前检查 jsonl 是否被「别的进程」追加过，是就增量吸收。
  // ⚠️ 只对多进程/多 agent 共用同一目录的场景有意义：
  //    单进程内的读写本来就是实时的，开不开都一样（只是多一次 stat）。
  watchExternalWrites: false,
  // —— 睡眠整理（Sleep Cycle）：纯规则保洁，0 token ——
  sleepOnClose: true, // close() 时「距上次 > sleepIntervalHours 且节点 > sleepMinNodes」自动跑一次
  sleepIntervalHours: 24,
  sleepMinNodes: 5000, // 小库没必要整理，阈值以下不触发
  sleepEdgeIdleDays: 90, // 边：超过这么久没被触发、权重又极低，才裁
  sleepEdgeMinWeight: 0.05,
  sleepJunkDays: 30, // 寒暄类节点：这么久没被访问 + importance 极低，才归档
  sleepJunkMaxImportance: 0.05,
  // 谓词级冲突裁决：写入时识别「同一主体、极性相反」的旧陈述并标 superseded（只降权不删）
  conflictResolve: true,
  consolidateThreshold: 0.85, // episode 聚合阈值
  consolidateMinCluster: 2,
  consolidateMaxCluster: 12,
  consolidateMaxPairs: 20000, // 巩固时候选对上限（防 O(n²) 爆炸）
  accessBoost: 0.02, // 命中一次涨多少 importance
  importanceFloor: 0.02,
  graphBonusCap: 0.6,
  graphBonusScale: 0.5, // 邻居权重和 × 该系数后进 min()
  maxContextChars: 800, // renderContext 上限（含标题）
  indexFlushEvery: 64, // 每 N 次写盘落一次 index.json 快照
  pendingFlushAt: 48, // 内存里攒多少次访问更新后批量落盘
  compactionRatio: 2.5, // jsonl 行数 > 存活数×该比例 时在 close 时压缩
  minScore: 0.01, // recall 最低分（过滤纯噪音命中）
  sanitizeContent: true, // 写入时清洗正文（剔除思考标签、丢弃纯 JSON 工具输出）；关掉则原样存储
  // 本地拼音检索：写入时为连续汉字生成 py:/pyi: 滑动窗口 token；纯拼音查询会自动命中。
  // pinyinIndex 控制是否建拼音索引，fuzzyPinyin 控制查询侧模糊音扩展。
  pinyinIndex: false, // 开启后为中文记忆建 py:/pyi: 拼音窗口（薄索引约 +1.5KB/节点，冷启动变慢）
  fuzzyPinyin: true,

  // —— v2 记忆星云：召回片段 / trace / 动力学 ——
  recallTopK: 8, // recallFragments 默认返回片段数
  budgetChars: 1400, // 片段文本总字数上限（含标题）
  mmrLambda: 0.7, // MMR 相关性权重
  mmrThreshold: 0.85, // token 重叠超过它算冗余
  traceMax: 200, // trace.jsonl 保留最近多少条（超过即裁剪，硬上限）
  hebbEta: 0.02, // 赫布学习率
  hebbMinProduct: 0.3, // 共激活乘积下限（低于它不连边）
  hebbNewWeight: 0.1, // 新建合成边的初始权重
  archiveRetention: 0.15, // R 低于它进入归档候选
  archiveMinDays: 90, // 且闲置超过这么多天
  synapseIdleDays: 60, // 合成边超过这么久没触发 → 衰减
  synapseDecay: 0.9, // 每次衰减乘子
  synapseMinWeight: 0.01, // 低于它直接删除
  hebbianMaxPerNode: 16, // 每节点赫布边数上限：超出按 保留分(w×log2(1+触发)) 剪最弱（0 = 关闭）；防热点节点边无限累积
  observeConsolidateEvery: 20, // observe() 每 N 轮触发一次巩固
  observeConsolidateDays: 1, // 或距上次巩固超过 A 天
  tickConsolidateDays: 1, // tick() 里距上次巩固超过 A 天才真正巩固
  summaryRefreshMs: 300000, // tick() 里多久刷一次 L3 画像摘要（默认 5 分钟；0 = 每次 tick 都算一遍）
  autoCompactRatio: 2.5, // 追加行数 > 存活×该比例 → 自动调度压缩（0 = 关闭自动压缩）
  autoCompactDelayMs: 5000, // 跨过阈值后延迟这么多毫秒再压（防抖：写突发结束才动手）
};

/** 打分权重（1 = 原位；调大可放大该因子对排序的影响） */
const DEFAULT_WEIGHTS = { tfidf: 1, decay: 1, importance: 1, graph: 1 };

const KIND_LABEL = { episode: '对话', fact: '事实', profile: '画像', note: '记住' };
/** renderContext 里标签的优先级：越靠前越像「用户会关心的类别」 */
const LABEL_PRIORITY = ['偏好', '身份', '称呼', '项目', '运动', '技术栈', '技术方向', '饮品', '宠物', '工具', '记忆', '显式', '事实'];
const LABEL_ALIAS = { 记忆: '记住', 显式: '记住' };

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function clamp(n, lo, hi) {
  return n < lo ? lo : n > hi ? hi : n;
}

function clamp01(n) {
  return clamp(Number.isFinite(n) ? n : 0, 0, 1);
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function round(n, digits = 4) {
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

function charLen(s) {
  return Array.from(String(s == null ? '' : s)).length;
}

function truncateChars(s, max) {
  const arr = Array.from(String(s == null ? '' : s));
  if (arr.length <= max) return arr.join('');
  return arr.slice(0, Math.max(0, max - 1)).join('') + '…';
}

/**
 * 长文本切块：超过 MAX_TEXT 的正文按语义边界切成多段，而不是静默截断。
 *
 * 背景（2026-11-23 实测）：原实现对 >2000 字的输入直接 slice 截断，
 * 5 万字的文档会被无声丢弃 96%，用户以为记住了实际只剩开头。
 *
 * 切分优先级：段落（\n\n）→ 句子（。！？；\n）→ 字符硬切（兜底）。
 * 每块长度 <= MAX_TEXT，块间保留 context 关联标记，便于后续按 docId 聚合。
 *
 * @param {string} text 已 cleanText 的正文
 * @param {number} max 单块上限
 * @returns {string[]} 切块结果（1 块 = 无需切分）
 */
function splitText(text, max = MAX_TEXT) {
  const chars = Array.from(String(text == null ? '' : text));
  if (chars.length <= max) return [chars.join('')];

  const segments = [];   // { text, len }
  const push = (s) => {
    const t = s.trim();
    if (!t) return;
    segments.push({ text: t, len: Array.from(t).length });
  };

  // 1) 先按段落切
  const paras = chars.join('').split(/\n{2,}/);
  for (const p of paras) {
    if (Array.from(p).length <= max) { push(p); continue }
    // 2) 段落仍超长 → 按句子切
    const sentences = p.split(/(?<=[。！？；!?;\n])/);
    for (const s of sentences) {
      if (Array.from(s).length <= max) { push(s); continue }
      // 3) 单句仍超长（无标点长文）→ 字符硬切
      const arr = Array.from(s);
      for (let i = 0; i < arr.length; i += max) push(arr.slice(i, i + max).join(''));
    }
  }

  // 4) 贪心合并相邻片段，尽量填满每块。
  //    关键：严格按「合并后的实际长度」判断，绝不能因为放不下就丢弃片段——
  //    早期实现用 curLen + seg.len 估算漏算分隔符，导致每次换块丢一段（实测丢 10~19%）。
  const out = [];
  let cur = '';
  for (const seg of segments) {
    if (!cur) { cur = seg.text; continue }
    const joined = cur + seg.text
    if (Array.from(joined).length <= max) {
      cur = joined
    } else {
      out.push(cur)
      cur = seg.text
    }
  }
  if (cur) out.push(cur)

  // 保守校验：合并后总字数不应少于原文的 99%（空白归一造成的差异除外）
  const outChars = out.reduce((n, s) => n + Array.from(s).length, 0)
  const srcChars = Array.from(text).length
  if (!out.length || outChars < srcChars * 0.99) {
    // 兜底：退回纯字符硬切，保证绝对不丢
    const arr = Array.from(text)
    const hard = []
    for (let i = 0; i < arr.length; i += max) hard.push(arr.slice(i, i + max).join(''))
    return hard
  }
  return out;
}


/**
 * 展示用文本归一：NFC + 折叠空白 + 去首尾空白。
 * 刻意不用 NFKC —— 那会把中文全角标点（，。！）也拆成 ASCII，渲染给用户看会变形；
 * 匹配用的强归一化在 tokenize.normalizeText() 里做（NFKC + 小写）。
 */
function cleanText(text) {
  if (text == null) return '';
  let s = String(text);
  try {
    s = s.normalize('NFC');
  } catch {
    /* ignore */
  }
  return s.replace(/\s+/g, ' ').trim();
}

function normalizeTags(tags) {
  const out = [];
  if (!Array.isArray(tags)) return out;
  for (const t of tags) {
    const v = cleanText(t).slice(0, 40);
    if (!v) continue;
    if (!out.includes(v)) out.push(v);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function sanitizeMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {};
  let s;
  try {
    s = JSON.stringify(meta);
  } catch {
    return { _dropped: 'meta not serializable' };
  }
  if (s.length > 8000) return { _dropped: 'meta too large' };
  return JSON.parse(s);
}

// ---- 内容清洗：防止思考过程 / 工具原始输出污染记忆库 --------------------------
// 记忆库应只保存"值得长期记住的内容"，而不是模型的推理草稿或工具的原始返回。
// 这里在写入入口做一道防线；宁可少存，也不要把噪音永久落盘。

/** 常见的思考标签对（部分开源模型会把推理过程包在标签里一起输出） */
const THINK_TAG_RE = /<(think|thought|thought_process|thinking|reasoning)>[\s\S]*?<\/\1>/gi;
/** 流式残留：只有开标签没有闭标签时，从开标签截断到结尾 */
const THINK_OPEN_RE = /<(think|thought|thought_process|thinking|reasoning)>[\s\S]*$/i;

/** 工具原始输出的判定：整段就是 JSON / 长到没有信息量 */
function looksLikeRawToolOutput(s) {
  const t = s.trim();
  if (!t) return false;
  // 纯 JSON 对象/数组（尝试解析，避免误杀正文里引用 JSON 片段的笔记）
  if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
    try {
      JSON.parse(t);
      return true;
    } catch {
      /* 不是合法 JSON，按普通文本处理 */
    }
  }
  return false;
}

/**
 * 清洗待写入的记忆正文。
 * @param {string} text 原始文本
 * @param {object} opts { role?: string, maxLen?: number }
 * @returns {string} 清洗后的文本（可能为空字符串，调用方需自行判断）
 */
function sanitizeMemoryText(text, opts = {}) {
  if (typeof text !== 'string') return '';
  let s = text;

  // 1) 剔除思考标签及其内容
  s = s.replace(THINK_TAG_RE, '');
  s = s.replace(THINK_OPEN_RE, '');

  // 2) 工具角色：纯 JSON 的原始返回不存
  if (opts.role === 'tool') {
    if (looksLikeRawToolOutput(s)) return '';
  }

  // 3) 无论什么角色，整段是纯 JSON 的都不值得作为"记忆"
  if (looksLikeRawToolOutput(s)) return '';

  s = s.trim();

  // 4) 超长截断（保留头部，尾部标注），避免单条吃掉大量存储
  const maxLen = Number.isFinite(opts.maxLen) ? opts.maxLen : 8000;
  if (s.length > maxLen) {
    s = `${s.slice(0, maxLen)}\n… [已截断，原文 ${s.length} 字]`;
  }
  return s;
}


function makeId() {
  return 'm' + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

function edgeKey(a, b) {
  return a < b ? `${a}\u0001${b}` : `${b}\u0001${a}`;
}

/** 排序 & 去重字符串数组 */
function uniqStrings(list) {
  const out = [];
  for (const s of list || []) {
    const v = String(s == null ? '' : s);
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * 目录守卫：允许 DSH_HOME 下的专用记忆子目录（默认 memory-nebula-data），
 * 但拒绝磁盘根目录、用户主目录和 DSH_HOME 本身，避免把 JSONL 写到宽泛位置。
 * 更早版本曾拒绝一切包含 .dsh 的路径段，与插件当前的数据布局相冲突。
 * @param {string} dir
 * @returns {string} 绝对路径
 */
function assertSafeDir(dir) {
  const abs = path.resolve(String(dir || ''));
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  if (norm(abs) === norm(path.parse(abs).root)) {
    throw new Error(`memory: refusing to use a filesystem root (got: ${abs})`);
  }
  const homeDsh = path.join(os.homedir(), '.dsh');
  const forbidden = [os.homedir(), homeDsh, process.env.DSH_HOME].filter(Boolean);
  if (forbidden.some((parent) => norm(abs) === norm(parent))) {
    throw new Error(`memory: refusing to use a broad home directory (got: ${abs})`);
  }
  return abs;
}

// ---------------------------------------------------------------------------
// 文件原语
// ---------------------------------------------------------------------------

/**
 * 读 JSONL：每行 JSON → onLine(obj)。坏行只记数不抛错（容忍崩溃留下的半行）。
 * @param {string} file
 * @param {(obj: any) => void} onLine
 * @returns {{lines: number, bad: number, bytes: number}}
 */
function readJsonl(file, onLine) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { lines: 0, bad: 0, bytes: 0 };
    throw err;
  }
  const bytes = Buffer.byteLength(text, 'utf8');
  if (!text) return { lines: 0, bad: 0, bytes };
  let lines = 0;
  let bad = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    lines++;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      bad++;
      continue;
    }
    try {
      onLine(obj);
    } catch {
      bad++;
    }
  }
  return { lines, bad, bytes };
}

/**
 * 同 readJsonl，但额外给出每一行的字节区间 —— 薄索引靠它记录原文位置。
 *
 * 为什么要单独写一个：readJsonl 先把整个文件解码成字符串再 split，拿不到准确的
 * 字节偏移（多字节字符会让字符串下标 ≠ 字节下标）。这里直接在 Buffer 上按 0x0A 切，
 * 偏移天然是字节口径，和 fs.read(fd, buf, 0, len, offset) 一致。
 *
 * @param {string} file
 * @param {(obj:any, off:number, len:number) => void} onLine
 * @returns {{lines:number, bad:number, bytes:number}}
 */
function readJsonlOffset(file, onLine) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    if (err.code === 'ENOENT') return { lines: 0, bad: 0, bytes: 0 };
    throw err;
  }
  if (!buf.length) return { lines: 0, bad: 0, bytes: 0 };
  let lines = 0;
  let bad = 0;
  let start = 0;
  for (let i = 0; i <= buf.length; i++) {
    if (i !== buf.length && buf[i] !== 0x0a) continue;
    let end = i;
    // 去掉行尾 \r（Windows 上手工编辑过的文件）
    if (end > start && buf[end - 1] === 0x0d) end--;
    if (end > start) {
      const raw = buf.toString('utf8', start, end);
      const trimmed = raw.trim();
      if (trimmed) {
        lines++;
        let obj;
        try {
          obj = JSON.parse(trimmed);
        } catch {
          bad++;
          obj = null;
        }
        if (obj) {
          try {
            // 偏移按 trim 前的原始行算；缩进过的行会把 offset 偏出去，
            // 所以这里用「原始行起点 + 前导空白字节数」还原真实起点
            const lead = Buffer.byteLength(raw, 'utf8') - Buffer.byteLength(raw.trimStart(), 'utf8');
            onLine(obj, start + lead, Buffer.byteLength(trimmed, 'utf8'));
          } catch {
            bad++;
          }
        }
      }
    }
    start = i + 1;
  }
  return { lines, bad, bytes: buf.length };
}

/** 数一个文件的非空行（trace.jsonl 用；不存在算 0） */
function countLines(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return 0;
    throw err;
  }
  if (!text) return 0;
  let n = 0;
  for (const raw of text.split('\n')) if (raw.trim()) n++;
  return n;
}

/**
 * 清理上次运行遗留的原子写临时文件（`<file>.tmp-<pid>-<hex>`）。
 *
 * 只会删掉「属于本进程」或「所属进程已不存在」的临时文件——
 * 绝不能无差别删除：多实例并存时，别的进程可能正在写自己的 tmp，
 * 删掉会让它 rename 失败、丢掉这次快照。
 *
 * @param {string} dir 数据目录
 * @returns {{removed:string[], kept:string[]}}
 */
function cleanupStaleTmpFiles(dir) {
  const removed = [];
  const kept = [];
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { removed, kept };
  }
  for (const name of names) {
    const m = /\.tmp-(\d+)-[0-9a-f]+$/i.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    // pid 仍在运行且不是自己 → 保留（对方可能正在写）
    if (pid !== process.pid && isPidAlive(pid)) {
      kept.push(name);
      continue;
    }
    const full = path.join(dir, name);
    try {
      fs.rmSync(full, { force: true });
      removed.push(name);
    } catch {
      // 被占用/无权限就留着，下次启动再试
      kept.push(name);
    }
  }
  return { removed, kept };
}

/**
 * 判断 pid 对应的进程是否还活着。
 * EPERM 表示进程存在但无权限发信号 —— 仍算存活，不能删它的临时文件。
 */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** 追加一行（append 只写一行，崩溃最多丢最后一行，读入时会当坏行跳过） */
/** 数一个文件里有多少个换行（只看字节，不解析 JSON） */
function countNewlines(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return 0;
  }
  let n = 0;
  let i = -1;
  while ((i = buf.indexOf(10, i + 1)) !== -1) n++;
  return n;
}

function readRange(file, from, to) {
  const len = Math.max(0, to - from);
  if (!len) return Buffer.alloc(0);
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, from);
    return buf.subarray(0, n);
  } finally {
    fs.closeSync(fd);
  }
}

function fileBytes(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function appendLine(file, obj) {
  // 返回这一行在文件里的字节区间，供薄索引记录原文位置（懒加载用）。
  const data = JSON.stringify(obj) + '\n';
  const len = Buffer.byteLength(data, 'utf8');
  // 先写再定位：O_APPEND 保证这次写在文件末尾的一段连续区间，
  // 起点 = 写完后的大小 - 本行字节数。
  // 旧实现是「先 stat 再写」——多进程同时写时 stat 到的位置会过期，
  // 记进薄索引的偏移就是错的，懒加载会把别人那行的原文读给你（2026-11-30 修）。
  const fd = fs.openSync(file, 'a');
  let end = 0;
  try {
    fs.writeSync(fd, data, null, 'utf8');
    end = fs.fstatSync(fd).size;
  } finally {
    fs.closeSync(fd);
  }
  // len 去掉行尾换行，只覆盖 JSON 本体；end 是下一行的起点字节位置
  return { off: Math.max(0, end - len), len: len - 1, end };
}

/** 人类可读的时间差（renderContext 用） */
function formatAge(ms) {
  const sec = Math.max(0, ms) / 1000;
  if (sec < 60) return '刚刚';
  const min = sec / 60;
  if (min < 60) return `${Math.floor(min)}分钟前`;
  const hr = min / 60;
  if (hr < 24) return `${Math.floor(hr)}小时前`;
  const day = hr / 24;
  if (day < 30) return `${Math.floor(day)}天前`;
  const mon = day / 30;
  if (mon < 12) return `${Math.floor(mon)}个月前`;
  return `${Math.floor(mon / 12)}年前`;
}

/**
 * 惰性 text 的共享 getter/setter。
 *
 * 关键：必须复用同一对函数，不能在每个节点里内联箭头函数/方法——
 * 2.3 万个节点 × 2 个闭包 = 4.7 万个函数对象，光分配和 GC 就上百毫秒。
 * 这里用 `this` 取节点自身，因此一对函数足够所有节点共用。
 */
function thinTextGetter() {
  if (this._textCache != null) return this._textCache;
  const t = this._mem ? this._mem._readTextAt(this._off, this._len) : '';
  this._textCache = t;
  return t;
}

function thinTextSetter(v) {
  Object.defineProperty(this, 'text', { value: v, writable: true, enumerable: true, configurable: true });
  this._textCache = v == null ? '' : v;
}

// ---------------------------------------------------------------------------
// NebulaMemory
// ---------------------------------------------------------------------------

class NebulaMemory {
  /**
   * @param {{dir: string, log?: Function|Object, options?: Object, weights?: Object}} options
   */
  constructor(options = {}) {
    if (!options || !options.dir) throw new TypeError('memory: new NebulaMemory({ dir }) 缺少 dir');
    this.dir = assertSafeDir(options.dir);
    this.fileNodes = path.join(this.dir, 'nodes.jsonl');
    this.fileEdges = path.join(this.dir, 'edges.jsonl');
    this.fileIndex = path.join(this.dir, 'index.json');
    this.fileThin = path.join(this.dir, 'index.thin.json');
    this.fileTrace = path.join(this.dir, 'trace.jsonl');

    // 可选存储后端：默认 file（主路径一行不动）；sqlite 走独立模式。
    this._backend = options.backend || 'file';
    this._storage = null; // init 时按需创建
    if (!['file', 'sqlite'].includes(this._backend)) {
      throw new TypeError(`memory: 未知 backend "${this._backend}"（支持 file | sqlite）`);
    }

    this.opts = { ...DEFAULTS, ...(options.options || {}) };
    // 允许在顶层直接覆盖常用参数，写起来更顺手
    for (const k of Object.keys(DEFAULTS)) {
      if (options[k] != null) this.opts[k] = options[k];
    }
    this.weights = { ...DEFAULT_WEIGHTS, ...(options.weights || {}) };
    this._logger = options.log || null;

    /** @type {Map<string, any>} 存活节点 */
    this.nodes = new Map();
    /** @type {Map<string, any>} 所有原始记录（含 tombstone），用于导出/统计 */
    this._raw = new Map();
    /** @type {Map<string, {a:string,b:string,w:number}>} */
    this.edgeMap = new Map();
    /** @type {Map<string, Map<string, number>>} 邻接表 */
    this.adj = new Map();
    /** @type {Map<string, Set<string>>} 倒排索引 */
    this.postings = new Map();
    /** @type {Map<string, number>} document frequency */
    this.df = new Map();

    this._idfCache = new Map();
    this._idfVersion = -1;
    this._dfVersion = 0;
    this.version = 0;

    this._nodeLines = 0;
    this._edgeLines = 0;
    // 本实例「已经读到/写到」的 jsonl 字节边界。
    // 写薄索引时用它而不是 fs.statSync：否则持有旧视图的进程会写出
    // 「内容少、大小新」的假自洽索引，把别人新写的记录静默吞掉（2026-11-30 踩到）。
    this._nodeBytes = 0;
    this._edgeBytes = 0;
    // 见过「别的进程追加」吗？见过就永不写薄索引 —— 并发下本实例的节点视图是残缺的，
    // 写出来的薄索引会「大小对、行数少」，把别人写的行静默吞掉（2026-11-30 并发实测）。
    this._sawExternalAppend = false;
    this._badLines = 0;
    this._indexDirty = true;
    this._indexMeta = null;
    this._writesSinceIndex = 0;
    this._pending = new Set();
    this._ready = false;
    this._initPromise = null;
    this._closed = false;

    // —— 原文位点缓存（LRU，二级；_textCache 仍是节点级热点一级）——
    /** @type {Map<string, string>} key = `${off}:${len}`，插入顺序即访问顺序（最旧在前） */
    this._textLru = new Map();
    this._textLruBytes = 0;

    // —— 异步落盘（新增能力；懒创建，只有调用 async API 时才启 worker）——
    this._asyncWriter = null;
    // 热路径 index.json 快照派发到 worker 后的在途 promise（close 前等它落完）
    this._pendingSnapshot = null;

    // —— 薄索引状态 ——
    /** 本次 init 是否走了薄索引路径（决定 text 是懒加载还是已在内存） */
    this._thin = false;
    /** 薄索引里记下的墓碑数（_raw 未加载时 _statsSync 用它） */
    this._tombstones = 0;
    /** _raw 是否已按需全量加载（exportAll(includeDeleted) 会触发） */
    this._rawLoaded = false;
    /** 薄索引是否需要重写（压缩重写了 jsonl 后偏移全部失效） */
    this._thinDirty = true;

    // —— v2：trace / 巩固节流 / 轮次计数 ——
    this._traceLines = 0;
    this._traceSeq = 0;
    // 累计召回次数：与 trace.jsonl 的行数无关，不受 traceMax 裁剪影响。
    // 双引擎下 Hindsight 有自己的 recallCount，本地侧需要独立记录才能合并统计。
    this._recallTotal = 0;
    this._lastConsolidateAt = 0;
    this._lastSummaryRefreshAt = 0; // L3 画像摘要上次刷新的时刻（tick 节流用）
    this._lastTickAt = 0;
    this._lastSleepAt = 0;
    this._observeTurns = 0;
    this._turnCounter = 0;
    /** 无向边 key 归一（dynamics.js 也通过 mem._edgeKey 使用） */
    this._edgeKey = edgeKey;
  }

  // -- 日志 -----------------------------------------------------------------

  _log(level, ...args) {
    const logger = this._logger;
    const msg = args
      .map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.message : JSON.stringify(a)))
      .join(' ');
    if (!logger) return;
    try {
      if (typeof logger === 'function') {
        logger(`[memory:${level}] ${msg}`);
      } else if (typeof logger[level] === 'function') {
        logger[level](msg);
      } else if (typeof logger.log === 'function') {
        logger.log(msg);
      }
    } catch {
      /* 日志失败不能影响主流程 */
    }
  }

  // -- 生命周期 -------------------------------------------------------------

  /** @returns {Promise<NebulaMemory>} */
  async init() {
    if (this._closed) throw new Error('memory: instance already closed');
    if (this._ready) return this;
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      fs.mkdirSync(this.dir, { recursive: true });

      // —— 可选后端分流（默认 file 路径：以下整段不执行，行为逐字不变）——
      if (this._backend === 'sqlite') {
        // 硬约束：混跑/回落一律拒绝，绝不"写了 sqlite 却读不到"。
        // 1) 同目录已有非空 nodes.jsonl（文件后端数据）→ 拒绝，避免两套数据歧义。
        let fileBytes = 0;
        try { fileBytes = fs.statSync(this.fileNodes).size } catch { /* 不存在 */ }
        if (fileBytes > 0) {
          throw new Error(
            `memory backend=sqlite: 目录已存在非空 nodes.jsonl（文件后端数据，${fileBytes} 字节）。` +
            `拒绝混跑，请用空目录或迁移后再开 sqlite。`
          );
        }
        // 2) node:sqlite 不可用（Node<22.5 / 模块缺失）→ 直接报错，不静默回落 file。
        let DatabaseSync;
        try {
          const mod = await import('node:sqlite');
          if (typeof mod.DatabaseSync !== 'function') throw new Error('node:sqlite 无 DatabaseSync');
          DatabaseSync = mod.DatabaseSync;
        } catch (err) {
          throw new Error(
            `memory backend=sqlite: node:sqlite 不可用（${err.message}）。` +
            `需要 Node>=22.5；不会静默回落 file，以免写入后读不到。`
          );
        }
        this._storage = new storageAdapter.SqliteStorageAdapter(this.dir, DatabaseSync);
        this._log('info', `backend=sqlite: ${this.dir}`);
        // sqlite 模式：加载全部节点/边到内存（KV 整表读本就快），禁用薄索引与位点懒加载。
        const recs = this._storage.readNodes();
        for (const raw of recs) {
          if (!raw || raw.id == null || typeof raw.text !== 'string') continue;
          const id = String(raw.id);
          this._raw.set(id, raw);
          if (raw.deleted) continue;
          const node = this._adopt(raw);
          if (node) this.nodes.set(id, node);
        }
        this._nodeLines = recs.length;
        this._nodeBytes = 0;
        this._rawLoaded = true;
        this._thin = false;
        const edges = this._storage.readEdges();
        for (const e of edges) {
          const a = String(e.a == null ? e.source : e.a), b = String(e.b == null ? e.target : e.b);
          if (!a || !b || a === b) continue;
          const key = edgeKey(a < b ? a : b, a < b ? b : a);
          if (e.deleted) { this.edgeMap.delete(key); continue; }
          const lo = a < b ? a : b, hi = a < b ? b : a;
          this.edgeMap.set(key, {
            a: lo, b: hi,
            w: clamp(num(e.w == null ? e.weight : e.w, 1), 0.01, 10),
            kind: dynamics.isValidEdgeKind(e.kind) ? e.kind : EDGE_KIND.SEMANTIC,
            lastFired: Number.isFinite(e.lastFired) ? e.lastFired : Number.isFinite(e.ts) ? e.ts : Date.now(),
            fireCount: Number.isFinite(e.fireCount) ? e.fireCount : 1,
          });
        }
        this._edgeLines = edges.length;
        this._rebuildDerived();
        const snap = this._storage.readSnapshot();
        if (snap) this._indexMeta = snap;
        this._ready = true;
        this._scheduleAutoCompact();
        this._log('info', `backend=sqlite ready: nodes=${this.nodes.size} edges=${this.edgeMap.size}`);
        return this;
      }

      // —— 默认 file 后端：反向混跑硬拦截 ——
      // 若同目录已有 sqlite 数据（storage.sqlite 非空），用 file 模式打开会读到空 JSONL，
      // 造成「数据写了却看不到」。强制要求显式 backend=sqlite（或迁走 sqlite 文件）。
      try {
        const sqSize = fs.statSync(path.join(this.dir, 'storage.sqlite')).size;
        if (sqSize > 0) {
          throw new Error(
            `memory backend=file: 目录已有 sqlite 数据（storage.sqlite ${sqSize} 字节）。` +
            `拒绝混跑：请显式传 backend:'sqlite' 打开，或先迁移数据。`
          );
        }
      } catch (err) {
        if (err && err.message && err.message.startsWith('memory backend=file:')) throw err;
        // 文件不存在（ENOENT）→ 正常，无 sqlite 数据
      }

      // 回收上次未及清理的原子写临时文件（崩溃/重启会留下 0 字节残壳）
      try {
        const swept = cleanupStaleTmpFiles(this.dir);
        if (swept.removed.length) {
          this._log('info', `startup swept ${swept.removed.length} stale tmp file(s): ${swept.removed.join(', ')}`);
        }
        if (swept.kept.length) {
          this._log('warn', `startup kept ${swept.kept.length} tmp file(s) in use: ${swept.kept.join(', ')}`);
        }
      } catch (e) {
        this._log('warn', `startup tmp sweep failed (ignored): ${e.message}`);
      }
      // 加载用户自定义词表（行业错别字/术语），文件不存在时静默跳过
      try {
        const r = typoCorrect.loadUserDict(this.dir);
        if (r && r.typo) this._log('info', `typo user-dict loaded: ${r.typo} entries from ${r.source}`);
      } catch (e) {
        this._log('warn', `typo user-dict load failed (ignored): ${e.message}`);
      }
      // 三个文件保持始终存在，便于外部工具/备份直接扫目录
      for (const file of [this.fileNodes, this.fileEdges]) {
        if (!fs.existsSync(file)) fs.writeFileSync(file, '', 'utf8');
      }
      // 薄索引优先：命中就只读骨架（不碰原文），否则回落全量重建。
      // 判定条件是「薄索引版本对得上 + nodes/edges 文件的字节数与记录一致」，
      // 任一不符都视为失效（进程被强杀时不会走 close()，薄索引会落后于 jsonl）。
      const thin = this._loadThinIndex();
      if (thin) {
        this._applyThinIndex(thin);
      } else {
        this._loadNodes();
        this._loadEdges();
        this._rebuildDerived();
        this._loadIndexSnapshotMeta();
      }
      this._traceLines = countLines(this.fileTrace);
      if (this._indexMeta) {
        this._lastConsolidateAt = num(this._indexMeta.lastConsolidateAt, 0);
        this._lastTickAt = num(this._indexMeta.lastTickAt, 0);
    this._lastSleepAt = num(this._indexMeta.lastSleepAt, 0);
        this._traceSeq = num(this._indexMeta.traceSeq, 0);
        this._recallTotal = num(this._indexMeta.recallTotal, 0);
        // 首次升级到带计数器的版本时，index meta 里没有 recallTotal；
        // 用 trace.jsonl 的现有行数做初始值，避免把历史召回全部丢掉
        // （trace 受 traceMax 裁剪，所以只能作为一次性起点，之后靠自增）。
        if (this._recallTotal === 0) this._recallTotal = this._traceLines;
      }
      this._ready = true;
      if (this._indexDirty) this._writeIndexSnapshot();
      // 没走薄索引（首次升级 / 失效）→ 立刻补建一份，下一次启动就走快路径
      if (!thin) this._writeThinIndex();
      this._scheduleAutoCompact();   // 重启加载后若追加历史已膨胀，排一次自动压缩
      this._log(
        'info',
        `ready dir=${this.dir} nodes=${this.nodes.size} edges=${this.edgeMap.size} badLines=${this._badLines}`
      );
      return this;
    })();
    try {
      return await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  _assertReady() {
    if (this._closed) throw new Error('memory: 实例已关闭（close() 之后需要新建实例）');
    if (!this._ready) throw new Error('memory: 未初始化，请先 await init()');
  }

  /** 关闭：落 pending 更新 → 必要时压缩 → 落索引快照。可重复调用。 */
  async close() {
    if (!this._ready) return;
    if (this._autoCompactTimer) { clearTimeout(this._autoCompactTimer); this._autoCompactTimer = null; }
    // 睡眠整理：低频 + 大库才跑（默认开；opts.sleepOnClose=false 可关）
    if (this.opts.sleepOnClose !== false) {
      const interval = num(this.opts.sleepIntervalHours, 24) * 3600000;
      if (
        this.nodes.size > num(this.opts.sleepMinNodes, 5000) &&
        Date.now() - num(this._lastSleepAt, 0) > interval
      ) {
        try {
          await this.sleepCycle({ now: Date.now() });
        } catch (e) {
          this._log('warn', `sleepCycle failed (ignored): ${e.message}`);
        }
      }
    }
    this._flushPending();
    this._maybeCompact();
    if (this._traceLines > num(this.opts.traceMax, 200)) this._compactTrace();
    // 先等在途的热路径快照写盘完成，避免旧 worker 写入覆盖下面同步写的更新快照。
    await this._awaitPendingSnapshot();
    // 快照/薄索引都是缓存，close 不能因为一次并发 rename 失败就抛异常：
    // 旧快照会在下次启动时因位点校验不符被重建，数据本身在 jsonl 里。
    try {
      this._writeIndexSnapshot();
    } catch (e) {
      this._log('warn', `close: index.json 写入失败（下次启动会重建）: ${e.message}`);
    }
    try {
      this._writeThinIndex();
    } catch (e) {
      this._log('warn', `close: index.thin.json 写入失败（下次启动会全量重建）: ${e.message}`);
    }
    this._log('info', `closed dir=${this.dir} nodes=${this.nodes.size} edges=${this.edgeMap.size}`);
    if (this._asyncWriter) {
      try { this._asyncWriter.close() } catch { /* ignore */ }
      this._asyncWriter = null;
    }
    if (this._storage) {
      try { this._storage.close() } catch { /* ignore */ }
      this._storage = null;
    }
    this._ready = false;
    this._closed = true;
  }

  /**
   * 睡眠整理（Sleep Cycle）—— 纯规则的本地保洁，0 token。
   *
   * 做三件事：① 裁掉「极低权重 + 从未触发 + 长期未动」的边；② 把长期没被访问、
   * importance 极低的短寒暄节点标记 archived（**不删除**，随时可恢复）；
   * ③ 有改动就做一次物理压实（重复行合并 + JSONL 重写）。
   *
   * 护栏（这些一律不清理）：importance >= 0.9、summary 层、profile 类型、
   * meta 里带 hindsightSynced / synced / experience / observation 的节点。
   *
   * @param {{now?:number, dryRun?:boolean}} [opts]
   * @returns {Promise<Object>} 统计（dryRun 时不落盘）
   */
  async sleepCycle(opts = {}) {
    this._assertReady();
    const now = num(opts.now, Date.now());
    const dryRun = opts.dryRun === true;
    const DAY = 86400000;
    const t0 = Date.now();
    const edgeIdle = num(this.opts.sleepEdgeIdleDays, 90) * DAY;
    const edgeMinW = num(this.opts.sleepEdgeMinWeight, 0.05);
    const junkIdle = num(this.opts.sleepJunkDays, 30) * DAY;
    const junkMaxImp = num(this.opts.sleepJunkMaxImportance, 0.05);
    const result = {
      at: now,
      dryRun,
      edgesPruned: 0,
      junkArchived: 0,
      compacted: false,
      durationMs: 0,
      before: { nodes: this.nodes.size, edges: this.edgeMap.size },
      after: null,
    };

    const isProtected = (n) => {
      if (n.archived) return true;
      if (num(n.importance, 0) >= 0.9) return true;
      if (n.layer === 'summary') return true;
      if (n.kind === 'profile') return true;
      const m = n.meta || {};
      if (m.hindsightSynced || m.synced === true || m.experience || m.observation) return true;
      return false;
    };

    // ① 断边：只删边，不删节点
    for (const e of [...this.edgeMap.values()]) {
      if (num(e.fireCount, 0) > 0) continue;
      if (num(e.w, 1) >= edgeMinW) continue;
      if (now - num(e.lastFired, now) < edgeIdle) continue;
      result.edgesPruned++;
      if (!dryRun) this._removeEdge(e);
    }

    // ② 垃圾归档：只归档短寒暄，正文（哪怕很短）只要不是寒暄就不动
    const JUNK = /^(嗯+|恩+|哦+|好|好的|行|可以|谢谢|多谢|收到|明白|了解|知道了|ok|okay|thanks|thank you|在吗)[。！？.!?~～]*$/i;
    for (const n of [...this.nodes.values()]) {
      if (isProtected(n)) continue;
      if (num(n.importance, 0) > junkMaxImp) continue;
      if (now - num(n.lastAccessAt, num(n.ts, now)) < junkIdle) continue;
      const txt = String(n.text || '').trim();
      if (!txt || txt.length > 12 || !JUNK.test(txt)) continue;
      result.junkArchived++;
      if (dryRun) continue;
      this._unindexNode(n);
      n.archived = true;
      n.archivedAt = now;
      this._indexNode(n);
      this._appendNode(n);
    }

    // ③ 物理压实：有改动才做
    if (!dryRun && (result.edgesPruned > 0 || result.junkArchived > 0)) {
      this._flushPending();
      this._compactNodesNow = true;
      this._maybeCompact();
      this._compactNodesNow = false;
      await this._awaitPendingSnapshot();
      this._writeIndexSnapshot();
      this._writeThinIndex();
      result.compacted = true;
    }

    if (!dryRun) {
      this._lastSleepAt = now;
      this._indexDirty = true;
      await this._awaitPendingSnapshot();
      this._writeIndexSnapshot();
    }
    result.after = { nodes: this.nodes.size, edges: this.edgeMap.size };
    result.durationMs = Date.now() - t0;
    this._log(
      'info',
      `sleepCycle${dryRun ? ' (dryRun)' : ''}: edges-${result.edgesPruned} junk-${result.junkArchived} compacted=${result.compacted} ${result.durationMs}ms`
    );
    return result;
  }

  /**
   * 手动压缩（实例保持可用）：落 pending → 强制重写 nodes/edges jsonl → 落索引快照。
   * 只序列化内存里的存活集，规模再大也是亚秒级；收益是磁盘文件和下一次冷启动。
   * @returns {Promise<{ok:boolean, durationMs:number, before:Object, after:Object, dir:string}>}
   */
  async compact() {
    this._assertReady();
    const t = Date.now();
    const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
    const before = {
      nodeLines: this._nodeLines,
      edgeLines: this._edgeLines,
      nodesMB: +(sizeOf(this.fileNodes) / 1048576).toFixed(1),
      edgesMB: +(sizeOf(this.fileEdges) / 1048576).toFixed(1),
      alive: { nodes: this.nodes.size, edges: this.edgeMap.size },
    };
    this._flushPending();
    this._compactNodesNow = true;
    this._maybeCompact();
    this._compactNodesNow = false;
    if (this._traceLines > num(this.opts.traceMax, 200)) this._compactTrace();
    await this._awaitPendingSnapshot();
    this._writeIndexSnapshot();
    this._writeThinIndex();
    const after = {
      nodeLines: this._nodeLines,
      edgeLines: this._edgeLines,
      nodesMB: +(sizeOf(this.fileNodes) / 1048576).toFixed(1),
      edgesMB: +(sizeOf(this.fileEdges) / 1048576).toFixed(1),
      alive: { nodes: this.nodes.size, edges: this.edgeMap.size },
    };
    const out = { ok: true, durationMs: Date.now() - t, before, after, dir: this.dir };
    this._log('info', `compact: nodeLines ${before.nodeLines} -> ${after.nodeLines}, ${before.nodesMB}MB -> ${after.nodesMB}MB in ${out.durationMs}ms`);
    return out;
  }

  /** 懒取异步落盘门面（只有调用 async API 时才启 worker）。 */
  _getAsyncWriter() {
    if (!this._asyncWriter) this._asyncWriter = new AsyncAtomicWriter();
    return this._asyncWriter;
  }

  /**
   * 异步压缩（新增 API，不改同步 compact）：与 compact 等价，但把 nodes/edges 的
   * fsync+rename 放进 worker，await 期间主线程事件循环不阻塞。
   *
   * 关键：payload（lines 字符串 + offset）在主线程生成，节点状态（_off/_len/
   * _nodeLines/_nodeBytes）在 dispatch 时立即更新——不在 worker ack 后改，
   * 否则 await 期间召回会读到旧偏移。worker 只收纯字符串，不碰 mem/状态。
   * @returns {Promise<{ok:boolean, durationMs:number, before:Object, after:Object, dir:string}>}
   */
  async compactAsync() {
    this._assertReady();
    // sqlite 模式没有 JSONL 可重写：走同步 compact（只写 storage 快照），不产生 nodes.jsonl
    if (this._backend === 'sqlite') return this.compact();
    const t = Date.now();
    const sizeOf = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
    const before = {
      nodeLines: this._nodeLines,
      edgeLines: this._edgeLines,
      nodesMB: +(sizeOf(this.fileNodes) / 1048576).toFixed(1),
      edgesMB: +(sizeOf(this.fileEdges) / 1048576).toFixed(1),
      alive: { nodes: this.nodes.size, edges: this.edgeMap.size },
    };
    this._flushPending();
    const writer = this._getAsyncWriter();

    // await 期间若有并发写入（remember/forget 等把新行追加到了旧文件），
    // worker 的整文件重写会盖掉那几行；检测到 this.version 变化就重序列化再写，
    // 直到状态稳定（最多 4 轮）。重试从当前 this.nodes 重新生成，包含新写入。
    let stable = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const verBefore = this.version;
      // —— 主线程生成 payload + 立即改状态（与同步 _maybeCompact 同语义）——
      this._clearTextLru();
      if (this._thin) this._hydrateAll();
      const nodeLines = [];
      let off = 0;
      for (const n of this.nodes.values()) {
        const line = JSON.stringify(this._publicNode(n));
        const len = Buffer.byteLength(line, 'utf8');
        Object.defineProperty(n, '_off', { value: off, writable: true, enumerable: false, configurable: true });
        Object.defineProperty(n, '_len', { value: len, writable: true, enumerable: false, configurable: true });
        off += len + 1;
        nodeLines.push(line);
      }
      const nodeData = nodeLines.length ? nodeLines.join('\n') + '\n' : '';
      this._nodeLines = nodeLines.length;
      this._nodeBytes = off;
      this._thinDirty = true;
      const edgeLines = [];
      for (const e of this.edgeMap.values()) edgeLines.push(JSON.stringify(e));
      const edgeData = edgeLines.length ? edgeLines.join('\n') + '\n' : '';
      this._edgeLines = edgeLines.length;

      // —— dispatch 到 worker（FIFO 保证同文件 rename 顺序）——
      await writer.write(this.fileNodes, nodeData);
      await writer.write(this.fileEdges, edgeData);
      this._edgeBytes = fileBytes(this.fileEdges);
      if (this.version === verBefore) { stable = true; break; }
    }
    if (!stable) this._log('warn', 'compactAsync: 写入持续并发，已重试 4 轮仍未稳定，保留最后一次快照');
    if (this._traceLines > num(this.opts.traceMax, 200)) this._compactTrace();
    await this._writeIndexSnapshotAsync();
    await this._writeThinIndexAsync();

    const after = {
      nodeLines: this._nodeLines,
      edgeLines: this._edgeLines,
      nodesMB: +(sizeOf(this.fileNodes) / 1048576).toFixed(1),
      edgesMB: +(sizeOf(this.fileEdges) / 1048576).toFixed(1),
      alive: { nodes: this.nodes.size, edges: this.edgeMap.size },
    };
    const out = { ok: true, durationMs: Date.now() - t, before, after, dir: this.dir };
    this._log('info', `compactAsync: nodeLines ${before.nodeLines} -> ${after.nodeLines} in ${out.durationMs}ms`);
    return out;
  }

  /** 异步写薄索引：payload 在主线程生成，写走 worker。 */
  async _writeThinIndexAsync() {
    if (this._sawExternalAppend) {
      this._log('info', 'skip thin index (external appends observed)');
      return;
    }
    const payload = this._buildThinIndexPayload();
    await this._getAsyncWriter().write(this.fileThin, JSON.stringify(payload));
    this._thinDirty = false;
    this._thin = true;
  }

  /** 异步写索引快照：payload 在主线程生成，写走 worker（状态在 dispatch 时更新）。 */
  async _writeIndexSnapshotAsync() {
    await this._dispatchIndexSnapshot();
  }

  /**
   * 自动压缩调度：追加行数超过 存活×autoCompactRatio 时，延迟 autoCompactDelayMs 执行。
   * 压缩只重写存活集（亚秒级），不阻塞当前请求；阈值防抖保证一次写突发只压一次。
   */
  _scheduleAutoCompact() {
    if (this._autoCompactTimer || this._closed) return;
    const ratio = num(this.opts.autoCompactRatio, 2.5);
    if (ratio <= 0) return; // 0 = 关闭
    if (this._nodeLines <= Math.max(200, this.nodes.size * ratio)) return;
    this._autoCompactTimer = setTimeout(async () => {
      this._autoCompactTimer = null;
      if (this._closed || !this._ready) return;
      try {
        this._flushPending();
        this._compactNodesNow = true;
        this._maybeCompact();
        this._compactNodesNow = false;
        if (this._traceLines > num(this.opts.traceMax, 200)) this._compactTrace();
        await this._awaitPendingSnapshot();
        this._writeIndexSnapshot();
        // 压缩重写了 nodes.jsonl，偏移全部失效 → 立刻重写薄索引，
        // 否则下次启动会因位点不符回落到全量重建（2 秒级）。
        this._writeThinIndex();
        this._log('info', `auto-compact done: nodeLines=${this._nodeLines} nodes=${this.nodes.size}`);
      } catch (e) {
        this._log('warn', `auto-compact failed: ${e.message}`);
      }
    }, Math.max(0, num(this.opts.autoCompactDelayMs, 5000)));
    this._autoCompactTimer.unref?.();
  }

  // -- 写入 -----------------------------------------------------------------

  /**
   * 记住一条。
   * @param {{text:string, kind?:string, tags?:string[], importance?:number, source?:string, meta?:Object, ts?:number}} input
   * @returns {Promise<{id:string, deduped:boolean, node:Object}>}
   */
  async remember(input = {}) {
    this._assertReady();
    // 超长文本自动切块（2026-11-23 修复静默截断：原实现直接 slice(0, 2000)）
    const cleaned = cleanText(input.text);
    // 敏感信息脱敏：必须在**算词频之前**（否则原文 token 进倒排索引）且
    // 在**长文分块之前**（否则跨行私钥块会被从中间切断，正则就匹配不到了）
    const redacted = this._redactForWrite(cleaned);
    const raw = redacted.text;
    const chunks = splitText(raw, MAX_TEXT);
    if (chunks.length > 1) {
      const docId = `doc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      this._log('info', `remember: 文本 ${Array.from(raw).length} 字超上限，自动切为 ${chunks.length} 块 (docId=${docId})`);
      const ids = [];
      for (let i = 0; i < chunks.length; i++) {
        const r = await this._rememberOne({
          ...input,
          text: chunks[i],
          _noDedupe: true,
          _redactTypes: redacted.types,
          meta: { ...(input.meta || {}), docId, chunkIndex: i, chunkTotal: chunks.length },
        });
        ids.push(r.id);
        // 同文档相邻块连边，便于召回时整篇聚合
        if (i > 0) {
          try {
            this._addEdge(ids[i - 1], r.id, 1, { kind: EDGE_KIND.SEMANTIC, source: 'chunk' })
          } catch (e) {
            this._log('warn', `remember: 块间连边失败 (${e.message})`)
          }
        }
      }
      return { id: ids[0], ids, deduped: false, chunks: chunks.length, docId, node: this._publicNode(this.nodes.get(ids[0])) };
    }
    return this._rememberOne({ ...input, text: raw, _redactTypes: redacted.types });
  }

  /**
   * 冲突裁决：新记录若与既有记录「同主体、同谓词类、极性相反」，把旧的标 superseded。
   * 铁律：只降权不删除；importance>=0.9 的永固节点豁免；已经 superseded 的不重复处理。
   * @returns {{id:string, claim:Object, supersededBy:string[]}|null}
   */
  _markConflicts(rec, now) {
    if (this.opts.conflictResolve === false) return null;
    const claim = conflict.parseClaim(rec.text);
    if (!claim) return null;
    rec.meta = { ...(rec.meta || {}), claim };
    const superseded = [];
    for (const old of this.nodes.values()) {
      if (old.id === rec.id) continue;
      // scope 隔离：冲突裁决只在同可见性组内进行（private 不能跨 agent 互斥）
      if (old.scope === 'private' || rec.scope === 'private') {
        if (old.scope !== rec.scope || old.agentId !== rec.agentId) continue;
      }
      const c = old.meta && old.meta.claim;
      if (!c) continue;
      if (!conflict.isConflict(c, claim)) continue;
      if (num(old.importance, 0) >= 0.9) continue; // 永固节点豁免
      if (old.meta.supersededBy) continue;
      this._unindexNode(old);
      old.meta = { ...old.meta, supersededBy: rec.id, supersededAt: now };
      old.importance = clamp(num(old.importance, 0.5) * 0.3, num(this.opts.importanceFloor, 0.02), 1);
      this._indexNode(old);
      this._appendNode(old);
      superseded.push(old.id);
    }
    if (superseded.length) {
      this._log('info', `conflict: "${claim.s}" 的新陈述取代了 ${superseded.length} 条旧记忆`);
    }
    return { id: rec.id, claim, supersededBy: superseded };
  }

  /** 单条写入（被 remember 调用；超长已在调用方切块）。 */
  async _rememberOne(input = {}) {
    const rec = this._buildRecord(input);
    rec._tf = this._tfFor(rec);

    // 同 kind 余弦 > 阈值 → 不新增，更新已有节点的时间与重要性。
    // 例外：长文档切块（input._noDedupe）必须整块独立保存 —— 同一篇文档的相邻块
    // 本就高度相似，若互相去重会把整篇压成一条，等于又丢了内容（2026-11-23 实测确认）。
    const dup = input._noDedupe ? null : this._findDuplicate(rec);
    if (dup) {
      const now = rec.ts;
      this._unindexNode(dup);
      dup.ts = now; // 重新确认 → 时间前移
      dup.lastAccessAt = Math.max(num(dup.lastAccessAt, dup.ts), now);
      dup.importance = clamp01(Math.max(dup.importance, rec.importance));
      dup.tags = normalizeTags([...dup.tags, ...rec.tags]);
      if (rec.source && rec.source !== 'unknown') dup.source = rec.source;
      if (rec.meta && Object.keys(rec.meta).length) dup.meta = { ...(dup.meta || {}), ...rec.meta };
      dup._tf = this._tfFor(dup);
      this._indexNode(dup);
      this._appendNode(dup);
      this.version++;
      this._dfVersion++;
      this._indexDirty = true;
      this._maybeFlushIndex();
      this._log('debug', `dedupe hit ${dup.id}`);
      return { id: dup.id, deduped: true, node: this._publicNode(dup), superseded: [] };
    }

    this.nodes.set(rec.id, rec);
    this._indexNode(rec);
    this._appendNode(rec);
    this.version++;
    this._dfVersion++;
    this._indexDirty = true;
    this._maybeFlushIndex();
    // 冲突裁决：必须在新节点已落库之后跑（旧记录的 supersededBy 要指向真实 id）
    const conflictResult = this._markConflicts(rec, rec.ts);
    return {
      id: rec.id,
      deduped: false,
      node: this._publicNode(rec),
      superseded: conflictResult ? conflictResult.supersededBy : [],
    };
  }

  /**
   * 连一条星云边（无向）。
   * @param {string} aId
   * @param {string} bId
   * @param {number} [weight]
   * @param {{kind?:string}} [meta] kind: semantic | hebbian | explicit（默认 semantic）
   */
  async link(aId, bId, weight = 1, meta = {}) {
    this._assertReady();
    const a = String(aId == null ? '' : aId);
    const b = String(bId == null ? '' : bId);
    if (!a || !b) throw new TypeError('memory: link(a, b) 需要两个 id');
    if (a === b) throw new Error('memory: link(a, b) 不允许自连');
    if (!this.nodes.has(a)) throw new Error(`memory: link 失败，节点不存在: ${a}`);
    if (!this.nodes.has(b)) throw new Error(`memory: link 失败，节点不存在: ${b}`);
    const edge = this._addEdge(a, b, weight, meta);
    this.version++;
    return { ok: true, a: edge.a, b: edge.b, weight: edge.w, kind: edge.kind };
  }

  /**
   * 软删除：写 tombstone，索引与图里摘掉，磁盘记录保留（close 时压缩才清理）。
   * @param {string} id
   */
  async forget(id) {
    this._assertReady();
    const key = String(id == null ? '' : id);
    const node = this.nodes.get(key);
    if (!node) return { ok: false, error: 'not_found', id: key };
    const now = Date.now();
    this._unindexNode(node);
    this.nodes.delete(key);
    this._removeEdgesOf(key);
    this._pending.delete(key);
    node.deleted = true;
    node.deletedAt = now;
    this._appendNode(node); // tombstone：同 id 后写覆盖先写
    this.version++;
    this._dfVersion++;
    this._indexDirty = true;
    this._maybeFlushIndex();
    this._log('info', `forget ${key}`);
    return { ok: true, id: key };
  }

  // -- 检索 -----------------------------------------------------------------

  /**
   * 召回。
   * @param {string} query
   * @param {{limit?:number, kind?:string, kinds?:string[], tag?:string, minScore?:number,
   *          includeDormant?:boolean, includeArchived?:boolean, trackAccess?:boolean, debug?:boolean}} [options]
   * @returns {Promise<Array<Object>>}
   */
  /**
   * 增量吸收「别的进程刚追加」的节点/边。只在 opts.watchExternalWrites=true 时由 recall 调用。
   * 判定依据是字节边界：比本实例已知的大 → 读尾部增量；变小 → 说明别人压缩重写过，全量重载。
   * @returns {{changed:boolean, reloaded?:boolean}}
   */
  _syncExternalAppends() {
    if (this._backend === 'sqlite') return { changed: false }; // sqlite 无 JSONL 外部追加
    if (!this._ready) return { changed: false };
    const nodeSize = fileBytes(this.fileNodes);
    const edgeSize = fileBytes(this.fileEdges);
    if (nodeSize < this._nodeBytes || edgeSize < this._edgeBytes) {
      this._reloadFromDisk();
      return { changed: true, reloaded: true };
    }
    let changed = false;

    if (nodeSize > this._nodeBytes) {
      const from = this._nodeBytes;
      const text = readRange(this.fileNodes, from, nodeSize).toString('utf8');
      let pos = 0;
      let consumed = 0;
      let lines = 0;
      for (;;) {
        const nl = text.indexOf('\n', pos);
        if (nl < 0) break; // 只处理完整行：末尾半行可能正在被别的进程写
        const line = text.slice(pos, nl);
        const len = Buffer.byteLength(line, 'utf8');
        const off = from + consumed;
        pos = nl + 1;
        consumed += len + 1;
        lines++;
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          this._badLines++;
          continue;
        }
        if (!obj || obj.id == null || typeof obj.text !== 'string') {
          this._badLines++;
          continue;
        }
        const id = String(obj.id);
        this._raw.set(id, obj);
        const existing = this.nodes.get(id);
        if (existing) this._unindexNode(existing);
        if (obj.deleted) {
          this.nodes.delete(id);
        } else {
          const node = this._adopt(obj);
          if (node) {
            node._tf = this._tfFor(node);
            this._indexNode(node);
            this.nodes.set(id, node);
          } else {
            this.nodes.delete(id);
          }
        }
      }
      this._nodeBytes = from + consumed;
      this._nodeLines += lines;
      changed = true;
    }

    if (edgeSize > this._edgeBytes) {
      const from = this._edgeBytes;
      const text = readRange(this.fileEdges, from, edgeSize).toString('utf8');
      let pos = 0;
      let consumed = 0;
      let lines = 0;
      for (;;) {
        const nl = text.indexOf('\n', pos);
        if (nl < 0) break;
        const line = text.slice(pos, nl);
        const len = Buffer.byteLength(line, 'utf8');
        pos = nl + 1;
        consumed += len + 1;
        lines++;
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          this._badLines++;
          continue;
        }
        if (!obj || obj.a == null || obj.b == null) {
          this._badLines++;
          continue;
        }
        const a = String(obj.a);
        const b = String(obj.b);
        if (!a || !b || a === b) continue;
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const key = edgeKey(lo, hi);
        if (obj.deleted) {
          const e = this.edgeMap.get(key);
          if (e) {
            this.edgeMap.delete(key);
            const ma = this.adj.get(e.a);
            if (ma) ma.delete(e.b);
            const mb = this.adj.get(e.b);
            if (mb) mb.delete(e.a);
          }
        } else {
          const edge = {
            a: lo,
            b: hi,
            w: clamp(num(obj.w, 1), 0.01, 10),
            kind: dynamics.isValidEdgeKind(obj.kind) ? obj.kind : EDGE_KIND.SEMANTIC,
            lastFired: num(obj.lastFired, Date.now()),
            fireCount: num(obj.fireCount, 1),
          };
          this.edgeMap.set(key, edge);
          this._applyEdgeToAdj(edge);
        }
      }
      this._edgeBytes = from + consumed;
      this._edgeLines += lines;
      changed = true;
    }

    if (changed) {
      this.version++;
      this._dfVersion++;
      this._indexDirty = true;
      this._log('debug', `external appends absorbed: nodes=${this.nodes.size} edges=${this.edgeMap.size}`);
    }
    return { changed };
  }

  /** 文件被别的进程压缩/重写过（字节变少）→ 偏移全失效，全量重载 */
  _reloadFromDisk() {
    this._clearTextLru(); // 文件被重写，旧位点缓存全部失效
    this._thin = false;
    this._loadNodes();
    this._loadEdges();
    this._rebuildDerived();
    this._loadIndexSnapshotMeta();
    this.version++;
    this._log('info', `external rewrite detected → full reload: nodes=${this.nodes.size}`);
  }

  async recall(query, options = {}) {
    this._assertReady();
    // 多进程共用目录时，先把别的进程刚追加的行吸收进来（默认关；单进程不需要）
    if (this.opts.watchExternalWrites === true) this._syncExternalAppends();
    // 2026-11-23：加错别字纠正 + 同义词 + 画像反哺扩展。
    // 注意：recall() 与 recallFragments()/runRecall() 是两条独立路径，
    // 扩展必须在这里也算一遍，否则 MCP/API 侧（走 recall）享受不到。
    const typoFix = typoCorrect.correctQuery(query, {
      enabled: options.fixTypos !== false,
    });
    const qAfterTypo = typoFix.corrected;
    const synExpand = recallSynonyms.expandQuery(qAfterTypo, {
      enabled: options.expandSynonyms !== false,
    });
    const profBoost = profileRecall.boostPersonalQuery(this, qAfterTypo, {
      enabled: options.profileBoost !== false,
      agentId: options.agentId,
    });
    const extraTokens = [...synExpand.expansions, ...profBoost.tokens];
    const qEffective = extraTokens.length ? (qAfterTypo + ' ' + extraTokens.join(' ')) : qAfterTypo;

    const qv = this._queryVector(qEffective);
    if (!qv.w.size) return [];

    const limit = clamp(Math.floor(num(options.limit, 6)), 1, 50);
    const kinds = options.kinds || (options.kind ? [options.kind] : null);
    const minScore = num(options.minScore, this.opts.minScore);
    const includeDormant = options.includeDormant === true;
    const includeArchived = options.includeArchived === true;

    // 候选集：所有 query token 的倒排并集
    const cand = new Set();
    for (const token of qv.w.keys()) {
      const ids = this.postings.get(token);
      if (!ids) continue;
      for (const id of ids) cand.add(id);
    }
    if (!cand.size) return [];

    const now = Date.now();
    const w = this.weights;
    // 召回策略：hybrid（默认，四臂融合）/ lex（纯词法）/ graph（词法 × 图权重加强）
    const strategy = options.strategy || 'hybrid';
    if (!['lex', 'graph', 'hybrid'].includes(strategy)) {
      throw new Error(`invalid strategy: ${strategy}（支持 lex | graph | hybrid）`);
    }
    const halfLife = Math.max(0.5, num(this.opts.halfLifeDays, 30));
    const scored = [];

    for (const id of cand) {
      const node = this.nodes.get(id);
      if (!node) continue;
      if (!recallArms.visibleTo(node, options)) continue; // scope 隔离（老路径）
      if (kinds && !kinds.includes(node.kind)) continue;
      if (options.tag && !node.tags.includes(options.tag)) continue;
      if (!includeArchived && node.archived) continue;
      // 冲突裁决：被新陈述取代的旧记忆默认不参与召回（includeSuperseded=true 可查历史）
      if (options.includeSuperseded !== true && node.meta && node.meta.supersededBy) continue;
      if (!includeDormant && node.dormant) continue;

      const lexical = this._tfidfCosine(node._tf, qv);
      if (lexical <= 0) continue;

      const ageDays = Math.max(0, (now - num(node.lastAccessAt, node.ts)) / DAY_MS);
      // FSRS：R = exp(-Δt/S)，S 缺失时回落到 halfLifeDays（兼容旧库）。
      // importance 满值（≥1.0）= 置顶/永久事实，retention 恒为 1。
      const retention = dynamics.retention(node, now, halfLife);
      const decay = w.decay === 1 ? retention : Math.pow(retention, w.decay);
      const impFactor = 0.5 + w.importance * clamp01(node.importance);
      const graphFactor = 1 + w.graph * Math.min(this.opts.graphBonusCap, this._neighborWeight(id, cand) * this.opts.graphBonusScale);
      const dormantFactor = node.dormant ? this.opts.dormantPenalty : 1;
      const lexicalPart = w.tfidf === 1 ? lexical : Math.pow(lexical, w.tfidf);
      // 三种策略共用同一候选集，只在打分公式上分叉：
      //   lex    → 纯词法（精确匹配时最稳，不受陈旧度/图影响）
      //   graph  → 词法 × 图权重（同一次召回里共同激活过的邻居加分）
      //   hybrid → 四臂默认公式（词法 × 衰减 × 重要性 × 图 × dormant）
      let score;
      if (strategy === 'lex') score = lexicalPart;
      else if (strategy === 'graph') score = lexicalPart * graphFactor;
      else score = lexicalPart * decay * impFactor * graphFactor * dormantFactor;
      if (!(score >= minScore)) continue;

      /** @type {any} */
      const hit = {
        id: node.id,
        // 原文留空、排序后再补：薄索引模式下 node.text 是磁盘懒加载，
        // 在候选循环里读它会让每个候选都触发一次 pread（候选动辄上千）。
        text: '',
        score: round(score, 4),
        kind: node.kind,
        tags: node.tags.slice(),
        ts: node.ts,
        importance: round(node.importance, 3),
        ageDays: round(ageDays, 1),
        dormant: !!node.dormant,
      };
      // 打分拆解只在 debug 时给出（默认返回保持契约的紧凑结构）
      if (options.debug) {
        hit.parts = {
          lexical: round(lexical, 4),
          decay: round(decay, 4),
          importance: round(impFactor, 4),
          graph: round(graphFactor, 4),
        };
        // 命中词：节点里实际出现过的 query token，按 query 权重排序（给 explain_recall 用）
        const matched = [];
        for (const [token, tw] of qv.w) {
          if (node._tf && typeof node._tf.has === 'function' && node._tf.has(token)) {
            matched.push({ term: token, weight: round(tw, 4) });
          }
        }
        matched.sort((a, b) => b.weight - a.weight);
        hit.matchedTerms = matched.slice(0, 8);
        hit.strategy = strategy;
      }
      scored.push(hit);
    }

    scored.sort((a, b) => b.score - a.score || b.ts - a.ts);
    const hits = scored.slice(0, limit);
    // 只给最终命中补原文（≤ limit 条）
    for (const hit of hits) {
      const node = this.nodes.get(hit.id);
      if (node) hit.text = node.text;
    }

    // 命中的记忆算一次「访问」：走 FSRS（稳定性增长、act 写回、清 dormant）
    if (options.trackAccess !== false && hits.length) {
      for (const hit of hits) {
        const node = this.nodes.get(hit.id);
        if (node) dynamics.touchNode(this, node, { now, act: clamp01(hit.score) });
      }
    }
    return hits;
  }

  /**
   * 巩固：相似 episode → fact 摘要；importance 随时间衰减；长期未访问的打 dormant。
   * @returns {Promise<Object>} 统计
   */
  async consolidate() {
    this._assertReady();
    const t0 = Date.now();
    const now = Date.now();
    const maxPairs = Math.max(100, Math.floor(num(this.opts.consolidateMaxPairs, 20000)));
    const threshold = num(this.opts.consolidateThreshold, 0.85);

    /** @type {any[]} */
    const episodes = [];
    for (const n of this.nodes.values()) if (n.kind === MEM_KIND.EPISODE) episodes.push(n);

    // 1) 候选对：只在共享 token 的 episode 之间比较（避免 O(n²) 全量两两比较）
    /** @type {Map<string, number>} */
    const pairShared = new Map();
    let pairOverflow = false;
    outer: for (const [token, ids] of this.postings) {
      if (ids.size < 2 || ids.size > 300) continue; // 极常见 token 没有区分度
      const list = [];
      for (const id of ids) {
        const n = this.nodes.get(id);
        if (n && n.kind === MEM_KIND.EPISODE) list.push(n);
      }
      if (list.length < 2) continue;
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          // scope 隔离：private 只与同 agentId 的 private 聚簇，shared 只与 shared 聚簇
          const a = list[i], b = list[j];
          if (a.scope === 'private' || b.scope === 'private') {
            if (a.scope !== b.scope || a.agentId !== b.agentId) continue;
          }
          const key = edgeKey(a.id, b.id);
          pairShared.set(key, (pairShared.get(key) || 0) + 1);
          if (pairShared.size >= maxPairs) {
            pairOverflow = true;
            this._log('warn', `consolidate: 候选对达到上限 ${maxPairs}，本轮只处理已收集部分`);
            break outer;
          }
        }
      }
    }

    // 2) 并查集聚簇
    const parent = new Map();
    for (const ep of episodes) parent.set(ep.id, ep.id);
    const find = (x) => {
      let root = x;
      while (parent.get(root) !== root) root = parent.get(root);
      let cur = x;
      while (parent.get(cur) !== cur) {
        const next = parent.get(cur);
        parent.set(cur, root);
        cur = next;
      }
      return root;
    };
    const union = (x, y) => {
      const rx = find(x);
      const ry = find(y);
      if (rx !== ry) parent.set(rx, ry);
    };

    let compared = 0;
    for (const [key, shared] of pairShared) {
      if (shared < 2) continue; // 只共享 1 个 bigram 太弱，不算相似
      const [a, b] = key.split('\u0001');
      const na = this.nodes.get(a);
      const nb = this.nodes.get(b);
      if (!na || !nb) continue;
      compared++;
      const sim = this._tfidfCosinePair(na._tf, nb._tf);
      if (sim >= threshold) union(a, b);
    }

    /** @type {Map<string, any[]>} */
    const groups = new Map();
    for (const ep of episodes) {
      const root = find(ep.id);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(ep);
    }

    // 3) 每个簇 → 一个 fact 摘要节点（代表句 + 最长公共子串，不用 LLM）
    let factsCreated = 0;
    let factsMerged = 0;
    let episodesConsolidated = 0;
    let edgesAdded = 0;
    const minCluster = Math.max(2, Math.floor(num(this.opts.consolidateMinCluster, 2)));
    const maxCluster = Math.max(2, Math.floor(num(this.opts.consolidateMaxCluster, 12)));

    for (const members of groups.values()) {
      if (members.length < minCluster) continue;
      const top = members
        .slice()
        .sort((x, y) => y.importance - x.importance || y.ts - x.ts)
        .slice(0, maxCluster);
      const draft = this._buildFactDraft(top, now);
      const dup = this._findDuplicate(draft);
      /** @type {any} */
      let fact;
      if (dup) {
        this._unindexNode(dup);
        dup.ts = now;
        dup.importance = clamp01(Math.max(dup.importance, draft.importance));
        dup.tags = normalizeTags([...dup.tags, ...draft.tags]);
        dup.meta = {
          ...(dup.meta || {}),
          from: uniqStrings([...(Array.isArray(dup.meta && dup.meta.from) ? dup.meta.from : []), ...draft.meta.from]),
          clusterSize: top.length,
          consolidatedAt: now,
        };
        dup._tf = this._tfFor(dup);
        this._indexNode(dup);
        this._appendNode(dup);
        fact = dup;
        factsMerged++;
      } else {
        fact = draft;
        this.nodes.set(fact.id, fact);
        this._indexNode(fact);
        this._appendNode(fact);
        factsCreated++;
      }
      this.version++;
      this._dfVersion++;

      for (const m of top) {
        const already = m.meta && m.meta.consolidatedInto;
        if (already === fact.id) continue;
        m.meta = { ...(m.meta || {}), consolidatedInto: fact.id, consolidatedAt: now };
        this._appendNode(m);
        this._writesSinceIndex++;
        const sim = Math.max(0.5, this._tfidfCosinePair(fact._tf, m._tf));
        if (!this.edgeMap.has(edgeKey(fact.id, m.id))) {
          this._addEdge(fact.id, m.id, round(sim, 3));
          edgesAdded++;
        }
        episodesConsolidated++;
      }
    }

    // 4) importance 时间衰减 + dormant 标记（只打标，不删除）
    let decayed = 0;
    let dormantMarked = 0;
    let dormantCleared = 0;
    const changed = new Set();
    const decayHalfLife = Math.max(1, num(this.opts.decayHalfLifeDays, 90));
    const dormantDays = Math.max(1, num(this.opts.dormantDays, 60));
    for (const n of this.nodes.values()) {
      const idleDays = Math.max(0, (now - num(n.lastAccessAt, n.ts)) / DAY_MS);
      // importance 满值（≥1.0）= 置顶/永久事实，跳过 importance 衰减（否则 pin 会被 consolidate 慢慢压下去）
      if (idleDays >= 0.5 && clamp01(n.importance) < 1) {
        const next = Math.max(this.opts.importanceFloor, n.importance * Math.exp(-idleDays / decayHalfLife));
        if (n.importance - next > 0.001) {
          n.importance = round(next, 4);
          changed.add(n.id);
          decayed++;
        }
      }
      if (n.kind === MEM_KIND.EPISODE) {
        const shouldDormant = idleDays >= dormantDays && n.importance < 0.5;
        if (shouldDormant && !n.dormant) {
          n.dormant = true;
          changed.add(n.id);
          dormantMarked++;
        } else if (!shouldDormant && n.dormant) {
          n.dormant = false;
          changed.add(n.id);
          dormantCleared++;
        }
      }
    }
    for (const id of changed) {
      const n = this.nodes.get(id);
      if (n) this._appendNode(n);
    }

    // 5) L3 画像摘要（确定性模板；没有任何画像/事实素材时返回 null）
    // consolidate 刚处理完 episode/fact，画像素材可能变了，这里无条件重算一次。
    // refreshSummary 内部已保证"内容未变不写盘"，所以不会产生重复行。
    const summary = dynamics.refreshSummary(this, { now });
    this._lastSummaryRefreshAt = now;

    this._lastConsolidateAt = now;
    this._flushPending();
    this._maybeFlushIndex(true);
    this._indexDirty = true;
    await this._awaitPendingSnapshot();
    this._writeIndexSnapshot();

    const result = {
      ok: true,
      scannedEpisodes: episodes.length,
      candidatePairs: pairShared.size,
      comparedPairs: compared,
      pairOverflow,
      clusters: [...groups.values()].filter((g) => g.length >= minCluster).length,
      episodeGroups: groups.size,
      factsCreated,
      factsMerged,
      episodesConsolidated,
      edgesAdded,
      decayed,
      dormantMarked,
      dormantCleared,
      durationMs: Date.now() - t0,
      // v2：L3 画像摘要
      summaryId: summary ? summary.id : null,
      summaryUpdated: !!(summary && summary.updated),
    };
    this._log('info', `consolidate ${JSON.stringify(result)}`);
    return result;
  }

  // -- 渲染 / 统计 ----------------------------------------------------------

  /**
   * 生成给大脑用的紧凑中文块（总长 <= maxContextChars，默认 800 字）。
   * @param {Array<Object>} hits recall 结果或任意含 text/kind/tags/ts 的节点数组
   * @param {{maxChars?:number, header?:string}} [options]
   * @returns {string}
   */
  renderContext(hits, options = {}) {
    const list = Array.isArray(hits) ? hits : [];
    if (!list.length) return '';
    const max = clamp(Math.floor(num(options.maxChars, this.opts.maxContextChars)), 120, 4000);
    const header = options.header || '【记忆】';
    const now = Date.now();
    const seen = new Set();
    const lines = [];
    let used = charLen(header) + 1; // 标题 + 换行

    for (const h of list) {
      if (!h) continue;
      const text = cleanText(h.text || '');
      if (!text) continue;
      const dedupeKey = text.slice(0, 40);
      if (seen.has(dedupeKey)) continue;
      const label = this._labelFor(h);
      const age = formatAge(now - num(h.ts, now));
      const fixed = `- [${label}] （${age}）`;
      const room = max - used - charLen(fixed) - 1;
      if (room < 12) break; // 放不下有意义的正文了
      const body = truncateChars(text, room);
      const line = `- [${label}] ${body}（${age}）`;
      const cost = charLen(line) + 1;
      if (used + cost > max) break;
      used += cost;
      seen.add(dedupeKey);
      lines.push(line);
    }
    return lines.length ? `${header}\n${lines.join('\n')}` : '';
  }

  /**
   * @returns {Promise<{nodes:number, edges:number, bytes:number, tombstones:number, dormant:number,
   *                    kinds:Object, files:Object, lines:Object, version:number, dir:string}>}
   */
  async stats() {
    this._assertReady();
    return this._statsSync();
  }

  /**
   * 调试/自检用：用当前语料的 idf 算两段文本的 tf-idf 余弦。
   * 不写盘、不改状态。注意结果依赖库内已有文档（idf 是语料相关的）。
   * @param {string} textA
   * @param {string} textB
   * @param {string[]} [tagsA]
   * @param {string[]} [tagsB]
   * @returns {number}
   */
  similarity(textA, textB, tagsA = [], tagsB = []) {
    const a = { text: cleanText(textA), tags: normalizeTags(tagsA) };
    const b = { text: cleanText(textB), tags: normalizeTags(tagsB) };
    if (!a.text || !b.text) return 0;
    return this._tfidfCosinePair(this._tfFor(a), this._tfFor(b));
  }

  /**
   * 导出全部内存数据（调试 / 迁移用），同步返回。
   * @param {{includeDeleted?:boolean}} [options]
   */
  exportAll(options = {}) {
    const includeDeleted = options.includeDeleted === true;
    // 导出要完整正文：薄索引模式下原文只在磁盘上，先一次性读回
    if (this._thin) this._hydrateAll();
    // 墓碑记录只存在于 nodes.jsonl，_raw 在薄索引模式下是空的，按需全量加载
    if (includeDeleted) this._ensureRawLoaded();
    const nodes = [];
    for (const n of this.nodes.values()) nodes.push(this._publicNode(n));
    if (includeDeleted) {
      for (const [id, raw] of this._raw) {
        if (this.nodes.has(id)) continue;
        if (raw && raw.deleted) nodes.push(raw);
      }
    }
    const edges = Array.from(this.edgeMap.values()).map((e) => ({ ...e }));
    return {
      app: APP,
      dir: this.dir,
      nodes,
      edges,
      layers: this.layerStats(),
      stats: this._statsSync(),
      scoring: {
        weights: { ...this.weights },
        recallWeights: { ...recallArms.RECALL_WEIGHTS },
        halfLifeDays: this.opts.halfLifeDays,
        decayHalfLifeDays: this.opts.decayHalfLifeDays,
        dormantDays: this.opts.dormantDays,
        dormantPenalty: this.opts.dormantPenalty,
        dedupeThreshold: this.opts.dedupeThreshold,
        consolidateThreshold: this.opts.consolidateThreshold,
        minScore: this.opts.minScore,
        // v2 检索 / 动力学
        recallTopK: this.opts.recallTopK,
        budgetChars: this.opts.budgetChars,
        mmrLambda: this.opts.mmrLambda,
        mmrThreshold: this.opts.mmrThreshold,
        hebbEta: this.opts.hebbEta,
        hebbMinProduct: this.opts.hebbMinProduct,
        archiveRetention: this.opts.archiveRetention,
        archiveMinDays: this.opts.archiveMinDays,
        synapseIdleDays: this.opts.synapseIdleDays,
        synapseDecay: this.opts.synapseDecay,
        hebbianMaxPerNode: this.opts.hebbianMaxPerNode,
        synapseMinWeight: this.opts.synapseMinWeight,
      },
      trace: this._traceLines,
      index: this._indexMeta,
    };
  }

  // -- 记忆星云 v2 公开 API -------------------------------------------------

  /**
   * 四臂召回（词法 / 激活 / 图扩散 / 画像）+ MMR 去冗余 + 片段预算。
   * 命中即按 FSRS 记账，同一次召回共同激活的节点之间加深赫布边，并写 trace.jsonl。
   * @param {string} query
   * @param {{topK?:number, budgetChars?:number, includeArchived?:boolean, includeDormant?:boolean,
   *          trackAccess?:boolean, mmrLambda?:number, mmrThreshold?:number, now?:number}} [options]
   * @returns {Promise<{query:string, ts:number, latencyMs:number, fragments:any[],
   *                    byLayer:Object, text:string, stats:Object, hebbian:Object}>}
   */
  async recallFragments(query, options = {}) {
    this._assertReady();
    const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
    const topK = clamp(Math.floor(num(options.topK, this.opts.recallTopK)), 1, 24);
    const budgetChars = clamp(Math.floor(num(options.budgetChars, this.opts.budgetChars)), 200, 4000);
    const includeArchived = options.includeArchived === true;
    const includeDormant = options.includeDormant === true || includeArchived;
    const trackAccess = options.trackAccess !== false;
    const t0 = Date.now();

    const recalled = recallArms.runRecall(this, query, {
      now,
      topK,
      includeArchived,
      includeDormant,
      includeSuperseded: options.includeSuperseded === true,
      agentId: options.agentId,
      mmrLambda: num(options.mmrLambda, this.opts.mmrLambda),
      mmrThreshold: num(options.mmrThreshold, this.opts.mmrThreshold),
    });

    let hebbian = { created: 0, reinforced: 0, pairs: 0 };
    if (trackAccess) {
      for (const p of recalled.picked) {
        const node = this.nodes.get(p.id);
        if (node) dynamics.touchNode(this, node, { now, act: clamp01(p.actNorm) });
      }
      const acts = new Map();
      for (const p of recalled.picked) acts.set(p.id, clamp01(p.actNorm));
      hebbian = dynamics.applyHebbian(this, acts, { now, source: 'recall' });
    }

    const view = fragmentsView.buildFragment({
      mem: this,
      query,
      recall: recalled,
      topK,
      budgetChars,
      now,
    });
    const latencyMs = Date.now() - t0;

    const trace = {
      id: makeId(),
      query: recalled.query.slice(0, 200),
      ts: now,
      latencyMs,
      seeds: recalled.seeds.map((s) => ({ id: s.id, score: round(s.score, 6) })),
      activated: recalled.activated.map((a) => ({
        id: a.id,
        act: round(a.act, 4),
        hop: a.hop,
        arms: a.arms,
      })),
      picked: recalled.picked.map((p) => ({
        id: p.id,
        score: round(p.score, 6),
        arm: p.arm,
        hop: p.hop || 0,
      })),
      // SPEC §3 里 trace.weights 的键是 lex/act/rec —— 面板按这个名字读，别改名
      weights: {
        lex: recalled.weights.lexical,
        act: recalled.weights.activation,
        rec: recalled.weights.recency,
      },
      candidates: recalled.candidates,
      arms: recalled.arms,
      hebbian: { created: hebbian.created, reinforced: hebbian.reinforced, pairs: hebbian.pairs },
    };
    this._writeTrace(trace);
    this._flushPending();
    this._maybeFlushIndex();

    return {
      query: trace.query,
      ts: now,
      latencyMs,
      fragments: view.fragments,
      byLayer: view.byLayer,
      text: view.text,
      stats: {
        candidates: recalled.candidates,
        tokensUsed: recalled.tokensUsed,
        dropped: view.dropped,
        arms: recalled.arms,
      },
      hebbian: trace.hebbian,
      /* m20505：把种子 / 激活 / 配额 pick 一并返回 —— 主进程要把它发给渲染层，
         星云才能按 hop 给种子/1跳/2跳上色（以前只回 fragments，trace 里 seeds 是空的）。 */
      seeds: trace.seeds,
      activated: trace.activated,
      picked: trace.picked,
      trace,
    };
  }

  /**
   * 观察一轮对话：写事件节点（L0）→ 规则抽取记忆片段（L1）→ 连边 → 赫布 → 视情况巩固。
   * @param {{user?:string, assistant?:string, ts?:number}} [input]
   * @returns {Promise<{ok:boolean, eventId?:string, ts?:number, fragments?:any[], links?:number,
   *                    hebbian?:Object, consolidated?:Object|null, durationMs:number}>}
   */
  async observe(input = {}) {
    this._assertReady();
    const t0 = Date.now();
    const now = Number.isFinite(input.ts) ? Number(input.ts) : Date.now();
    const userText = dynamics.truncateChars(cleanText(input.user || ''), 600);
    const assistantText = dynamics.truncateChars(cleanText(input.assistant || ''), 800);
    if (!userText && !assistantText) {
      return { ok: false, error: 'empty', durationMs: Date.now() - t0 };
    }

    this._turnCounter++;
    this._observeTurns++;

    const eventText = assistantText ? `用户：${userText}｜助手：${assistantText}` : `用户：${userText}`;
    const event = await this.remember({
      text: eventText,
      kind: MEM_KIND.EPISODE,
      tags: ['对话'],
      importance: 0.4,
      source: 'chat',
      ts: now,
      layer: LAYER.EVENT,
      meta: { turn: this._turnCounter, role: 'exchange' },
    });

    const extracted = extract.extractMemories({
      userText: input.user || '',
      assistantText: input.assistant || '',
    });
    const fragments = [];
    for (const item of extracted) {
      const rec = await this.remember({
        text: item.text,
        kind: item.kind,
        tags: item.tags,
        importance: item.importance,
        source: 'extract',
        ts: now,
        layer: LAYER.FRAGMENT,
        meta: { fromEvent: event.id },
      });
      fragments.push({
        id: rec.id,
        text: item.text,
        kind: item.kind,
        tags: Array.isArray(item.tags) ? item.tags.slice() : [],
        importance: item.importance,
        deduped: !!rec.deduped,
      });
    }

    // 事件 ↔ 片段：来源边
    let links = 0;
    for (const f of fragments) {
      await this.link(event.id, f.id, 0.7, { kind: EDGE_KIND.SEMANTIC, source: 'observe' });
      links++;
    }
    // 片段之间：语义相近的互相连（这次对话里同时出现的偏好/事实）
    for (let i = 0; i < fragments.length; i++) {
      for (let j = i + 1; j < fragments.length; j++) {
        const a = this.nodes.get(fragments[i].id);
        const b = this.nodes.get(fragments[j].id);
        if (!a || !b) continue;
        const sim = this._tfidfCosinePair(a._tf || this._tfFor(a), b._tf || this._tfFor(b));
        if (sim >= 0.5) {
          await this.link(a.id, b.id, round(0.4 + 0.4 * sim, 4), {
            kind: EDGE_KIND.SEMANTIC,
            source: 'observe',
          });
          links++;
        }
      }
    }

    // 事件与本次抽取的片段共同激活 → 赫布边（带 (1-w) 上界）
    const acts = new Map();
    acts.set(event.id, 0.8);
    for (const f of fragments) acts.set(f.id, clamp01(f.importance));
    const hebbian = dynamics.applyHebbian(this, acts, { now, source: 'observe' });

    this._flushPending();
    let consolidated = null;
    const every = Math.max(1, Math.floor(num(this.opts.observeConsolidateEvery, 20)));
    const dueByCount = this._observeTurns >= every;
    const dueByTime =
      now - num(this._lastConsolidateAt, 0) >=
      Math.max(0.001, num(this.opts.observeConsolidateDays, 1)) * DAY_MS;
    if (dueByCount || dueByTime) {
      consolidated = await this.consolidate();
      this._observeTurns = 0;
    } else {
      this._maybeFlushIndex();
    }

    return {
      ok: true,
      eventId: event.id,
      ts: now,
      fragments,
      links,
      hebbian,
      consolidated: consolidated
        ? {
            ok: true,
            clusters: consolidated.clusters,
            factsCreated: consolidated.factsCreated,
            summaryId: consolidated.summaryId,
          }
        : null,
      durationMs: Date.now() - t0,
    };
  }

  /**
   * 维护扫描：遗忘/归档（R<0.15 且闲置 >90 天）+ 合成边修剪 + 刷新 L3 摘要 + 到期巩固。
   * @param {{dryRun?:boolean, now?:number}} [options]
   * @returns {Promise<{archived:number, edgesDecayed:number, edgesRemoved:number, scanned:number,
   *                    summaryId:string|null, summaryUpdated:boolean, consolidated:Object|null,
   *                    dryRun:boolean, durationMs:number}>}
   */
  async tick(options = {}) {
    this._assertReady();
    const t0 = Date.now();
    const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
    const dryRun = options.dryRun === true;

    const forget = dynamics.forgetPass(this, { now, dryRun });
    let summary = null;
    let consolidated = null;
    if (!dryRun) {
      // L3 画像摘要按 summaryRefreshMs 节流。
      // tick() 由 server 每 refreshMs(1500ms) 调一次，而画像变化很慢，
      // 没必要每次 tick 都重算并（在内容变化时）重写节点。
      // 0 表示不节流（每次 tick 都算一遍），便于测试。
      const summaryInterval = Math.max(0, num(this.opts.summaryRefreshMs, 300000));
      const summaryDue =
        summaryInterval === 0 ||
        !this._lastSummaryRefreshAt ||
        now - num(this._lastSummaryRefreshAt, 0) >= summaryInterval;
      if (summaryDue) {
        summary = dynamics.refreshSummary(this, { now });
        this._lastSummaryRefreshAt = now;
      }
      const due =
        !this._lastConsolidateAt ||
        now - num(this._lastConsolidateAt, 0) >=
          Math.max(0.001, num(this.opts.tickConsolidateDays, 1)) * DAY_MS;
      if (due) consolidated = await this.consolidate();
      this._lastTickAt = now;
      this._flushPending();
      // index.json 只是缓存，不是数据真相源：仅在索引确实变脏时才落盘。
      // 旧代码这里无条件 _writeIndexSnapshot()，每 1.5 秒重写一次 20MB 快照
      // （导入 2.3 万条后实测同步阻塞 0.7~1.1 秒），空闲时也会把 /ping 拖超时，
      // 工具因此报「记忆服务未就绪」。
      if (this._indexDirty) this._maybeFlushIndex(true);
    }

    return {
      archived: forget.archived,
      edgesDecayed: forget.edgesDecayed,
      edgesRemoved: forget.edgesRemoved,
      hebbianPruned: forget.hebbianPruned,
      scanned: forget.scanned,
      summaryId: summary ? summary.id : null,
      summaryUpdated: !!(summary && summary.updated),
      consolidated: consolidated
        ? {
            clusters: consolidated.clusters,
            factsCreated: consolidated.factsCreated,
            summaryId: consolidated.summaryId,
          }
        : null,
      dryRun,
      durationMs: Date.now() - t0,
    };
  }

  /** 最近 N 条召回 trace（新的在前）。同步；读 trace.jsonl 尾部，不加载进内存常驻。 */
  getTrace(limit = 20) {
    this._assertReady();
    const n = clamp(Math.floor(num(limit, 20)), 1, 200);
    /** @type {any[]} */
    const rows = [];
    readJsonl(this.fileTrace, (obj) => {
      if (obj && typeof obj === 'object') rows.push(obj);
    });
    return rows.slice(-n).reverse();
  }

  /** 分层 / 边类型 / 遗忘状态统计。同步，面板直接调用。 */
  layerStats() {
    this._assertReady();
    const layers = { event: 0, fragment: 0, summary: 0 };
    const edges = { semantic: 0, hebbian: 0, explicit: 0 };
    let archived = 0;
    let dormant = 0;
    let stabilitySum = 0;
    for (const node of this.nodes.values()) {
      const layer = node.layer || dynamics.layerOf(node.kind);
      layers[layer] = (layers[layer] || 0) + 1;
      if (node.archived) archived++;
      if (node.dormant) dormant++;
      stabilitySum += num(node.stability, 1);
    }
    for (const edge of this.edgeMap.values()) {
      const kind = dynamics.isValidEdgeKind(edge.kind) ? edge.kind : EDGE_KIND.SEMANTIC;
      edges[kind] = (edges[kind] || 0) + 1;
    }
    return {
      layers,
      edges,
      archived,
      dormant,
      avgStability: this.nodes.size ? round(stabilitySum / this.nodes.size, 3) : 0,
      nodes: this.nodes.size,
      edgesTotal: this.edgeMap.size,
      tokens: this.postings.size,
      trace: this._traceLines,
      recallTotal: this._recallTotal,
    };
  }

  // -------------------------------------------------------------------------
  // 内部：加载
  // -------------------------------------------------------------------------

  _loadNodes() {
    this.nodes.clear();
    this._raw.clear();
    let invalid = 0;
    // 用带字节偏移的读取器：顺手记下每行位置，薄索引据此做原文懒加载
    const offsets = new Map();
    const res = readJsonlOffset(this.fileNodes, (obj, off, len) => {
      if (!obj || typeof obj !== 'object' || obj.id == null || typeof obj.text !== 'string') {
        invalid++;
        return;
      }
      // 同一 id 后写覆盖先写：天然支持「更新」与 tombstone
      const id = String(obj.id);
      this._raw.set(id, obj);
      offsets.set(id, { off, len });
    });
    this._nodeLines = res.lines;
    this._nodeBytes = fileBytes(this.fileNodes);
    this._badLines += res.bad + invalid;
    for (const [id, raw] of this._raw) {
      if (raw.deleted) continue; // 软删记录留在 _raw 里，不进索引
      const node = this._adopt(raw);
      if (!node) {
        this._raw.delete(id);
        continue;
      }
      const pos = offsets.get(id);
      if (pos) {
        Object.defineProperty(node, '_off', { value: pos.off, writable: true, enumerable: false, configurable: true });
        Object.defineProperty(node, '_len', { value: pos.len, writable: true, enumerable: false, configurable: true });
      }
      this.nodes.set(id, node);
      this._raw.set(id, this._publicNode(node));
    }
    this._rawLoaded = true;
  }

  _loadEdges() {
    this.edgeMap.clear();
    let invalid = 0;
    const res = readJsonl(this.fileEdges, (obj) => {
      if (!obj || typeof obj !== 'object') {
        invalid++;
        return;
      }
      const a = String(obj.a == null ? obj.from : obj.a);
      const b = String(obj.b == null ? obj.to : obj.b);
      if (!a || !b || a === 'undefined' || b === 'undefined' || a === b) {
        invalid++;
        return;
      }
      const key = edgeKey(a, b);
      // 边 tombstone（tick 删除合成边时写）：后写覆盖先写
      if (obj.deleted) {
        this.edgeMap.delete(key);
        return;
      }
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const w = clamp(num(obj.w == null ? obj.weight : obj.w, 1), 0.01, 10);
      const kind = dynamics.isValidEdgeKind(obj.kind) ? obj.kind : EDGE_KIND.SEMANTIC;
      const lastFired = Number.isFinite(obj.lastFired)
        ? Number(obj.lastFired)
        : Number.isFinite(obj.ts)
          ? Number(obj.ts)
          : Date.now();
      const fireCount = Number.isFinite(obj.fireCount) ? Number(obj.fireCount) : 1;
      this.edgeMap.set(key, { a: lo, b: hi, w, kind, lastFired, fireCount });
    });
    this._edgeLines = res.lines;
    this._edgeBytes = fileBytes(this.fileEdges);
    this._badLines += res.bad + invalid;
    // 端点不存在的边（对端被 forget / 或压缩前残留）不参与内存图
    for (const [key, e] of this.edgeMap) {
      if (!this.nodes.has(e.a) || !this.nodes.has(e.b)) this.edgeMap.delete(key);
    }
  }

  /** @param {any} raw */
  _adopt(raw) {
    const id = String(raw.id);
    const text = cleanText(raw.text).slice(0, MAX_TEXT);
    if (!text) return null;
    const kind = KIND_SET.has(raw.kind) ? raw.kind : MEM_KIND.EPISODE;
    const ts = Number.isFinite(raw.ts) ? Number(raw.ts) : Date.now();
    return {
      id,
      kind,
      text,
      tags: normalizeTags(raw.tags),
      importance: clamp01(raw.importance == null ? 0.5 : raw.importance),
      ts,
      source: typeof raw.source === 'string' ? raw.source.slice(0, 120) : 'unknown',
      meta: raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta) ? raw.meta : {},
      vec: Array.isArray(raw.vec) ? raw.vec : undefined,
      access: Number.isFinite(raw.access) ? Number(raw.access) : 0,
      lastAccessAt: Number.isFinite(raw.lastAccessAt) ? Number(raw.lastAccessAt) : ts,
      dormant: !!raw.dormant,
      createdAt: Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : ts,
      // v2 分层 / 动力学状态（旧数据缺字段时按 kind 推断，平滑升级）
      layer: dynamics.layerOf(kind, raw.layer),
      stability: clamp(num(raw.stability, this._defaultStability()), 0.05, 3650),
      archived: !!raw.archived,
      archivedAt: Number.isFinite(raw.archivedAt) ? Number(raw.archivedAt) : 0,
      act: clamp01(num(raw.act, 0)),
      actAt: Number.isFinite(raw.actAt) ? Number(raw.actAt) : 0,
      deleted: false,
      // scope 隔离：老数据缺省 shared；private 仅同 agentId 可见
      scope: raw.scope === 'private' ? 'private' : 'shared',
      agentId: typeof raw.agentId === 'string' ? raw.agentId : undefined,
      _tf: null,
    };
  }

  _defaultStability() {
    return clamp(num(this.opts && this.opts.halfLifeDays, 30), 0.05, 3650);
  }

  _loadIndexSnapshotMeta() {
    this._indexMeta = null;
    let payload = null;
    try {
      payload = JSON.parse(fs.readFileSync(this.fileIndex, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') this._log('warn', `index.json 读取失败（将重建）: ${err.message}`);
    }
    if (payload && typeof payload === 'object') {
      this._indexMeta = {
        app: payload.app,
        indexVersion: payload.indexVersion,
        builtAt: payload.builtAt,
        nodes: payload.nodes,
        edges: payload.edges,
        tokens: payload.tokens,
        trace: payload.trace,
        traceSeq: payload.traceSeq,
        lastConsolidateAt: payload.lastConsolidateAt,
        lastTickAt: payload.lastTickAt,
      lastSleepAt: payload.lastSleepAt,
      };
    }
    const stale =
      !this._indexMeta ||
      this._indexMeta.indexVersion !== INDEX_VERSION ||
      this._indexMeta.nodes !== this.nodes.size ||
      this._indexMeta.edges !== this.edgeMap.size;
    if (stale) this._indexDirty = true;
  }

  _rebuildDerived() {
    this.postings.clear();
    this.df.clear();
    this._idfCache.clear();
    this._idfVersion = -1;
    this.adj.clear();
    for (const node of this.nodes.values()) {
      node._tf = this._tfFor(node);
      this._indexNode(node);
    }
    for (const e of this.edgeMap.values()) this._applyEdgeToAdj(e);
    this._dfVersion++;
  }

  // -------------------------------------------------------------------------
  // 内部：薄索引（index.thin.json）
  //
  // 目标：冷启动不再解析 nodes.jsonl。骨架（元数据 + 词频 + 原文偏移）从
  // index.thin.json 一次读入，原文只在访问 node.text 时按字节区间读那一行。
  // 校验不通过（版本不符 / 文件字节数变了）就回落到全量重建，数据永远以
  // nodes.jsonl 为唯一事实来源。
  // -------------------------------------------------------------------------

  /**
   * 读并校验薄索引。失效返回 null，由调用方回落全量重建。
   * @returns {any|null}
   */
  _loadThinIndex() {
    let buf;
    try {
      buf = fs.readFileSync(this.fileThin);
    } catch (err) {
      if (err.code !== 'ENOENT') this._log('warn', `index.thin.json 读取失败（将全量重建）: ${err.message}`);
      return null;
    }
    let payload;
    try {
      payload = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      this._log('warn', `index.thin.json 解析失败（将全量重建）: ${err.message}`);
      return null;
    }
    if (!payload || typeof payload !== 'object') return null;
    if (payload.app !== APP || payload.thinVersion !== THIN_VERSION || payload.indexVersion !== INDEX_VERSION) {
      this._log('info', `index.thin.json 版本不符（app=${payload.app} thin=${payload.thinVersion} idx=${payload.indexVersion}），全量重建`);
      return null;
    }
    // 拼音索引是可选能力：开启后旧的薄索引里没有 py:/pyi: token，必须重建一次。
    if (this.opts.pinyinIndex !== false && payload.pinyin !== true) {
      this._log('info', 'index.thin.json 缺少拼音 token（pinyinIndex 已开启），全量重建');
      return null;
    }
    // 位点校验：jsonl 字节数与记录一致才可信。
    // 进程被强杀时不会走 close()，追加的节点没进薄索引 → 大小对不上 → 重建。
    const sizeOf = (f) => {
      try {
        return fs.statSync(f).size;
      } catch {
        return 0;
      }
    };
    const nodeBytes = sizeOf(this.fileNodes);
    const edgeBytes = sizeOf(this.fileEdges);
    // 大小相等还不够：并发写时「最后一个写者」的文件大小会等于实际大小，
    // 但它的节点视图可能少了别人写的行 → 必须再比行数。
    const nodeLines = countNewlines(this.fileNodes);
    const edgeLines = countNewlines(this.fileEdges);
    if (
      payload.nodeBytes !== nodeBytes ||
      payload.edgeBytes !== edgeBytes ||
      num(payload.nodeLines, -1) !== nodeLines ||
      num(payload.edgeLines, -1) !== edgeLines
    ) {
      this._log(
        'info',
        `index.thin.json 位点不符（nodes ${payload.nodeBytes}→${nodeBytes} / 行 ${payload.nodeLines}→${nodeLines}, edges ${payload.edgeBytes}→${edgeBytes} / 行 ${payload.edgeLines}→${edgeLines}），全量重建`
      );
      return null;
    }
    if (!Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) return null;
    return payload;
  }

  /**
   * 用薄索引装配内存结构。不读原文——text 装成惰性 getter。
   * @param {any} payload
   */
  _applyThinIndex(payload) {
    this.nodes.clear();
    this._raw.clear();
    this._rawLoaded = false;
    this._thin = true;
    this._tombstones = num(payload.tombstones, 0);
    this._nodeLines = num(payload.nodeLines, 0);
    this._edgeLines = num(payload.edgeLines, 0);
    this._nodeBytes = num(payload.nodeBytes, 0);
    this._edgeBytes = num(payload.edgeBytes, 0);
    this._badLines = 0;

    this.postings.clear();
    this.df.clear();
    this._idfCache.clear();
    this._idfVersion = -1;
    this.adj.clear();

    // 倒排：先把 (token -> ids) 攒成普通数组，循环结束后再批量 new Set。
    // 逐条 has+add 实测 459ms，批量构建只要 293ms（942k 对 token/id）。
    /** @type {Map<string, string[]>} */
    const byToken = new Map();

    for (const rec of payload.nodes) {
      if (!Array.isArray(rec) || rec.length < 20) continue;
      const kind = KIND_SET.has(rec[1]) ? rec[1] : MEM_KIND.EPISODE;
      // 标签快路径：写薄索引时节点的 tags 已经过 normalizeTags（cleanText + 去重 + 截断），
      // 直接复用可省掉 4.7 万次 cleanText 正则；只有形状可疑时才走完整归一化。
      let tags;
      if (!Array.isArray(rec[2])) {
        tags = [];
      } else {
        let clean = true;
        for (const t of rec[2]) {
          if (typeof t !== 'string' || !t || t.length > 40) {
            clean = false;
            break;
          }
        }
        tags = clean ? rec[2].slice(0, MAX_TAGS) : normalizeTags(rec[2]);
      }
      const node = {
        id: String(rec[0]),
        kind,
        tags,
        importance: clamp01(num(rec[3], 0.5)),
        ts: num(rec[4], 0),
        source: typeof rec[5] === 'string' ? rec[5] : 'unknown',
        meta: rec[6] && typeof rec[6] === 'object' && !Array.isArray(rec[6]) ? rec[6] : {},
        access: num(rec[7], 0),
        lastAccessAt: num(rec[8], 0),
        dormant: !!rec[9],
        createdAt: num(rec[10], 0),
        layer: dynamics.layerOf(kind, rec[11]),
        stability: clamp(num(rec[12], this._defaultStability()), 0.05, 3650),
        archived: !!rec[13],
        archivedAt: num(rec[14], 0),
        act: clamp01(num(rec[15], 0)),
        actAt: num(rec[16], 0),
        deleted: false,
        // 向量不是每库都有（本机为 0），有才带上，避免持久化后再写回时丢字段
        vec: Array.isArray(rec[20]) ? rec[20] : undefined,
        // scope 隔离：索引 21/22 是后加字段，老索引（长度 21）缺省 shared
        scope: rec[21] === 1 ? 'private' : 'shared',
        agentId: typeof rec[22] === 'string' && rec[22] ? rec[22] : undefined,
        _tf: null,
      };
      const off = num(rec[17], -1);
      const len = num(rec[18], -1);
      const pairs = Array.isArray(rec[19]) ? rec[19] : [];
      // 词频直接来自薄索引，省掉一次分词
      const tf = new Map();
      for (let i = 0; i + 1 < pairs.length; i += 2) tf.set(String(pairs[i]), num(pairs[i + 1], 0));
      node._tf = tf;
      this._attachLazyText(node, off, len);
      this.nodes.set(node.id, node);
      // 同一个节点的 tf 里 token 天然唯一，直接 push 即可（无需去重）
      for (const tok of tf.keys()) {
        const arr = byToken.get(tok);
        if (arr) arr.push(node.id);
        else byToken.set(tok, [node.id]);
      }
    }

    // 批量建倒排与 df：df 就是该 token 的节点数
    for (const [tok, arr] of byToken) {
      this.postings.set(tok, new Set(arr));
      this.df.set(tok, arr.length);
    }

    // 边：与 _loadEdges 同口径（端点缺失的边丢弃）
    this.edgeMap.clear();
    for (const rec of payload.edges) {
      if (!Array.isArray(rec) || rec.length < 6) continue;
      const a = String(rec[0]);
      const b = String(rec[1]);
      if (!a || !b || a === b) continue;
      if (!this.nodes.has(a) || !this.nodes.has(b)) continue;
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      this.edgeMap.set(edgeKey(lo, hi), {
        a: lo,
        b: hi,
        w: clamp(num(rec[2], 1), 0.01, 10),
        kind: dynamics.isValidEdgeKind(rec[3]) ? rec[3] : EDGE_KIND.SEMANTIC,
        lastFired: num(rec[4], Date.now()),
        fireCount: num(rec[5], 1),
      });
    }
    for (const e of this.edgeMap.values()) this._applyEdgeToAdj(e);
    this._dfVersion++;

    // 计数器与元信息：与 index.json 路径同形状，后面 init() 复用同一段逻辑
    this._indexMeta = {
      app: APP,
      indexVersion: INDEX_VERSION,
      builtAt: payload.builtAt,
      nodes: this.nodes.size,
      edges: this.edgeMap.size,
      tokens: this.postings.size,
      trace: payload.trace,
      traceSeq: payload.traceSeq,
      recallTotal: payload.recallTotal,
      lastConsolidateAt: payload.lastConsolidateAt,
      lastTickAt: payload.lastTickAt,
      lastSleepAt: payload.lastSleepAt,
    };
    // 薄索引是权威，无需因为 index.json 陈旧就重写 19MB 快照
    this._indexDirty = false;
    this._writesSinceIndex = 0;
    this._thinDirty = false;
  }

  /**
   * 给节点装上惰性 text：首次访问才按偏移去 nodes.jsonl 读那一行。
   * 用 getter 而不是改写所有调用点——dynamics / fragments / extract 等模块
   * 都直接用 node.text，装 getter 后它们无需任何改动就自动享受懒加载。
   * @param {any} node
   * @param {number} off 行在文件里的字节偏移
   * @param {number} len 行的字节长度（不含换行）
   */
  _attachLazyText(node, off, len) {
    Object.defineProperty(node, '_off', { value: off, writable: true, enumerable: false, configurable: true });
    Object.defineProperty(node, '_len', { value: len, writable: true, enumerable: false, configurable: true });
    Object.defineProperty(node, '_mem', { value: this, enumerable: false, configurable: true });
    Object.defineProperty(node, '_textCache', { value: null, writable: true, enumerable: false, configurable: true });
    Object.defineProperty(node, '_lazyText', { value: true, writable: true, enumerable: false, configurable: true });
    Object.defineProperty(node, 'text', {
      enumerable: true,
      configurable: true,
      get: thinTextGetter,
      set: thinTextSetter,
    });
  }

  /**
   * 按字节区间读一行原文。失败返回空串——记忆读盘失败不应该让召回整体报错。
   * 实例级 LRU（二级）包在最外层：key 用不可变文件位点而非 node id，
   * 因为 id 会被 _adopt/压缩复用，位点才是这段文本的唯一身份。
   * @param {number} off
   * @param {number} len
   * @returns {string}
   */
  _readTextAt(off, len) {
    if (!Number.isFinite(off) || !Number.isFinite(len) || off < 0 || len <= 0) return '';
    // —— LRU 命中：返回值并抬到最近使用端 ——
    const key = `${off}:${len}`;
    const lru = this._textLru;
    if (lru && lru.has(key)) {
      const hit = lru.get(key);
      lru.delete(key);
      lru.set(key, hit);
      return hit;
    }
    let buf;
    try {
      const fd = fs.openSync(this.fileNodes, 'r');
      try {
        buf = Buffer.allocUnsafe(len);
        const n = fs.readSync(fd, buf, 0, len, off);
        buf = n === len ? buf : buf.subarray(0, n);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      this._log('warn', `原文读取失败 off=${off} len=${len}: ${err.message}`);
      return '';
    }
    try {
      const rec = JSON.parse(buf.toString('utf8'));
      const text = cleanText(rec && typeof rec.text === 'string' ? rec.text : '').slice(0, MAX_TEXT);
      // —— LRU 回填：按 value 字节累计，超预算淘汰最旧 ——
      if (lru && text) {
        const bytes = Buffer.byteLength(text, 'utf8');
        if (bytes <= TEXT_LRU_BYTES) {
          lru.set(key, text);
          this._textLruBytes += bytes;
          while (this._textLruBytes > TEXT_LRU_BYTES && lru.size) {
            const oldestKey = lru.keys().next().value;
            const oldest = lru.get(oldestKey);
            lru.delete(oldestKey);
            this._textLruBytes -= Buffer.byteLength(oldest, 'utf8');
          }
        }
      }
      return text;
    } catch {
      return '';
    }
  }

  /** 清空原文位点 LRU（压缩/外部重写/全量回填后调用，位点已失效或缓存无意义） */
  _clearTextLru() {
    if (!this._textLru) return;
    this._textLru.clear();
    this._textLruBytes = 0;
  }

  /**
   * 一次性把全部原文读回内存（压缩/导出/需要全量正文时用）。
   * 单次顺序读比逐节点 pread 快一个数量级。
   * @returns {number} 回填的节点数
   */
  _hydrateAll() {
    if (!this._thin) return 0;
    this._clearTextLru(); // 全量回填后 text 已在节点内存里，位点缓存无意义
    // 只处理真正「惰性」的节点：全量加载模式下节点本来就有 text，不该再读一遍盘
    let lazy = 0;
    for (const n of this.nodes.values()) {
      if (n._lazyText && n._textCache == null) lazy++;
    }
    if (!lazy) return 0;
    let buf;
    try {
      buf = fs.readFileSync(this.fileNodes);
    } catch {
      return 0;
    }
    let start = 0;
    let filled = 0;
    for (let i = 0; i <= buf.length; i++) {
      if (i !== buf.length && buf[i] !== 0x0a) continue;
      if (i > start) {
        const s = buf.toString('utf8', start, i).trim();
        if (s) {
          try {
            const o = JSON.parse(s);
            const n = o && this.nodes.get(String(o.id));
            if (n && n._lazyText && n._textCache == null) {
              n.text = cleanText(typeof o.text === 'string' ? o.text : '').slice(0, MAX_TEXT);
              filled++;
            }
          } catch {
            /* 坏行跳过：全量重建路径也会记 badLines */
          }
        }
      }
      start = i + 1;
    }
    return filled;
  }

  /** 墓碑数：_raw 未加载时用薄索引里持久化的值 */
  _countTombstones() {
    if (!this._rawLoaded) return this._tombstones;
    let n = 0;
    for (const raw of this._raw.values()) if (raw && raw.deleted) n++;
    return n;
  }

  /**
   * 按需把 nodes.jsonl 全量读进 _raw（含墓碑）。
   * 只有 exportAll({includeDeleted:true}) 这类"要全部原始记录"的场景才需要。
   */
  _ensureRawLoaded() {
    if (this._rawLoaded) return;
    this._raw.clear();
    readJsonl(this.fileNodes, (obj) => {
      if (obj && typeof obj === 'object' && obj.id != null) this._raw.set(String(obj.id), obj);
    });
    this._rawLoaded = true;
  }

  /**
   * 落薄索引快照。
   * 只写骨架：元数据 + 词频 + 原文偏移 + 边表，绝不写原文。
   */
  /** 构造薄索引 payload（纯主线程，同步/异步落盘共用，避免逻辑漂移）。 */
  _buildThinIndexPayload() {
    const sizeOf = (f) => {
      try {
        return fs.statSync(f).size;
      } catch {
        return 0;
      }
    };
    const nodes = [];
    for (const n of this.nodes.values()) {
      const tfPairs = [];
      if (n._tf) for (const [tok, c] of n._tf) tfPairs.push(tok, c);
      nodes.push([
        n.id,
        n.kind,
        n.tags || [],
        // 薄索引是缓存，必须无损：这里绝不做 round()。
        // 曾经把 importance/stability/act/w 四舍五入到 4 位，导致召回分数在
        // 第 4~5 位小数上与全量路径不一致（graphFactor 用了被截断的边权重）。
        n.importance,
        n.ts,
        n.source || 'unknown',
        n.meta || {},
        n.access || 0,
        n.lastAccessAt || n.ts,
        n.dormant ? 1 : 0,
        n.createdAt || n.ts,
        n.layer || dynamics.layerOf(n.kind),
        num(n.stability, 1),
        n.archived ? 1 : 0,
        n.archivedAt || 0,
        num(n.act, 0),
        n.actAt || 0,
        Number.isFinite(n._off) ? n._off : -1,
        Number.isFinite(n._len) ? n._len : -1,
        tfPairs,
        n.vec && n.vec.length ? n.vec : 0,
        n.scope === 'private' ? 1 : 0, // 21: scope（1=private，缺省/0=shared）
        n.agentId || '', // 22: agentId（老索引无此位，读侧缺省 shared/undefined）
      ]);
    }
    const edges = [];
    for (const e of this.edgeMap.values()) {
      // 同样无损：边权重直接影响 graphFactor
      edges.push([e.a, e.b, e.w, e.kind, e.lastFired, e.fireCount]);
    }
    const payload = {
      app: APP,
      indexVersion: INDEX_VERSION,
      thinVersion: THIN_VERSION,
      pinyin: this.opts.pinyinIndex !== false,
      builtAt: new Date().toISOString(),
      dir: this.dir,
      // 用本实例已知边界，而不是 fs.statSync：文件可能被别的进程追加过，
      // 现取大小会让薄索引「内容旧、大小新」，校验永远通过、数据永远丢（2026-11-30）。
      nodeBytes: this._nodeBytes || sizeOf(this.fileNodes),
      edgeBytes: this._edgeBytes || sizeOf(this.fileEdges),
      nodeLines: this._nodeLines,
      edgeLines: this._edgeLines,
      tombstones: this._countTombstones(),
      trace: this._traceLines,
      traceSeq: this._traceSeq,
      recallTotal: this._recallTotal,
      lastConsolidateAt: this._lastConsolidateAt,
      lastTickAt: this._lastTickAt,
      lastSleepAt: this._lastSleepAt,
      nodes,
      edges,
    };
    return payload;
  }

  _writeThinIndex() {
    if (this._backend === 'sqlite') return; // sqlite 无字节位点，薄索引无意义；数据已在 KV
    if (this._sawExternalAppend) {
      // 本实例的 nodes 视图缺了别人写的行，写出去就是「大小对、行数少」的假索引。
      // 放弃写：让磁盘上那份旧索引继续失效，下一个进程会全量重建（慢一次，但数据不丢）。
      this._log('info', 'skip thin index: external appends were observed (view is incomplete)');
      return;
    }
    atomicWrite(this.fileThin, JSON.stringify(this._buildThinIndexPayload()));
    this._thinDirty = false;
    this._thin = true;
  }

  // -------------------------------------------------------------------------
  // 内部：索引
  // -------------------------------------------------------------------------

  /** 节点 token 频次：正文 + 标签 + 拼音窗口（py:/pyi:） */
  _tfFor(node) {
    const freq = tx.termFreq(node.text);
    for (const tag of node.tags || []) {
      for (const t of tx.tokenize(tag)) freq.set(t, (freq.get(t) || 0) + 1);
    }
    if (this.opts.pinyinIndex !== false) {
      for (const [t, c] of pinyin.indexTokens(node.text, {
        maxWindow: num(this.opts.pinyinMaxWindow, 4),
        maxTokens: num(this.opts.pinyinMaxTokens, 96),
      })) {
        freq.set(t, (freq.get(t) || 0) + c);
      }
    }
    return freq;
  }

  _indexNode(node) {
    for (const token of node._tf.keys()) {
      let set = this.postings.get(token);
      if (!set) {
        set = new Set();
        this.postings.set(token, set);
      }
      if (set.has(node.id)) continue;
      set.add(node.id);
      this.df.set(token, (this.df.get(token) || 0) + 1);
    }
  }

  _unindexNode(node) {
    if (!node._tf) return;
    for (const token of node._tf.keys()) {
      const set = this.postings.get(token);
      if (!set) continue;
      if (!set.delete(node.id)) continue;
      const n = (this.df.get(token) || 0) - 1;
      if (n > 0) this.df.set(token, n);
      else {
        this.df.delete(token);
        this.postings.delete(token);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 内部：写盘
  // -------------------------------------------------------------------------

  _publicNode(n) {
    /** @type {any} */
    const rec = {
      id: n.id,
      kind: n.kind,
      text: n.text,
      tags: n.tags.slice(),
      importance: round(n.importance, 4),
      ts: n.ts,
      source: n.source,
      meta: n.meta || {},
      access: n.access || 0,
      lastAccessAt: n.lastAccessAt || n.ts,
      dormant: !!n.dormant,
      layer: n.layer || dynamics.layerOf(n.kind),
    };
    // v2 动力学状态：只落非默认值，保持 jsonl 紧凑（缺省即 1.0 / false / 0）
    if (n.stability != null && n.stability !== 1) rec.stability = round(n.stability, 4);
    if (n.archived) {
      rec.archived = true;
      if (n.archivedAt) rec.archivedAt = n.archivedAt;
    }
    if (n.act) {
      rec.act = round(n.act, 4);
      if (n.actAt) rec.actAt = n.actAt;
    }
    if (n.vec) rec.vec = n.vec;
    if (n.createdAt) rec.createdAt = n.createdAt;
    // scope 隔离：只落非默认值，老库/老工具读起来无感
    if (n.scope === 'private') rec.scope = 'private';
    if (n.agentId) rec.agentId = n.agentId;
    if (n.deleted) {
      rec.deleted = true;
      rec.deletedAt = n.deletedAt || Date.now();
    }
    return rec;
  }

  _appendNode(n) {
    const rec = this._publicNode(n);
    if (this._backend === 'sqlite') {
      this._storage.appendNode(rec);
      this._raw.set(n.id, rec);
      this._nodeLines++;
      this._writesSinceIndex++;
      return;
    }
    // 写之前先看：文件比我以为的长 → 别的进程追加过且尚未吸收。
    // 必须先吸收再追加：否则本行落盘后 pos.end 越过未吸收的外部行，
    // _nodeBytes 直接跳到文件尾，外部行被「标记为已消费」却从未进索引，
    // 本进程永远召回不到（直到重启/重载），后续 compact 还会把它们物理删除。
    if (this._nodeBytes > 0 && fileBytes(this.fileNodes) !== this._nodeBytes) {
      this._sawExternalAppend = true;
      this._syncExternalAppends();
    }
    const pos = appendLine(this.fileNodes, rec);
    if (pos) this._nodeBytes = pos.end;
    // 记下这一行的位置：薄索引写盘时要用它做原文懒加载
    if (pos) {
      Object.defineProperty(n, '_off', { value: pos.off, writable: true, enumerable: false, configurable: true });
      Object.defineProperty(n, '_len', { value: pos.len, writable: true, enumerable: false, configurable: true });
    }
    this._raw.set(n.id, rec);
    this._nodeLines++;
    this._writesSinceIndex++;
    this._thinDirty = true;
    this._scheduleAutoCompact();
  }

  _addEdge(a, b, weight, meta = {}) {
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const w = clamp(num(weight, 1), 0.01, 10);
    const now = Date.now();
    const kind = dynamics.isValidEdgeKind(meta.kind) ? meta.kind : EDGE_KIND.SEMANTIC;
    const edge = {
      a: lo,
      b: hi,
      w,
      kind,
      lastFired: Number.isFinite(meta.lastFired) ? Number(meta.lastFired) : now,
      fireCount: Number.isFinite(meta.fireCount) ? Number(meta.fireCount) : 1,
    };
    // 溯源标记（chunk = 同一文档切块间的关联；缺省不写入，保持旧数据形状）
    if (meta.source) edge.source = String(meta.source).slice(0, 32);
    this.edgeMap.set(edgeKey(lo, hi), edge);
    this._saveEdge(edge);
    this._applyEdgeToAdj(edge);
    return edge;
  }

  /** 追加一行边记录（同一对端点后写覆盖先写） */
  _saveEdge(edge) {
    if (this._backend === 'sqlite') {
      this._storage.appendEdge({ ...edge, ts: Date.now() });
      this._edgeLines++;
      this._writesSinceIndex++;
      return;
    }
    // 同 _appendNode：外部追加未吸收时先吸收，防止 _edgeBytes 越过外部边行
    if (this._edgeBytes > 0 && fileBytes(this.fileEdges) !== this._edgeBytes) {
      this._sawExternalAppend = true;
      this._syncExternalAppends();
    }
    const pos = appendLine(this.fileEdges, { ...edge, ts: Date.now() });
    if (pos) this._edgeBytes = pos.end;
    this._edgeLines++;
    this._writesSinceIndex++;
  }

  /** 更新边权重 / 动力学字段（追加写 + 内存 & 邻接表同步） */
  _updateEdge(edge, patch = {}) {
    Object.assign(edge, patch);
    edge.w = clamp(num(edge.w, 0), 0.001, 10);
    this._saveEdge(edge);
    this._applyEdgeToAdj(edge);
    return edge;
  }

  /** 删除边：内存摘除 + 写 tombstone（{a,b,deleted:true}） */
  _removeEdge(edge) {
    this.edgeMap.delete(edgeKey(edge.a, edge.b));
    const ma = this.adj.get(edge.a);
    if (ma) ma.delete(edge.b);
    const mb = this.adj.get(edge.b);
    if (mb) mb.delete(edge.a);
    if (this._backend === 'sqlite') {
      this._storage.appendEdge({ a: edge.a, b: edge.b, deleted: true, ts: Date.now() });
      this._edgeLines++;
      this._writesSinceIndex++;
      return;
    }
    const pos = appendLine(this.fileEdges, { a: edge.a, b: edge.b, deleted: true, ts: Date.now() });
    if (pos) this._edgeBytes = pos.end;
    this._edgeLines++;
    this._writesSinceIndex++;
  }

  /** 插入一条已构造好的节点（L3 摘要用；不走去重） */
  _insertNode(node) {
    this.nodes.set(node.id, node);
    this._indexNode(node);
    this._appendNode(node);
    this.version++;
    this._dfVersion++;
    this._indexDirty = true;
    this._maybeFlushIndex();
    return node;
  }

  /** 原地重写节点（文本会重算倒排；摘要刷新用） */
  _rewriteNode(node, patch = {}) {
    this._unindexNode(node);
    Object.assign(node, patch);
    node._tf = this._tfFor(node);
    this._indexNode(node);
    this._appendNode(node);
    this.version++;
    this._dfVersion++;
    this._indexDirty = true;
    this._maybeFlushIndex();
    return node;
  }

  /** 访问状态批量落盘（攒够 pendingFlushAt 条再写，减少写放大） */
  _queuePersist(node) {
    this._pending.add(node.id);
    this.version++;
    if (this._pending.size >= this.opts.pendingFlushAt) this._flushPending();
  }

  _applyEdgeToAdj(edge) {
    let ma = this.adj.get(edge.a);
    if (!ma) {
      ma = new Map();
      this.adj.set(edge.a, ma);
    }
    ma.set(edge.b, edge.w);
    let mb = this.adj.get(edge.b);
    if (!mb) {
      mb = new Map();
      this.adj.set(edge.b, mb);
    }
    mb.set(edge.a, edge.w);
  }

  _removeEdgesOf(id) {
    const adj = this.adj.get(id);
    if (adj) {
      for (const other of adj.keys()) {
        const back = this.adj.get(other);
        if (back) back.delete(id);
      }
      this.adj.delete(id);
    }
    for (const [key, e] of this.edgeMap) {
      if (e.a === id || e.b === id) this.edgeMap.delete(key);
    }
  }

  // -------------------------------------------------------------------------
  // 内部：trace 日志（每次召回一行，保留最近 traceMax 条）
  // -------------------------------------------------------------------------

  _writeTrace(trace) {
    this._recallTotal++;
    const rec = { ...trace, seq: ++this._traceSeq };
    appendLine(this.fileTrace, rec);
    this._traceLines++;
    if (this._traceLines > num(this.opts.traceMax, 200)) this._compactTrace();
    return rec;
  }

  _compactTrace() {
    /** @type {any[]} */
    const rows = [];
    readJsonl(this.fileTrace, (obj) => {
      if (obj && typeof obj === 'object') rows.push(obj);
    });
    const keep = rows.slice(-Math.max(1, Math.floor(num(this.opts.traceMax, 200))));
    const text = keep.length ? keep.map((r) => JSON.stringify(r)).join('\n') + '\n' : '';
    atomicWrite(this.fileTrace, text);
    this._traceLines = keep.length;
    if (keep.length) this._traceSeq = Math.max(num(keep[keep.length - 1].seq, 0), this._traceSeq);
    this._log('debug', `compacted trace.jsonl -> ${keep.length} lines`);
  }

  _maybeFlushIndex(force = false) {
    if (!this._indexDirty) return;
    if (!force && this._writesSinceIndex < this.opts.indexFlushEvery) return;
    // 热路径：index.json 快照的 fsync/rename 派发到 worker，主线程不再阻塞。
    // 状态在 dispatch 时立即更新，失败由 _dispatchIndexSnapshot 内部恢复脏标记；
    // 绝不把异常抛给 remember（index.json 是快照缓存，不是真相源）。
    this._dispatchIndexSnapshot();
  }

  /**
   * 把 index.json 快照写入派发到 worker（remember/observe/tick 自动 flush 的热路径）。
   *
   * - payload 在主线程构造（遍历 this.nodes / this.postings，状态只主线程改）
   * - 状态（_indexDirty / _writesSinceIndex / _indexMeta）在 dispatch 时立即更新，
   *   不等 ack
   * - worker 只收到纯字符串，不传 mem 实例
   * - 写失败恢复 _indexDirty 让下次触发重试，异常绝不抛给 remember
   */
  _dispatchIndexSnapshot() {
    if (this._backend === 'sqlite') {
      try {
        this._writeIndexSnapshot(); // sqlite: storage.writeSnapshot 同步，无 worker
      } catch (e) {
        this._log('warn', `index.json 快照写入失败（保留脏标记，稍后重试）: ${e.message}`);
        this._writesSinceIndex = 0;
      }
      return Promise.resolve();
    }
    let payload;
    let json;
    try {
      payload = this._buildIndexSnapshotPayload();
      json = JSON.stringify(payload);
    } catch (e) {
      this._log('warn', `index.json 快照构造失败（保留脏标记）: ${e.message}`);
      this._writesSinceIndex = 0;
      return Promise.resolve();
    }
    // dispatch 时立即更新状态（不等 ack）
    this._indexDirty = false;
    this._writesSinceIndex = 0;
    this._indexMeta = {
      app: APP,
      indexVersion: INDEX_VERSION,
      builtAt: payload.builtAt,
      nodes: payload.nodes,
      edges: payload.edges,
      tokens: payload.tokens,
      trace: payload.trace,
      traceSeq: payload.traceSeq,
      recallTotal: payload.recallTotal,
      lastConsolidateAt: payload.lastConsolidateAt,
      lastTickAt: payload.lastTickAt,
      lastSleepAt: payload.lastSleepAt,
    };
    let p;
    try {
      p = this._getAsyncWriter().write(this.fileIndex, json).catch((e) => {
        this._indexDirty = true;
        this._log('warn', `index.json 快照写入失败（保留脏标记，稍后重试）: ${e.message}`);
      });
    } catch (e) {
      this._indexDirty = true;
      this._log('warn', `index.json 快照写入失败（保留脏标记，稍后重试）: ${e.message}`);
      return Promise.resolve();
    }
    this._pendingSnapshot = p;
    return p;
  }

  /** 等待在途的 index.json 快照写盘（同步写快照前调用，避免旧 worker 写入覆盖新快照）。 */
  async _awaitPendingSnapshot() {
    // 循环到清空：await 期间可能又有新的快照派发（并发写），要一并等到落完。
    while (this._pendingSnapshot) {
      const p = this._pendingSnapshot;
      try { await p } catch { /* 已内部记录 */ }
      if (this._pendingSnapshot === p) this._pendingSnapshot = null;
    }
  }

  /**
   * 把「扁平旧库」一次性落成完整快照（全部节点重写回文件）。
   *
   * 为什么要它：记忆库改成「每个形象一个目录」后，启动时第一个实例仍然打开旧的扁平目录。
   * 如果那个目录里是全量节点、但文件只有部分内容（或索引里 node 数对不上文件），
   * 随后任何一次写入都会触发压缩，把文件重写成「只有内存里那些节点」——
   * 别的形象库在升级后第一次被打开时就会这样把旧记忆吃掉。
   * 这里在启动阶段先把扁平库写成自洽的完整快照，之后再打开就不会误判、不会压缩丢数据。
   * @returns {{ok:boolean, nodes:number, compacted:boolean}}
   */
  async snapshotFlat() {
    if (!this._ready) return { ok: false, nodes: 0, compacted: false };
    await this._awaitPendingSnapshot();
    const onDisk = this._nodeLines + this._pending.size;
    const complete = onDisk === this.nodes.size;
    // 节点全在、索引也是这次启动刚写下的 → 已经自洽，什么都不用做
    if (complete && !this._indexDirty) {
      this._log('info', `snapshot dir=${this.dir} nodes=${this.nodes.size} onDiskBefore=${onDisk} compacted=false skipped=true`);
      return { ok: true, nodes: this.nodes.size, compacted: false };
    }
    // 文件里的行数对不上内存里的节点数 → 强制整库重写，让文件重新变得「完整」
    const needCompact = !complete;
    if (needCompact) {
      this._compactNodesNow = true;
      this._maybeCompact();
      this._compactNodesNow = false;
    }
    this._flushPending();
    await this._awaitPendingSnapshot();
    try {
      this._writeIndexSnapshot();
    } catch (e) {
      this._log('warn', `snapshot: index.json 写入失败（下次启动会重建）: ${e.message}`);
    }
    try {
      this._writeThinIndex();
    } catch (e) {
      this._log('warn', `snapshot: index.thin.json 写入失败（下次启动会重建）: ${e.message}`);
    }
    this._log('info', `snapshot dir=${this.dir} nodes=${this.nodes.size} onDiskBefore=${onDisk} compacted=${needCompact}`);
    return { ok: true, nodes: this.nodes.size, compacted: needCompact };
  }
  /** 构造 index.json 快照 payload（纯主线程，同步/异步落盘共用）。 */
  _buildIndexSnapshotPayload() {
    /** 注意：用 null 原型，避免 token 恰好叫 "__proto__" 时改坏对象 */
    const postings = Object.create(null);
    for (const [token, ids] of this.postings) {
      // py:/pyi: 只服务本机召回，权威索引是 index.thin.json；
      // 历史格式 index.json 不写它们，避免把 2.4 万节点的快照从 19MB 撑到 54MB。
      if (token.startsWith('py:') || token.startsWith('pyi:')) continue;
      if (ids.size) postings[token] = Array.from(ids);
    }
    return {
      app: APP,
      indexVersion: INDEX_VERSION,
      builtAt: new Date().toISOString(),
      dir: this.dir,
      nodes: this.nodes.size,
      edges: this.edgeMap.size,
      tokens: this.postings.size,
      trace: this._traceLines,
      traceSeq: this._traceSeq,
      recallTotal: this._recallTotal,
      lastConsolidateAt: this._lastConsolidateAt,
      lastTickAt: this._lastTickAt,
      lastSleepAt: this._lastSleepAt,
      postings,
    };
  }

  _writeIndexSnapshot() {
    const payload = this._buildIndexSnapshotPayload();
    if (this._backend === 'sqlite') {
      this._storage.writeSnapshot(payload);
      this._indexDirty = false;
      this._writesSinceIndex = 0;
      return;
    }
    atomicWrite(this.fileIndex, JSON.stringify(payload));
    this._indexDirty = false;
    this._writesSinceIndex = 0;
    this._indexMeta = {
      app: APP,
      indexVersion: INDEX_VERSION,
      builtAt: payload.builtAt,
      nodes: payload.nodes,
      edges: payload.edges,
      tokens: payload.tokens,
      trace: payload.trace,
      traceSeq: payload.traceSeq,
      recallTotal: payload.recallTotal,
      lastConsolidateAt: payload.lastConsolidateAt,
      lastTickAt: payload.lastTickAt,
      lastSleepAt: payload.lastSleepAt,
    };
  }

  _flushPending() {
    if (!this._pending.size) return 0;
    let written = 0;
    for (const id of this._pending) {
      const node = this.nodes.get(id);
      if (!node) continue;
      this._appendNode(node);
      written++;
    }
    this._pending.clear();
    return written;
  }

  _maybeCompact() {
    if (this._backend === 'sqlite') return; // sqlite 覆盖写天然无追加历史，无需压缩
    const nodeLimit = Math.max(200, Math.floor(this.nodes.size * this.opts.compactionRatio));
    if (this._compactNodesNow || this._nodeLines > nodeLimit) {
      this._clearTextLru(); // 即将重写 nodes.jsonl，所有位点失效
      // 压缩要写完整正文：薄索引模式下先把原文一次性读回（单次顺序读），
      // 否则 _publicNode 会逐条触发 pread，几千个节点就是几千次磁盘寻道。
      if (this._thin) this._hydrateAll();
      const lines = [];
      // 重写后所有偏移失效，顺手按新布局重算，薄索引就不用再等下次重建
      let off = 0;
      for (const n of this.nodes.values()) {
        const line = JSON.stringify(this._publicNode(n));
        const len = Buffer.byteLength(line, 'utf8');
        Object.defineProperty(n, '_off', { value: off, writable: true, enumerable: false, configurable: true });
        Object.defineProperty(n, '_len', { value: len, writable: true, enumerable: false, configurable: true });
        off += len + 1; // +1：行尾换行
        lines.push(line);
      }
      atomicWrite(this.fileNodes, lines.length ? lines.join('\n') + '\n' : '');
      this._nodeLines = lines.length;
      this._nodeBytes = off;   // off 已经累加到「全部重写后的总字节数」
      this._thinDirty = true;
      this._log('info', `compacted nodes.jsonl -> ${lines.length} lines`);
    }
    const edgeLimit = Math.max(200, Math.floor(this.edgeMap.size * this.opts.compactionRatio));
    if (this._compactNodesNow || this._edgeLines > edgeLimit) {
      const lines = [];
      for (const e of this.edgeMap.values()) lines.push(JSON.stringify(e));
      atomicWrite(this.fileEdges, lines.length ? lines.join('\n') + '\n' : '');
      this._edgeLines = lines.length;
      this._edgeBytes = fileBytes(this.fileEdges);
      this._log('info', `compacted edges.jsonl -> ${lines.length} lines`);
    }
  }

  // -------------------------------------------------------------------------
  // 内部：打分
  // -------------------------------------------------------------------------

  _idf(token) {
    if (this._idfVersion !== this._dfVersion) {
      this._idfCache.clear();
      this._idfVersion = this._dfVersion;
    }
    let v = this._idfCache.get(token);
    if (v !== undefined) return v;
    const n = Math.max(1, this.nodes.size);
    const df = this.df.get(token) || 0;
    // BM25 式平滑，恒 > 0
    v = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    if (!(v > 0)) v = 1e-4;
    this._idfCache.set(token, v);
    return v;
  }

  /** @param {string} query */
  _queryVector(query) {
    const freq = tx.termFreq(query);
    const w = new Map();
    for (const [token, tf] of freq) {
      const weight = (1 + Math.log(tf)) * this._idf(token);
      if (!(weight > 0)) continue;
      w.set(token, weight);
    }
    // 纯拼音查询扩展：py: 全拼窗口 / pyi: 声母窗口，再加模糊音变体。
    // 只在 latin token 上触发，中文查询完全不受影响；变体只加索引里真实存在的 token。
    if (this.opts.fuzzyPinyin !== false) {
      const add = (tok, factor) => {
        if (!this.postings.has(tok)) return;
        const weight = this._idf(tok) * factor;
        if (!(weight > 0)) return;
        if (weight > (w.get(tok) || 0)) w.set(tok, weight);
      };
      for (const token of freq.keys()) {
        if (!pinyin.isLatinWord(token)) continue;
        const base = token.toLowerCase();
        add(`py:${base}`, 1);
        if (base.length <= 10) add(`pyi:${base}`, 0.9);
        for (const variant of pinyin.fuzzyVariants(base)) {
          if (variant === base) continue;
          add(`py:${variant}`, 0.7);
          if (variant.length <= 10) add(`pyi:${variant}`, 0.55);
        }
      }
    }
    let sum = 0;
    for (const weight of w.values()) sum += weight * weight;
    return { w, norm: Math.sqrt(sum), tokens: Array.from(freq.keys()) };
  }

  /**
   * 文档向量（tf-idf）与查询向量的余弦。
   * @param {Map<string, number>} tf
   * @param {{w: Map<string, number>, norm: number}} qv
   */
  _tfidfCosine(tf, qv) {
    if (!tf || !tf.size || !qv.norm) return 0;
    let dot = 0;
    let docSum = 0;
    for (const [token, f] of tf) {
      const idf = this._idf(token);
      const weight = (1 + Math.log(f)) * idf;
      docSum += weight * weight;
      const q = qv.w.get(token);
      if (q) dot += weight * q;
    }
    if (!dot || !docSum) return 0;
    return dot / (qv.norm * Math.sqrt(docSum) + 1e-12);
  }

  /**
   * 两个节点 tf 向量的 tf-idf 余弦（去重 / 巩固用）。
   * @param {Map<string, number>} tfA
   * @param {Map<string, number>} tfB
   */
  _tfidfCosinePair(tfA, tfB) {
    if (!tfA || !tfB || !tfA.size || !tfB.size) return 0;
    let dot = 0;
    let sumA = 0;
    let sumB = 0;
    for (const [token, f] of tfA) {
      const idf = this._idf(token);
      const wa = (1 + Math.log(f)) * idf;
      sumA += wa * wa;
      const fb = tfB.get(token);
      if (fb) dot += wa * ((1 + Math.log(fb)) * idf);
    }
    for (const [token, f] of tfB) {
      const wb = (1 + Math.log(f)) * this._idf(token);
      sumB += wb * wb;
    }
    if (!dot) return 0;
    return dot / (Math.sqrt(sumA) * Math.sqrt(sumB) + 1e-12);
  }

  /** 邻居加成：候选集内相连边的权重和 */
  _neighborWeight(id, candSet) {
    const adj = this.adj.get(id);
    if (!adj) return 0;
    let sum = 0;
    for (const [other, w] of adj) {
      if (candSet.has(other) && this.nodes.has(other)) sum += w;
    }
    return sum;
  }

  /**
   * 同 kind 去重查找。
   *
   * 2026-12-01 蒸馏压测修复：原先按「所有 token 的倒排并集」建候选集，
   * 只要文本里有一个高频词（“API/系统/代码”），候选集就是全库 →
   * 每次 remember 都要和全部节点算一遍余弦，写入退化成 O(N²)
   * （实测 2000 条共享“API 密钥”的记忆要 6 秒，1 万条约 2 分钟）。
   *
   * 现在两刀：
   *   1) 按 token 的 df 升序（稀有词优先）收窄候选集，超过 dedupeMaxCandidates
   *      （默认 2000）就截断——真正的近重复文本必然共享稀有 token，不会漏；
   *   2) 长度粗筛：长度差超过 50% 的候选不可能达到 0.92 余弦，直接跳过。
   *
   * @param {any} rec 带 _tf 的新记录
   */
  _findDuplicate(rec) {
    const threshold = num(this.opts.dedupeThreshold, 0.92);
    const cap = Math.max(50, num(this.opts.dedupeMaxCandidates, 2000));
    // 用倒排表大小当 df：this.df 可能是惰性构建的（未算过时全 0，
    // 会让“稀有词优先”退化成按 token 出现顺序，候选集照样被打满）。
    const dfOf = (tok) => {
      const ids = this.postings.get(tok);
      return ids ? ids.size : 0;
    };
    // 出现库里从未有过的新 token ⇒ 这是一条新信息，不可能与旧记忆达到 0.92 相似。
    // 直接跳过候选扫描：蒸馏场景下「每条都带唯一编号/名字」是常态，否则候选集
    // 永远被高频词撑满，写入退化成 O(N²)（2026-12-01 蒸馏压测发现）。
    for (const token of rec._tf.keys()) {
      if (!this.postings.has(token)) return null;
    }
    const tokens = [...rec._tf.keys()].sort((a, b) => dfOf(a) - dfOf(b));
    const cand = new Set();
    for (const token of tokens) {
      const ids = this.postings.get(token);
      if (!ids) continue;
      for (const id of ids) {
        if (id === rec.id) continue;
        cand.add(id);
        if (cand.size >= cap) break;
      }
      if (cand.size >= cap) break;
    }
    let best = null;
    let bestSim = 0;
    const lenNew = rec.text ? rec.text.length : 0;
    for (const id of cand) {
      const n = this.nodes.get(id);
      if (!n || n.kind !== rec.kind) continue;
      // scope 隔离：private 记忆不与其它 agent 的 private/shared 记忆合并；
      // 新写入为 shared 时也不吸收 private 节点（否则等于跨 agent 泄露）。
      if (n.scope === 'private' || rec.scope === 'private') {
        if (n.scope !== rec.scope || n.agentId !== rec.agentId) continue;
      }
      const lenOld = n.text ? n.text.length : 0;
      if (Math.max(lenOld, lenNew) > 60 && Math.abs(lenOld - lenNew) > Math.max(30, 0.5 * Math.max(lenOld, lenNew))) continue;
      const sim = this._tfidfCosinePair(rec._tf, n._tf);
      if (sim > bestSim) {
        bestSim = sim;
        best = n;
      }
    }
    if (cand.size >= cap) this._log('debug', `dedupe: 候选集达上限 ${cap}，已截断（写入 ${rec.id}）`);
    return bestSim > threshold ? best : null;
  }

  /** 兼容旧接口：访问记账现在统一走 FSRS（dynamics.touchNode）。 */
  _touch(node) {
    dynamics.touchNode(this, node, { act: 0 });
  }

  // -------------------------------------------------------------------------
  // 内部：构造 / 巩固 / 统计
  // -------------------------------------------------------------------------

  /**
   * 写入前脱敏。opts.redact 三态：
   *   'on'（默认）替换为占位符；'report' 只记日志不改；'off' 完全跳过。
   * @param {string} text
   * @returns {{text:string, types:string[]}}
   */
  _redactForWrite(text) {
    const mode = this.opts.redact === 'off' ? 'off' : this.opts.redact === 'report' ? 'report' : 'on';
    if (mode === 'off') return { text, types: [] };
    const r = pii.redact(text, { mode });
    if (r.hits > 0) {
      this._log(
        'info',
        `redact: 命中 ${r.types.join(',')}（${mode === 'report' ? '仅报告未修改' : '已替换为占位符'}）`
      );
    }
    return { text: r.text, types: r.types };
  }

  _buildRecord(input) {
    // cleanText 处理空白/不可见字符（始终执行）。
    // 清洗思考标签/工具原始输出是可选的：由 opts.sanitizeContent 控制，
    // 关掉后正文原样存储，只保留 cleanText 的基础处理。
    const base = cleanText(input.text);
    const sanitized = this.opts.sanitizeContent
      ? sanitizeMemoryText(base, { role: input.role })
      : base;
    if (!sanitized) {
      throw new TypeError('memory: remember({ text }) 需要非空文本');
    }
    const text = sanitized.slice(0, MAX_TEXT);
    if (!text) throw new TypeError('memory: remember({ text }) 需要非空文本');
    let kind = MEM_KIND.EPISODE;
    if (input.kind != null) {
      if (KIND_SET.has(input.kind)) kind = input.kind;
      else this._log('warn', `remember: 未知 kind "${input.kind}"，按 episode 处理`);
    }
    const now = Date.now();
    const ts = Number.isFinite(input.ts) && input.ts > 0 ? Number(input.ts) : now;
    /** @type {any} */
    const node = {
      id: makeId(),
      kind,
      text,
      tags: normalizeTags(input.tags),
      importance: clamp01(input.importance == null ? 0.5 : input.importance),
      ts,
      source: typeof input.source === 'string' && input.source ? input.source.slice(0, 120) : 'unknown',
      meta: sanitizeMeta(input.meta),
      vec: Array.isArray(input.vec) ? input.vec.slice(0, 512).map(Number).filter(Number.isFinite) : undefined,
      access: 0,
      lastAccessAt: ts,
      dormant: false,
      // v2：分层 + 动力学初始状态
      layer: dynamics.layerOf(kind, input.layer),
      stability: clamp(num(input.stability, 1), 0.05, 3650),
      archived: false,
      archivedAt: 0,
      act: clamp01(num(input.act, 0)),
      actAt: 0,
      createdAt: now,
      deleted: false,
      // scope 隔离：默认 shared；private 记忆只对同 agentId 可见
      scope: input.scope === 'private' ? 'private' : 'shared',
      agentId: typeof input.agentId === 'string' && input.agentId ? input.agentId : undefined,
      _tf: null,
    };
    // 脱敏审计痕迹：只记录类型，不记录原值（便于「这条被改过什么」可追溯）
    if (Array.isArray(input._redactTypes) && input._redactTypes.length) {
      node.meta = { ...(node.meta || {}), redacted: input._redactTypes.slice() };
    }
    return node;
  }

  /**
   * 由一簇相似 episode 生成 fact 草稿：代表句 + 共性片段（最长公共子串），不用 LLM。
   * @param {any[]} members
   * @param {number} now
   */
  _buildFactDraft(members, now) {
    const rep = members
      .slice()
      .sort((a, b) => b.importance - a.importance || b.text.length - a.text.length)[0];
    let lcs = '';
    for (const m of members) {
      if (m.id === rep.id) continue;
      const c = tx.longestCommonSubstring(rep.text, m.text);
      if (c.length > lcs.length) lcs = c;
    }
    const cleaned = (lcs || '').replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
    let text = rep.text;
    if (cleaned.length >= 4 && !rep.text.includes(cleaned)) text = `${rep.text}（共性：${cleaned}）`;

    const tagCount = new Map();
    let maxImp = 0;
    for (const m of members) {
      maxImp = Math.max(maxImp, m.importance);
      for (const t of m.tags) tagCount.set(t, (tagCount.get(t) || 0) + 1);
    }
    const tags = Array.from(tagCount.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([t]) => t);
    tags.push('汇总');

    /** @type {any} */
    const draft = {
      id: makeId(),
      kind: MEM_KIND.FACT,
      text: text.slice(0, 200),
      tags: normalizeTags(tags),
      importance: clamp01(0.35 + 0.08 * Math.min(members.length, 6) + 0.25 * maxImp),
      ts: now,
      source: 'consolidate',
      meta: { from: members.map((m) => m.id), clusterSize: members.length, consolidatedAt: now },
      access: 0,
      lastAccessAt: now,
      dormant: false,
      layer: LAYER.FRAGMENT,
      stability: 1,
      archived: false,
      archivedAt: 0,
      act: 0,
      actAt: 0,
      createdAt: now,
      deleted: false,
      // scope 隔离：提炼出的 fact 继承代表节点（同组成员）的可见性
      scope: rep.scope === 'private' ? 'private' : 'shared',
      agentId: rep.agentId,
    };
    draft._tf = this._tfFor(draft);
    return draft;
  }

  _labelFor(h) {
    if (h && h.meta && typeof h.meta === 'object' && typeof h.meta.label === 'string' && h.meta.label) {
      return h.meta.label;
    }
    const tags = Array.isArray(h && h.tags) ? h.tags : [];
    for (const p of LABEL_PRIORITY) {
      if (tags.includes(p)) return LABEL_ALIAS[p] || p;
    }
    return KIND_LABEL[(h && h.kind) || ''] || '记忆';
  }

  _statsSync() {
    const files = {};
    let bytes = 0;
    for (const [key, file] of [
      ['nodes', this.fileNodes],
      ['edges', this.fileEdges],
      ['index', this.fileIndex],
      ['trace', this.fileTrace],
    ]) {
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        size = 0;
      }
      files[key] = size;
      bytes += size;
    }
    const kinds = {};
    const layers = { event: 0, fragment: 0, summary: 0 };
    let dormant = 0;
    let archived = 0;
    let stabilitySum = 0;
    for (const n of this.nodes.values()) {
      kinds[n.kind] = (kinds[n.kind] || 0) + 1;
      if (n.dormant) dormant++;
      if (n.archived) archived++;
      const layer = n.layer || dynamics.layerOf(n.kind);
      layers[layer] = (layers[layer] || 0) + 1;
      stabilitySum += num(n.stability, 1);
    }
    const tombstones = this._countTombstones();
    return {
      nodes: this.nodes.size,
      edges: this.edgeMap.size,
      bytes,
      tombstones,
      dormant,
      archived,
      layers,
      avgStability: this.nodes.size ? round(stabilitySum / this.nodes.size, 3) : 0,
      kinds,
      files,
      lines: { nodes: this._nodeLines, edges: this._edgeLines, trace: this._traceLines },
      tokens: this.postings.size,
      version: this.version,
      dir: this.dir,
    };
  }
}

module.exports = {
  NebulaMemory,
  assertSafeDir,
  DEFAULTS,
  DEFAULT_WEIGHTS,
  LAYER: dynamics.LAYER,
  EDGE_KIND: dynamics.EDGE_KIND,
  RECALL_WEIGHTS: recallArms.RECALL_WEIGHTS,
  // 供工具/调试复用
  formatAge,
  cleanText,
  atomicWrite,
  readJsonl,
  AsyncAtomicWriter,
};
