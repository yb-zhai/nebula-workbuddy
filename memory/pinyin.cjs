/**
 * 本地拼音模糊匹配（零运行时依赖）。
 *
 * 目标：让纯英文（拼音）输入能命中中文记忆，并对常见方言模糊音做规则扩展。
 * 不含任何外部词典/模型：字形→音节表来自随包内置的 `pinyin-data.cjs`
 * （由 pypinyin 0.55.0 生成，仅覆盖 GB2312 常用 6763 字，单字取默认读音）。
 *
 * 索引侧：为每段连续汉字生成「音节滑动窗口」token：
 *   py:fuwuqi   —— 连续 1~4 个音节的拼接（用于 fuwuqi 这类整词输入）
 *   pyi:fwq     —— 对应声母首字母拼接（用于 fwq 缩写输入）
 * 查询侧：纯拉丁 token 先查 py: / pyi: 精确命中，再用模糊音规则扩展变体。
 *
 * 注意：多音字只取默认读音；非汉字、罕见字（GB2312 外）不产生拼音 token。
 */
'use strict'

const RAW = require('./pinyin-data.cjs')

/** 单字 → 音节（小写、无声调） */
const HANZI = RAW

/** 从音节表里收集合法音节集合，用于查询串切分 */
const SYLLABLES = new Set()
for (const syl of Object.values(HANZI)) {
  const s = String(syl).toLowerCase()
  if (/^[a-z]{1,6}$/.test(s)) SYLLABLES.add(s)
}

const LATIN = /^[a-z][a-z0-9]*$/i

/** 模糊音规则：声母（按音节开头匹配）与韵母（按音节结尾匹配） */
const INITIAL_RULES = {
  zh: 'z',
  z: 'zh',
  ch: 'c',
  c: 'ch',
  sh: 's',
  s: 'sh',
  n: 'l',
  l: 'n',
  f: 'h',
  h: 'f',
  r: 'l',
}
const FINAL_RULES = {
  an: 'ang',
  ang: 'an',
  en: 'eng',
  eng: 'en',
  in: 'ing',
  ing: 'in',
  ian: 'iang',
  iang: 'ian',
  uan: 'uang',
  uang: 'uan',
}

function isLatinWord(token) {
  return typeof token === 'string' && token.length >= 2 && token.length <= 32 && LATIN.test(token)
}

function isHanzi(ch) {
  return Object.prototype.hasOwnProperty.call(HANZI, ch)
}

/** 声母：zh/ch/sh 取两位，其余取首字母（含元音开头） */
function initialOf(syl) {
  const s = syl.toLowerCase()
  if (s.startsWith('zh') || s.startsWith('ch') || s.startsWith('sh')) return s.slice(0, 2)
  return s.slice(0, 1)
}

/**
 * 贪婪切分拼音串为音节（最长匹配）；无法匹配的字符原样保留为单字符 token。
 * 只用于查询侧模糊变体，不要求百分百语言学正确。
 */
function segment(word) {
  const s = word.toLowerCase()
  const out = []
  let i = 0
  while (i < s.length) {
    let matched = ''
    for (let len = Math.min(6, s.length - i); len >= 1; len -= 1) {
      const piece = s.slice(i, i + len)
      if (SYLLABLES.has(piece)) { matched = piece; break }
    }
    if (matched) { out.push(matched); i += matched.length } else { out.push(s[i]); i += 1 }
  }
  return out
}

/** 单个音节的模糊变体（只做一次替换，避免组合爆炸） */
function syllableVariants(syl) {
  const out = new Set([syl])
  for (const [from, to] of Object.entries(INITIAL_RULES)) {
    if (syl.startsWith(from)) out.add(to + syl.slice(from.length))
  }
  for (const [from, to] of Object.entries(FINAL_RULES)) {
    if (syl.endsWith(from)) out.add(syl.slice(0, -from.length) + to)
  }
  return [...out]
}

/**
 * 生成一个纯拉丁查询词的模糊变体（包含原词）。
 * 对音节逐个替换，再乘起来；上限 40，避免拼音长串爆炸。
 */
function fuzzyVariants(word, { max = 40 } = {}) {
  if (!isLatinWord(word)) return [word]
  const parts = segment(word)
  let acc = ['']
  for (const part of parts) {
    const variants = SYLLABLES.has(part) ? syllableVariants(part) : [part]
    const next = []
    for (const prefix of acc) {
      for (const v of variants) {
        next.push(prefix + v)
        if (next.length >= max) break
      }
      if (next.length >= max) break
    }
    acc = next
  }
  const uniq = [...new Set(acc)].filter((w) => w.length > 0)
  return uniq.includes(word) ? uniq : [word, ...uniq].slice(0, max)
}

/**
 * 文本 → 拼音 token 频次表。
 * 每段连续汉字生成 1~maxWindow 个音节的滑动窗口，
 * 分别产出 `py:<拼接>` 与 `pyi:<声母拼接>`。
 * @returns {Map<string, number>}
 */
function indexTokens(text, { maxWindow = 4, maxTokens = 96 } = {}) {
  const out = new Map()
  if (typeof text !== 'string' || !text) return out

  // 先按非汉字切成若干「连续汉字 run」，再对每个 run 生成长窗口优先的 token 列表。
  // 最后按 run 轮转取 token（round-robin），保证长文本尾部的词不会因为前面的
  // 大段文字把预算吃光——这是按节点顺序截断最容易踩的坑。
  const runs = []
  let run = []
  for (const ch of text) {
    const syl = HANZI[ch]
    if (syl) {
      run.push(String(syl).toLowerCase())
    } else if (run.length) {
      runs.push(run)
      run = []
    }
  }
  if (run.length) runs.push(run)

  const lists = runs.map((syls) => {
    const inits = syls.map(initialOf)
    const list = []
    // 词级 2~3 音节最常用：先 3，再 2，最后 4（长词），截断时优先保住查得到词。
    const lengths = [3, 2, 4].filter((n) => n >= 2 && n <= maxWindow && n <= syls.length)
    for (const n of lengths) {
      for (let i = 0; i + n <= syls.length; i += 1) {
        list.push('py:' + syls.slice(i, i + n).join(''))
        list.push('pyi:' + inits.slice(i, i + n).join(''))
      }
    }
    return list
  })

  let added = 0
  const maxLen = lists.reduce((m, l) => Math.max(m, l.length), 0)
  outer: for (let i = 0; i < maxLen; i += 1) {
    for (const list of lists) {
      if (i >= list.length) continue
      const token = list[i]
      out.set(token, (out.get(token) || 0) + 1)
      added += 1
      if (added >= maxTokens) break outer
    }
  }
  return out
}

module.exports = { isLatinWord, isHanzi, fuzzyVariants, indexTokens, segment, initialOf }
