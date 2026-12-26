# 发布说明

> 本文件记录 npm 发布流程、已知坑与 token 策略变化。**发版前先读这一页。**

## 一、发布流程

> 2026-12-27 起仓库新增 `.github/workflows/release.yml`，推荐用 GitHub Actions 发布 npm（见第六节）；下面的手工命令仍然可用作兜底。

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

| 版本 | 内容 | 与上一版的差异（按 npm tarball 实测，不是凭记忆） |
|---|---|---|
| `0.0.0-stage` | **npm 生成的占位版本，不是发布内容** | `package.json` 里 `stub: true`，包里只有 package.json 和一个占位说明（无任何代码）；自动生成于 1.0.0 之前 76 秒，已用 `npm deprecate` 标注（registry 上 `deprecated` 字段有提示）。不指向 `latest`，`npx` / `npm install` 不会选它，但 `npm view <包> versions` 会列出来 —— **别当成一次真实发版** |
| 1.0.0 | 首个 WorkBuddy 专用 MCP | 首个发布，8 工具齐全（含 `import_workbuddy` / `workbuddy_info`） |
| 1.0.1 | **仅版本号四处同步**，无功能/文档改动 | `mcp-server.mjs` ±1 行（`VERSION`）、`package.json` ±2 行；**README 与 1.0.0 零差异**（本表此前记成「npx 接入文档」，是错的） |
| 1.0.2 | 接入改为 npx 零安装优先 | README +46/−18 行 |
| **1.0.3** | **npm 页面门面更新**：封面图、15 页评测链接、完整许可章节、官方市场门槛说明 | 纯文档改动，功能同 1.0.2（README +26/−5） |
| 1.0.4 | 误发（排查 staged 时测试用的重复版本） | **只改了 `package.json` 的版本号**（±1 行），其余与 1.0.3 完全相同；非 latest，未删除（403） |
| **1.0.5** | **引擎对齐上游 agent-memory 2.1.0**：同步薄索引与 typo-fix / synonyms / profile-recall | `store.cjs` +747/−18；新增 profile-recall / synonyms / typo-fix 三个模块；冷启动显著下降；引擎与 nebula-memory-mcp 1.2.2 一致 |
| **1.0.6** | **画像反哺加相关性闸门**（上游 2.1.1）：身份节点不再污染无关的个人化查询 | `profile-recall.cjs` +46/−2；引擎与 nebula-memory-mcp 1.2.3 一致 |
| **1.0.7** | **引擎跟进 PII 脱敏**（上游 2.2.0）：API Key / 账号密码 / 手机号 / 身份证写入前自动替换为占位符 | 新增 `pii.cjs`（167 行）+ `store.cjs` 32/2；引擎与 nebula-memory-mcp 1.2.4 一致 |
| **1.0.8** | **引擎跟进薄索引一致性修复**（上游 2.2.1）：多进程共用目录时，旧视图进程不再写坏薄索引；同时 package.json 首次带上 homepage/bugs | `store.cjs` 30/6、`package.json` 5/1；引擎与 nebula-memory-mcp 1.2.5 一致 |
| **1.0.9** | **引擎跟进 2.3.0**：新增 `watchExternalWrites` 开关（多进程下不重启也能看到别人新写入）；并发写偏移与薄索引校验修复 | `mcp-server.mjs` 8/4（接线 `ENGINE_OPTS`，读环境变量 `NEBULA_WATCH_EXTERNAL_WRITES=1`）、`store.cjs` 206/11；引擎与 nebula-memory-mcp 1.2.6 一致 |
| **1.0.10** | **引擎跟进 2.4.0（Sleep Cycle）**：低峰期纯规则保洁（断边 / 寒暄归档 / 物理压实，0 token）；`close()` 时低频自动调度 | `store.cjs` +124/−0；引擎与 nebula-memory-mcp 1.3.1 一致；WorkBuddy 侧不暴露开关 |
| **1.0.11** | **引擎跟进 2.5.0（冲突裁决）**：新增 `conflict.cjs`，写入时识别「同主体、同谓词、极性相反」的旧陈述并标 `superseded`（只降权不删除） | 新增 `conflict.cjs`（121 行）+ `store.cjs` 46/2 + `recall.cjs` 2/0；引擎与 nebula-memory-mcp 1.3.2 一致；召回默认过滤，`includeSuperseded` 未暴露 |
| **1.2.1** | **多端共享 scope/agentId + 外部追加偏移量修复**：MCP 记忆工具透传 `scope`/`agentId`，private 缺 agentId 直接报错；同步上游 2.12.3 的 `bdffb3e` | tarball 实测（1.2.0→1.2.1）：README.md +12/−5、mcp-server.mjs +28/−3、memory/store.cjs +13/−3、package.json +1/−1；无新增/删除文件 |

> **1.0.4 是误发占号版本**（排查 staged 窗口时重复发了一次，内容与 1.0.3 相同，`npm unpublish` 被 403），
> 所以版本号从 1.0.3 直接跳到 1.0.5 续上，**不影响后续发版**。

### 本表怎么核对（表里数字的来源）

版本内容一律**逐版 diff npm tarball**，不靠发版时的记忆。做法是解出每个版本的包，与上一版比
「实际改了哪些文件、各改多少行」（`新增 / 删除 / 文件`）；`git diff --no-index` 在有差异时退出码为 1，
属预期。2026-11-30 跑过一遍，registry 上的 12 个正式版本与本表**一一对应，无遗漏**：

```powershell
$dst = "$env:TEMP\wb-tarballs"; $base = 'https://registry.npmjs.org/nebula-workbuddy-mcp/-/nebula-workbuddy-mcp-'
New-Item -ItemType Directory -Force -Path $dst | Out-Null
foreach ($n in 0..11) {
  $v = "1.0.$n"
  Invoke-WebRequest -Uri "$base$v.tgz" -OutFile "$dst\$v.tgz" -UseBasicParsing
  New-Item -ItemType Directory -Force -Path "$dst\$v" | Out-Null
  tar -xzf "$dst\$v.tgz" -C "$dst\$v"
}
for ($i = 1; $i -le 11; $i++) {
  Write-Host "=== 1.0.$($i-1) -> 1.0.$i ==="
  git diff --no-index --numstat "$dst\1.0.$($i-1)\package" "$dst\1.0.$i\package" 2>$null
}
```

发下一个版本后，记得**在本表末尾追加一行**，并把差异列填上：`npm pack` 产出的 tgz 文件清单与发布内容相同，
可以直接拿它当「上一版」的对照物（不必等 registry 公开后再下载）。

## 五、发布前自检清单

- [ ] **`node scripts/sync-engine.mjs --check` 通过** —— 与引擎源 `nebula-memory-mcp` 完全一致
- [ ] **`npm run check:versions:strict` 通过** —— 见下方「版本号四处同步」
- [ ] `node verify.mjs` 全过
- [ ] `npm pack --dry-run` 里没有 `docs/`、`connector-submission/`、`*.bak-*`
- [ ] README 里的图片/附件链接可访问（npm 页面不打包 `docs/`，必须用绝对 URL）
- [ ] `package.json` 的 `version`、`repository`、`author` 正确
- [ ] 提交信息用 Conventional Commits（`chore(release): x.y.z`）
- [ ] README「引擎来源与上游同步」的版本线对照表已更新（记录基于哪个上游版本）
- [ ] **本文件第四节的版本历史表已追加本版一行**（内容 + 与上一版的 tarball diff），
      `NAMING.md` 顶部「已发布」范围同步到 `x.y.z`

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

## 六、GitHub Actions 发布（2026-12-27 起）

`.github/workflows/release.yml` 已随 `1.2.1` 入库：

- 触发：push tag `v*`，或 Actions → Release → Run workflow
- 步骤：校验 `package.json` 版本 == tag（去 `v`）→ `npm view nebula-workbuddy-mcp@版本` 已存在则跳过 → 有 `NPM_TOKEN` secret 就用 `npm publish --access public`，为空则尝试 npm Trusted Publishing（OIDC，`--provenance`）→ `gh release create --generate-notes` 建 GitHub Release
- 需要配置 Repository secret **`NPM_TOKEN`**（`yb-zhai/nebula-workbuddy`；`yb-zhai/agent-memory` 也配一份给 `dsh-nebula-memory`）：
  - npmjs Access Tokens → **Granular**（或 Automation）；Permissions **Read and write (publish and stage)**；Packages 选 `All packages` 或同时选中 `nebula-workbuddy-mcp` 与 `dsh-nebula-memory`；**Bypass 2FA 勾选**；Allowed IP ranges **留空**；Expiration 选 90 days 等短期值
  - npm 计划 2027-01 撤销「可绕过 2FA 直接发布」的 token；长期改用 Trusted Publishing / OIDC，或届时换成 stage-only token + 审批
  - **不要把 token 写进仓库文件或对话**；只放 GitHub Actions secret / 本地临时 npmrc
- 为空时的真实报错（2026-12-27）：workflow 注解 `NPM_TOKEN secret is empty; trying OIDC` → `ENEEDAUTH`；此时可临时用有效 token 本地 `npm publish --access public --userconfig <临时npmrc>`，或先配 secret 再触发。本机 `.npmrc` 可能保存的是旧 token（`npm whoami` 401），不要假设它与 GitHub secret 同步。

### 下次发版顺序（WorkBuddy）

1. 同步引擎并验证：`node scripts/sync-engine.mjs --check`（「与引擎源完全一致」）、`node verify.mjs`、`node verify-shared-scope.mjs`、`node scripts/check-external-append-race.mjs`
2. 四处版本号同步：`package.json`、`mcp-server.mjs` 的 `VERSION`、`connector-submission/connector-meta.json`、`README.md` 的 `nebula-workbuddy-mcp@x.y.z`；跑 `node scripts/check-versions.mjs --strict`
3. 更新 `README.md` 版本线/更新记录、本文件第四节版本历史表与 `NAMING.md` 已发布范围
4. `npm pack --dry-run` 确认只包含包内文件（不含 docs/connector-submission）
5. 提交 `chore(release): x.y.z`，打并推送 `vx.y.z` tag → 触发 Release workflow
6. 等 npm staged 窗口结束，核对 `https://registry.npmjs.org/nebula-workbuddy-mcp` 的 `dist-tags.latest` 与 `versions`；确认 GitHub Release 创建成功
7. 若 tag 推送时 `NPM_TOKEN` 尚不可用：先本地用有效 token 发布并等 latest 生效，再推 tag；workflow 会因 `npm view` 已存在而跳过 publish，只建 GitHub Release

### 2026-12-27 实际发布记录（1.2.1）

- `nebula-workbuddy-mcp@1.2.1` 已发布，latest=1.2.1，2026-12-26T17:34:09Z；tag `v1.2.1`，commit `a128848`
- 内容：MCP 工具透传 `scope`/`agentId`（`remember`/`recall`/`explain_recall`/`recall_context`），private 缺 agentId 直接报错；同步引擎 `bdffb3e`（外部追加未吸收先同步再落盘）；新增 `verify-shared-scope.mjs`
- tag 触发的 Release workflow 成功（run `51983573469`）：`Publish to npm` 发现 1.2.1 已存在而跳过，`Create GitHub Release` 成功
- 当时 `NPM_TOKEN` secret 为空（由之前 agent-memory workflow 的 `npm-auth` 注解确认）；实际 npm 发布是用有效 token 在本机执行（临时 npmrc 已清理）。下次请先配置 `NPM_TOKEN` secret
