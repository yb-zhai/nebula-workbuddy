'use strict';

/**
 * conflict.cjs —— 谓词级冲突识别（纯规则，零依赖）
 *
 * 解决的是"记忆打架"：昨天说「我喜欢 TypeScript」，今天说「我讨厌 TypeScript」，
 * 两条都留在库里，召回时 AI 会精神分裂。
 *
 * 做法：从正文里抽一个极窄的「(主体, 谓词类, 极性)」三元组；只有
 *   - 主体归一化后完全相同
 *   - 谓词类相同
 *   - 极性相反（或新句是「改用/换成」这类更新语义）
 * 才判定为冲突。**宁可漏判，不可误判** —— 误判会让一条真实记忆被静默降权。
 *
 * 已知不处理的（按设计）：
 *   - 否定套否定（「我不是不喜欢」）：TRAP 直接放弃整句
 *   - 无主语 / 主语是代词（「我喜欢它」）：不提 claim
 *   - 中文之外的语言：词表只覆盖中英文常见极性表达
 */

/** 否定套否定：这类句子语义歧义，直接不解析 */
const TRAP = /不是不|并非不|没有不|算不上不|不能说.*不/;

/**
 * 抽取规则。顺序敏感：负极性必须在正极性之前匹配
 * （否则「不喜欢」会被「喜欢」吃掉）；「改用/换成」优先于泛化的「用」。
 */
const RULES = [
  {
    p: 'preference',
    pol: '-',
    re: /我(?:很|挺|更|最|特别|一直|现在|平时|确实)?(?:不喜欢|不爱|讨厌|反感|受不了|不习惯|不常用)\s*(.+)/,
  },
  {
    p: 'preference',
    pol: '+',
    re: /我(?:很|挺|更|最|特别|一直|现在|平时|确实)?(?:喜欢|偏爱|爱用|习惯用|习惯|常用|倾向于|支持)\s*(.+)/,
  },
  {
    p: 'usage',
    pol: 'upd',
    // 只认「我把 X 改成 Y」这种**宾语在动词前**的写法（主体是 X）。
    // 「我现在用 Y」「改用 Y」不认：宾语在动词后，整句会被当成主体（实测线上库误判 297 条）。
    re: /我把\s*([^\s，。；,.;`]{1,20})\s*(?:改用|换成|改成|换为|改为)/,
  },
  {
    p: 'usage',
    pol: '-',
    re: /我(?:不|不再|别)(?:用|使用)\s*(.+)/,
  },
  {
    p: 'usage',
    pol: '+',
    re: /我(?:一直|平时|现在|通常|一般)?(?:用|使用)\s*(.+)/,
  },
];

/** 主体清洗：去引号/反引号、去尾部语气词与标点 */
function cleanSubject(raw) {
  let s = String(raw || '')
    .split(/[，。；！？、,.!?;:：\n]/)[0]
    .trim()
    .replace(/^[`"'“”‘’《》「」【】\s]+/, '')
    .replace(/[`"'“”‘’《》「」【】\s]+$/, '');
  // 去掉尾部常见语气/助词；去掉开头误吞的「了/的/过」
  s = s.replace(/(?:了|的|吧|呢|吗|啊|呀|哦|嘛)+$/, '').trim();
  s = s.replace(/^[了的过]+/, '').trim();
  return s;
}

/** 主体归一化：比较用，不用于展示 */
function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s`"'“”‘’《》「」【】]/g, '')
    .replace(/(?:了|的)$/, '');
}

/** 主体是否可信：1~24 字，不能是代词/空壳 */
const BAD_SUBJECTS = new Set(['它', '他', '她', '这个', '那个', '这些', '那些', '这样', '那样', '这种', '那种']);

/**
 * 从一条正文里抽 claim。
 * @param {string} text
 * @returns {{s:string, p:string, pol:string}|null}
 */
function parseClaim(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 400) return null;
  if (TRAP.test(t)) return null;
  for (const rule of RULES) {
    const m = t.match(rule.re);
    if (!m) continue;
    const s = cleanSubject(m[1]);
    // 时长/数量词不当主体（「我用了三天才搞定」不是在使用某个工具）
    if (/^[0-9一二三四五六七八九十百千万两]+(?:天|日|小时|分钟|秒|周|星期|月|年|次|遍|个|位|岁)/.test(s)) continue;
    if (!s || s.length > 24) continue;
    if (BAD_SUBJECTS.has(s)) continue;
    // 主体里必须至少有一个字母/数字/汉字，纯标点不算
    if (!/[A-Za-z0-9\u4e00-\u9fa5]/.test(s)) continue;
    // 引号残留 / 疑问词 / 情态词：说明抓到的是一段话而不是一个「东西」
    if (/[」』》】"”’]/.test(s)) continue;
    if (/(?:什么|怎么|为什么|是否|可以|应该|要不要|能|会|吗|呢)/.test(s)) continue;
    return { s, p: rule.p, pol: rule.pol };
  }
  return null;
}

/**
 * 两条 claim 是否冲突。
 * @returns {boolean}
 */
function isConflict(oldClaim, newClaim) {
  if (!oldClaim || !newClaim) return false;
  if (oldClaim.p !== newClaim.p) return false;
  if (norm(oldClaim.s) !== norm(newClaim.s)) return false;
  if (oldClaim.pol === newClaim.pol) return false;
  return true;
}

module.exports = { parseClaim, isConflict, norm, cleanSubject, TRAP };
