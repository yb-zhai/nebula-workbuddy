'use strict';

/**
 * pii.cjs — 敏感信息脱敏（零依赖，纯正则）
 *
 * 为什么需要：用户很容易把 API Key、Token、手机号、身份证贴进对话，本地引擎会原样落盘。
 * 本地存储 ≠ 安全存储（共享电脑、备份、以后接 Hindsight 上云都会成为泄漏面）。
 *
 * 设计原则（2026-11-29）：
 *   1. **只做高置信模式** —— 宁可漏判，不可误改。误改会让记忆失真，比漏判更糟。
 *      （所以不做「password=xxx」这类宽泛匹配，那会把正常文本改坏）
 *   2. **替换而非删除** —— 换成长度无关的占位符 `[REDACTED:type]`，
 *      保留句子结构，周边语义仍能被检索到。
 *   3. **类型可审计** —— 返回命中的类型列表，调用方写进 meta.redacted（只存类型不存原值）。
 *   4. **幂等** —— 占位符本身不会匹配任何规则，重复调用安全。
 *
 * 调用时机（重要）：必须在**算词频之前**、且在**长文分块之前**。
 *   - 之前算词频 → 否则原文 token 进倒排索引，index.thin.json 就成了泄漏面
 *   - 分块之前 → 私钥块这类跨行结构先切块就匹配不到了
 */

/** 占位符：保留类型名，便于人读与审计 */
const placeholder = (type) => `[REDACTED:${type}]`;

/**
 * 规则表。顺序敏感：越具体的越靠前（私钥整块 > 各家 key > 通用 token > 号码）。
 * 每条：type（进 meta.redacted）、re（global）、why（说明）
 */
const RULES = [
  {
    type: 'private_key',
    // 整块 PEM：跨行匹配，必须先于其他规则
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    why: 'PEM 私钥块',
  },
  {
    type: 'api_key',
    // OpenAI / Anthropic / 类似 sk- 前缀
    re: /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g,
    why: 'sk- 前缀的模型 API Key',
  },
  {
    type: 'api_key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    why: 'Google API Key',
  },
  {
    type: 'credential',
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    why: 'AWS Access Key ID',
  },
  {
    type: 'credential',
    re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
    why: 'GitHub token',
  },
  {
    type: 'credential',
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    why: 'Slack token',
  },
  {
    type: 'token',
    re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*\b/g,
    why: 'HTTP Bearer token',
  },
  {
    type: 'id_card',
    // 18 位：17 位数字 + 校验位（数字或 X），前后不能紧邻数字
    re: /(?<!\d)\d{17}[\dXx](?!\d)/g,
    why: '中国大陆 18 位身份证',
  },
  {
    type: 'phone',
    // 中国大陆手机号：1[3-9] 开头 11 位，前后不能紧邻数字
    re: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    why: '中国大陆手机号',
  },
  {
    type: 'password',
    // 「密码 ybzhai102058」「口令：abc12345」「password: hunter2」这类。
    // 判定条件（为了保证精度，缺一不可）：
    //   1. 关键词后允许 空格 / 是 / 为 / : / ：/ = 作为分隔
    //   2. 值 6 位以上、**不含中文**（密码不会写成中文句子）
    //   3. 值里**必须含数字或符号** —— 这样 "password resetting" 这种英文短语不会被误伤
    // 2026-11-29 补：真实库里发现「帐号yb0758@139.com 密码 ybzhai102058」明文落盘，
    // 且真实写法没有「是/冒号」分隔，所以分隔符必须可选。
    re: /((?:密码|口令|(?<![A-Za-z])(?:password|passwd|pwd)(?![A-Za-z]))\s*(?:是|为|[:：=])?\s*)((?![\[\(]REDACTED:)(?=[A-Za-z0-9`'"*\[(_-])(?=[^\s\u4e00-\u9fa5]{6,})(?=[^\s]*[\d!@#$%^&*_+=.,-])[^\s\u4e00-\u9fa5]{6,})/gi,
    why: '关键词 + 值形式的密码',
    keepPrefix: true,
    // 尾部标点不参与替换（否则「新密码：`Zhai@2026`（已改）」会把「（」一起吞掉）
    stripTrailing: /[、，。；：！？（）【】「」『』＜＞《》,.;:!?()\[\]{}｜|]+$/,
  },
  {
    type: 'email',
    // 域名必须以字母结尾（2~24 位）。加这个尾巴是为了排除 npm 风格 `包名@1.3.8`
    // —— 2026-11-29 在真实库里踩到：81 条 email 命中全是 `dsh-local-xxx@1.3.8`，
    // 纯误报（包名@版本），差点把整库编码方式改坏。
    // 末尾 (?!:) 排除 `git@github.com:owner/repo.git` 这类 SSH remote（是仓库引用不是 PII）。
    re: /\b[\w.+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,24}\b(?!:)/g,
    why: '邮箱地址（域名须以字母 TLD 结尾；排除 git@host:path）',
  },
];

/** 允许单独关闭某类（默认全开） */
const DEFAULT_ENABLED = new Set(RULES.map((r) => r.type));

/**
 * 脱敏文本。
 * @param {string} text
 * @param {{mode?:'on'|'off'|'report', enabledTypes?:string[]|Set<string>, disabledTypes?:string[]|Set<string>}} [opts]
 * @returns {{text:string, types:string[], hits:number}}
 *   - mode='on'（默认）：替换
 *   - mode='report'：只统计不修改（text 原样返回）
 *   - mode='off'：直接返回原文，零开销
 */
function redact(text, opts = {}) {
  const src = typeof text === 'string' ? text : String(text == null ? '' : text);
  const mode = opts.mode === 'off' ? 'off' : opts.mode === 'report' ? 'report' : 'on';
  if (mode === 'off' || !src) return { text: src, types: [], hits: 0 };

  const enabled = (() => {
    if (opts.enabledTypes) return new Set(opts.enabledTypes);
    const s = new Set(DEFAULT_ENABLED);
    if (opts.disabledTypes) for (const t of opts.disabledTypes) s.delete(t);
    return s;
  })();

  let out = src;
  const types = [];
  let hits = 0;

  for (const rule of RULES) {
    if (!enabled.has(rule.type)) continue;
    // 每次都重置 lastIndex，避免 /g 的状态在多次调用间残留
    rule.re.lastIndex = 0;
    const found = out.match(rule.re);
    if (!found || !found.length) continue;
    hits += found.length;
    if (!types.includes(rule.type)) types.push(rule.type);
    if (mode === 'on') {
      // keepPrefix：只替换「值」那部分，保留「密码是 / password:」这类前缀，句子仍可读
      out = rule.keepPrefix
        ? out.replace(rule.re, (_m, p1, p2) => {
            const tail = rule.stripTrailing ? (p2.match(rule.stripTrailing) || [''])[0] : '';
            const val = tail ? p2.slice(0, p2.length - tail.length) : p2;
            if (!val) return _m; // 全是标点，不动
            return `${p1}${placeholder(rule.type)}${tail}`;
          })
        : out.replace(rule.re, placeholder(rule.type));
    }
  }

  return { text: mode === 'on' ? out : src, types, hits };
}

/**
 * 只检测，不修改。用于「想先看看库里有没有敏感信息」。
 * @param {string} text
 * @returns {{types:string[], hits:number}}
 */
function scan(text) {
  const r = redact(text, { mode: 'report' });
  return { types: r.types, hits: r.hits };
}

module.exports = { redact, scan, RULES, PLACEHOLDER_PREFIX: '[REDACTED:' };
