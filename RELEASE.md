# 发布说明

> 本文件记录 npm 发布流程、已知坑与 token 策略变化。**发版前先读这一页。**

## 一、发布流程

```powershell
cd E:\DSHN\build\nebula-workbuddy-mcp

# 1. 自检（必做）
node verify.mjs                 # 期望 23/23 通过
# 语法检查
Get-ChildItem -Recurse -Filter *.mjs | ForEach-Object { node --check $_.FullName }

# 2. 升版本（不要手动改，避免格式漂移）
cmd /c "npm.cmd version patch --no-git-tag-version"

# 3. 确认要打进包的文件（防止把 docs/、临时文件带进去）
cmd /c "npm.cmd pack --dry-run"

# 4. 发布
cmd /c "npm.cmd publish"

# 5. 等 staged 窗口结束（见第二节），再核对
# 6. 提交版本改动
git add package.json && git commit -m "chore(release): x.y.z"
git push origin master
```

## 二、⚠️ 发布后的「staged 窗口」——版本会暂时 404

**这是 npm 的新行为，不是发布失败。**

publish 输出 `+ nebula-workbuddy-mcp@x.y.z`、退出码 0 之后：

- `https://registry.npmjs.org/<包>/<版本>` 仍然 **404**，`dist-tags.latest` 也还没变；
- 这是 npm 把版本放进**暂存区**做校验，**7～17 分钟内自动转公开**，无需人工批准；
- 本次实测（2026-11-26）：1.0.3 大约 **3 分钟**后公开。

### 怎么正确等待

- **不要重复 publish**。同版本再发会报
  `409 Conflict - Cannot publish over previously staged version "x.y.z"`，
  且该版本号会被占用，只能换号。
- **不要信 `npm view`**：它走本地缓存，会一直显示旧版本。直接查 registry API：

```powershell
Invoke-RestMethod 'https://registry.npmjs.org/nebula-workbuddy-mcp' |
  Select-Object -ExpandProperty 'dist-tags'
```

### latest 可能滞后

版本公开后 `latest` 仍可能指向旧版，手动指过去：

```powershell
cmd /c "npm.cmd dist-tag add nebula-workbuddy-mcp@x.y.z latest"
```

### 误发版本无法立即删除

发错的版本 `npm unpublish <包>@<版本> --force` 往往被 **403** 拒绝（新版本有冷却期）。
处理办法：让它留着但**不指向 latest**（`npm install` / `npx` 只认 latest，用户不受影响），
或者等冷却期过后再删。

## 三、⚠️ 2FA-bypass token 将于 2027-01 停止直接发布

当前 `.npmrc` 里用的是**绕过 2FA 的 granular token**（`_authToken=npm_...`）。
npm 的策略时间线：

| 时间 | 变化 |
|---|---|
| 2026-07 | 开始弃用 bypass-2FA token 的账户/包管理权限（改 token、改维护者、改 trusted publisher 必须交互式 2FA） |
| 2026-09-18 | 新增 **stage-only** 权限的 token：只能 `npm stage publish`，不能直接 `npm publish` |
| **2027-01（目标）** | **bypass-2FA token 彻底失去直接发布能力**，发布面缩到「读取私有包 + 暂存发布」 |

也就是说：**2027 年 1 月以后，`npm publish` 用现在这个 token 会失败**。届时两条路：

1. **升级 npm 11+，走 staged publishing**
   ```powershell
   npm install -g npm@11
   cmd /c "npm.cmd stage publish"     # 上传到暂存区
   cmd /c "npm.cmd stage list"        # 查看待批准的版本
   cmd /c "npm.cmd stage approve <包>@<版本>"   # 交互式 2FA 批准后上线
   ```
2. **换一个不开 Bypass 2FA 的 granular token**，发布时提供 OTP（`npm publish --otp=<6位码>`）。

> 参考：
> [npm stage 命令文档](https://docs.npmjs.com/cli/v11/commands/npm-stage) ·
> [GitHub Changelog：npm 安装时安全与 GAT bypass-2fa 弃用](https://github.blog/changelog/2026-07-08-npm-install-time-security-and-gat-bypass2fa-deprecation/) ·
> [stage-only token 说明](https://safeguard.sh/resources/blog/npm-stage-only-tokens-dist-tag-oidc)

## 四、版本历史

| 版本 | 内容 | 备注 |
|---|---|---|
| 1.0.0 | 首个 WorkBuddy 专用 MCP | |
| 1.0.1 | npx 接入文档 | |
| 1.0.2 | 接入改为 npx 零安装优先 | |
| **1.0.3** | **npm 页面门面更新**：封面图、15 页评测链接、完整许可章节、官方市场门槛说明 | 纯文档改动，功能同 1.0.2 |
| 1.0.4 | 误发（排查 staged 时测试用的重复版本） | 与 1.0.3 内容完全相同；非 latest，未删除（403） |
| **1.0.5** | **引擎对齐上游 agent-memory 2.1.0**：同步薄索引与 typo-fix / synonyms / profile-recall | 冷启动显著下降；引擎与 nebula-memory-mcp 1.2.2 一致 |
| **1.0.6** | **画像反哺加相关性闸门**（上游 2.1.1）：身份节点不再污染无关的个人化查询 | 引擎与 nebula-memory-mcp 1.2.3 一致 |
| **1.0.7** | **引擎跟进 PII 脱敏**（上游 2.2.0）：API Key / 账号密码 / 手机号 / 身份证写入前自动替换为占位符 | 引擎与 nebula-memory-mcp 1.2.4 一致 |
| **1.0.8** | **引擎跟进薄索引一致性修复**（上游 2.2.1）：多进程共用目录时，旧视图进程不再写坏薄索引；同时 package.json 首次带上 homepage/bugs | 引擎与 nebula-memory-mcp 1.2.5 一致 |
| **1.0.9** | **引擎跟进 2.3.0**：新增 `watchExternalWrites` 开关（多进程下不重启也能看到别人新写入）；并发写偏移与薄索引校验修复 | 引擎与 nebula-memory-mcp 1.2.6 一致 |
| **1.0.10** | **引擎跟进 2.4.0（Sleep Cycle）**：低峰期纯规则保洁（断边 / 寒暄归档 / 物理压实，0 token）；`close()` 时低频自动调度 | 引擎与 nebula-memory-mcp 1.3.1 一致；WorkBuddy 侧不暴露开关 |
| **1.0.11** | **引擎跟进 2.5.0（冲突裁决）**：新增 `conflict.cjs`，写入时识别「同主体、同谓词、极性相反」的旧陈述并标 `superseded`（只降权不删除） | 引擎与 nebula-memory-mcp 1.3.2 一致；召回默认过滤，`includeSuperseded` 未暴露 |

> **1.0.4 是误发占号版本**（排查 staged 窗口时重复发了一次，内容与 1.0.3 相同，`npm unpublish` 被 403），
> 所以版本号从 1.0.3 直接跳到 1.0.5 续上，**不影响后续发版**。

## 五、发布前自检清单

- [ ] **`node scripts/sync-engine.mjs --check` 通过** —— 与引擎源 `nebula-memory-mcp` 完全一致
- [ ] **`npm run check:versions:strict` 通过** —— 见下方「版本号四处同步」
- [ ] `node verify.mjs` 全过
- [ ] `npm pack --dry-run` 里没有 `docs/`、`connector-submission/`、`*.bak-*`
- [ ] README 里的图片/附件链接可访问（npm 页面不打包 `docs/`，必须用绝对 URL）
- [ ] `package.json` 的 `version`、`repository`、`author` 正确
- [ ] 提交信息用 Conventional Commits（`chore(release): x.y.z`）
- [ ] README「引擎来源与上游同步」的版本线对照表已更新（记录基于哪个上游版本）

### 版本号四处同步（2026-11-29 补，因为 1.0.3 漏了）

发 `1.0.3` 时只改了 `package.json`，另外三处没跟上，结果**包是 1.0.3、MCP 握手却自报 1.0.2**。
这类不一致不会报错，只会在排障时给出假版本号。

必须同时改这四处：

| # | 位置 | 作用 |
|---|---|---|
| 1 | `package.json` 的 `version` | npm 上的版本 |
| 2 | `mcp-server.mjs` 的 `const VERSION` | **MCP `initialize` 握手自报的版本** |
| 3 | `connector-submission/connector-meta.json` 的 `version` | 连接器市场展示的版本 |
| 4 | 文档里的「已发布 @x.y.z」：`README.md` / `connector-submission/README.md` / `REVIEWER-NOTE.md` | 避免文档与线上脱节 |

前 3 处由脚本强校验（`npm run check:versions`，`--strict` 连文档一起查）：

```powershell
npm run check:versions:strict
# 权威版本来源：
#   package.json                 1.0.11
#   mcp-server.mjs VERSION       1.0.11
#   connector-meta.json version  1.0.11
# ✅ 版本一致：1.0.11
```

> 脚本只认 `nebula-workbuddy-mcp@x.y.z` 这种「声明当前发布版」的写法，
> **不会**误报 `NAMING.md` / `RELEASE.md` 里的历史发版记录。

**提醒**：`1.0.4` 是误发占号版本（见上表），已从 `1.0.5` 续上，往后正常递增即可。
