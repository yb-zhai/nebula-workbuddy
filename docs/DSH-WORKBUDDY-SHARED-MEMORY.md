# DSH ↔ WorkBuddy 多 Agent 共享记忆：配置与实测

> 本文记录同一台机器上 **DSH 插件 `dsh-nebula-memory`** 与 **WorkBuddy MCP `nebula-workbuddy-mcp`**
> 共用一份本地记忆星云库的配置方法、互通验证数据、维护约定与冷启动注意事项。
> 实测环境：Windows / Node v22.23.4 / DSH 插件 2.12.0 / `nebula-workbuddy-mcp@1.2.0`（9 个工具）。
> 文中内存数据仅含**聚合统计与验证用 ID**，不含任何个人记忆原文。

---

## 一、为什么能共享

两端用的是**同一套四臂召回引擎**（词法 / 激活 / 图扩散 / 画像），数据落盘为纯本地 JSONL：

| 进程 | 角色 | 数据入口 |
|---|---|---|
| DSH 插件 `dsh-nebula-memory` | 常驻面板 + recall Hook + 自动巩固 | `NEBULA_DATA_DIR`（默认 `~/.dsh/memory-nebula-data`） |
| WorkBuddy MCP `nebula-workbuddy-mcp` | 每次会话拉起 stdio MCP 进程 | `process.env.NEBULA_DATA_DIR \|\| ~/.workbuddy/nebula-memory` |

把 WorkBuddy 的 `NEBULA_DATA_DIR` 指向 DSH 的库目录，并打开 `NEBULA_WATCH_EXTERNAL_WRITES=1`，
两边即读写同一份 `nodes.jsonl` / `edges.jsonl` / `index.thin.json`，**无需重启即可双向看到对方新写的记忆**。

两端薄索引兼容实测：`index.thin.json` 头为
`{"app":"dsh-companion-memory","thinVersion":1,"indexVersion":2}`，
WorkBuddy 版引擎校验通过并直接命中薄索引，没有触发全量重建。

---

## 二、共享配置（推荐写法）

### 2.1 `~/.workbuddy/mcp.json`

```json
{
  "mcpServers": {
    "nebula-memory": {
      "command": "C:\\Users\\<you>\\.workbuddy\\binaries\\node\\versions\\<version>\\node.exe",
      "args": [
        "C:\\Users\\<you>\\.workbuddy\\mcp-servers\\nebula-workbuddy-mcp\\mcp-server.mjs"
      ],
      "env": {
        "NEBULA_DATA_DIR": "C:\\Users\\<you>\\.dsh\\memory-nebula-data",
        "NEBULA_WATCH_EXTERNAL_WRITES": "1"
      }
    }
  }
}
```

> **Windows 坑**：`command: "npx"` 在某些 MCP 启动器下会被直接 `spawn npx`（不经 shell），
> 报 `spawn npx ENOENT`。用 `node.exe` + `mcp-server.mjs` 的**绝对路径**最稳，
> 同时避免每次冷启动走 npx 的联网检查。`<version>` 填本机 WorkBuddy 自带的 Node 版本目录；
> 若想继续用 npx，则按根 README 方式 A/B 配置并打开 `env` 里的两个变量。

### 2.2 关键环境变量

| 变量 | 作用 |
|---|---|
| `NEBULA_DATA_DIR` | 指向 DSH 共享库 `~/.dsh/memory-nebula-data` |
| `NEBULA_WATCH_EXTERNAL_WRITES=1` | 每次 `recall` 前 `stat` 一次 `nodes.jsonl` / `edges.jsonl`，变长则增量吸收、变短（被压实）则全量重载；**只对多进程共库有意义**，单进程内读写本来就是实时的 |

### 2.3 启用步骤

1. 按 2.1 写入 `~/.workbuddy/mcp.json`（已有其他 MCP 时只合并 `nebula-memory` 这一条）。
2. 重启 WorkBuddy，确认 MCP 列表 `nebula-memory` 为绿色、9/9 工具已启用。
3. 验证：

```bash
node <repo>\handshake.mjs --query "用户偏好" --query "记忆"
```

预期：`[PASS] 记忆库可读 → dir=<共享目录>, nodes=..., edges=...`，且 `recall` 有命中。
注意握手脚本只读，不会写入记忆。

---

## 三、共享数据总结与互通验证结果

### 3.1 数据规模（实测快照）

| 时点 | 节点 | 边 | 文件体积 | 说明 |
|---|---:|---:|---:|---|
| 共享前 DSH 库 | 23,739 | 41,357 | ~42.3 MB | `nodes.jsonl` 16.45 MB / `edges.jsonl` 5.66 MB / `index.json` 20.02 MB / `index.thin.json` 21.50 MB |
| 导入 WorkBuddy 近 90 天历史后 | 24,016 | 41,609 | ~43.2 MB | 20 份 transcript / 20 个会话；标题 11 条、消息 275 条、会话内边 255 条；引擎去重 10 条；净增 276 节点 / 252 边 |
| 验证写入完成后 | ~24,018 | 41,609 | ~43.2 MB | 含 3 条验证/约定用 `fact`，自检临时节点已 `forget` 清理 |

导入水位写在共享库的 `.workbuddy-import.json`，重复导入按 size/mtime 跳过，幂等。
引擎报告：24k 节点量级下 `recall p50 ≈ 13ms`；单次冷启动后的首次召回约 `325ms`，其后约 `10ms`。

### 3.2 双向互通实测

| # | 方向 | 操作 | 结果 |
|---|---|---|---|
| 1 | DSH → WorkBuddy | `handshake.mjs` 按真实 `mcp.json` 拉起 WorkBuddy MCP | **7/7 PASS**；`serverInfo=nebula-workbuddy-mcp@1.2.0`；9 个工具；读到 `dir=C:\...\.dsh\memory-nebula-data, nodes=23739, edges=41357` |
| 2 | DSH → WorkBuddy | `recall("用户偏好")` / `recall("记忆")` | 命中 DSH 历史记忆（相关度 0.0924 / 0.1716 等），证明读通 |
| 3 | WorkBuddy → DSH | MCP `remember` 写入验证事实 `mmy0vy1co11fd753a` | DSH 面板 `127.0.0.1:8898/recall` **top1 命中，score 0.511**，无需重启 |
| 4 | WorkBuddy → DSH | 会话内 MCP `remember` 写入 `mmy0wf1u00bc6594f` | DSH `/recall` **top1 命中，score 0.6242**，无需重启 |
| 5 | DSH → WorkBuddy | DSH `/remember` 写入 `mmy0w45fde81d86ac`，**同一个已加载的 WorkBuddy MCP 进程** 2 秒后 `recall` | **top1 命中，score 0.6**，证明 `watchExternalWrites` 增量吸收生效；随后 `/forget` 清理该自检节点 |
| 6 | 双向 | 写入维护约定 `mmy0wj19t249d4aba`（`importance=0.8`） | WorkBuddy `recall` 与 DSH `/recall` 均可召回 |

结论：**两端同库、双向写入实时可见，关闭 `NEBULA_WATCH_EXTERNAL_WRITES` 则退化为「谁要看新内容谁重启」。**

---

## 四、边界与维护约定

这几条不是缺陷，是本地 JSONL 共享库的设计边界；已把约定写成一条 `importance=0.8` 的 `fact` 存进共享库，供两端 Agent 召回遵守：

1. **单机单人，不是多人多机**：同一台机器上 DSH / WorkBuddy / Claude 等多个客户端共库支持；多人多机不具备鉴权与冲突合并，**禁止把 `memory-nebula-data` 放进 OneDrive / Syncthing 等同步盘**。
2. **并发追加安全，但 compact 只由一方做**：`O_APPEND` 写行原子，实测 3 进程 × 60 条并发写不丢行；开着 `watchExternalWrites` 时，文件变短（被压实）会全量重载，薄索引按字节数+行数双校验，不会读错行。**约定：compact 只由常驻的 DSH 侧执行，WorkBuddy 侧不主动调用 `compact`**；手动压实时先确认另一方空闲。
3. **namespace 留作扩容手段**：库超过 5 万条、召回延迟明显上升时，再按项目给工具传 `namespace` 分库；目前 2.4 万条无需隔离，分库反而破坏共享。
4. **其他**：本适配版未接线 `includeSuperseded`；`workbuddy.db` 用 `node:sqlite`（Node ≥ 22.5）只读打开，失败自动降级为只扫 transcript 目录。

---

## 五、冷启动慢的注意点

这是共享大库后最容易踩的体验问题，**实测数据如下**：

| 场景 | 耗时 |
|---|---:|
| WorkBuddy 首次冷启 MCP（`MCP-Lifecycle probe` / `connectMs`） | **10,740 ms / 10,455 ms**（成功，未超时） |
| WorkBuddy 进程复用下的 MCP 重启 | **782 ms** |
| 独立冷启动 `mcp-server.mjs`（热文件缓存，连续 3 次） | `initialize` ≈ 5.0 s；首次 `recall` ≈ 5.4 s |
| 引擎内部拆解 | `_loadThinIndex` 1.48 s（JSON.parse 21.9 MB 薄索引）+ `_applyThinIndex` 2.86 s（重建倒排/图内存结构）≈ 4.4 s |
| 首次 `recall` / 后续 `recall` | ~325 ms / ~10 ms |

**注意点**：

- **不要给 MCP 启动设置过短的超时**：首次冷启需 10s 以上（冷盘 I/O + 薄索引解析 + 建索引，Windows 下还叠加 Defender 扫描），客户端超时建议 ≥ 15s；若用 `npx` 且首次拉包，还要另计网络耗时。
- **固定用本地绝对路径启动**可省掉 npx 冷启动开销，并规避上文 `spawn npx ENOENT`。
- **可选预热**：`scripts/prewarm.mjs` 只读地把 `index.thin.json` / `nodes.jsonl` / `edges.jsonl`（约 42 MB）读一遍以预热 OS 文件缓存，可直接运行：

```bash
NEBULA_DATA_DIR="C:\\Users\\<you>\\.dsh\\memory-nebula-data" node scripts/prewarm.mjs
```

  也可挂到登录时自动执行，把冷盘多出的约 5s I/O 开销压下去；**引擎侧 4.4s 的解析与建索引是固有的**，不随预热消失。
- **不建议为提速改后端**：README 已说明 SQLite 后端不承诺性能提升，且不能与现有 `nodes.jsonl` 混跑；也不建议改成代理 DSH HTTP 面板的薄 MCP（会丢 `namespace` / `import_workbuddy` 等能力并强依赖面板常驻）。
- **`close()` 的 sleepCycle**：直接实例化引擎并调用 `close()` 时可能触发一次约 13s 的 `sleepCycle`（衰减/保洁）；WorkBuddy 的 MCP 控制器重启时直接结束子进程，不会因此阻塞（实测 782ms）。

---

## 六、复现清单

```bash
# 1. 确认两端指向同一目录、watch 已开
node <repo>\handshake.mjs --query "用户偏好"

# 2. 验证 WorkBuddy 写入 → DSH 可见（拿到 id 后查面板）
#    MCP: remember(...)
curl -s -G http://127.0.0.1:8898/recall --data-urlencode "q=<刚写入的关键词>" --data-urlencode "limit=2"

# 3. 验证 DSH 写入 → WorkBuddy 同进程可见
curl -s -X POST http://127.0.0.1:8898/remember -H "content-type: application/json" -d '{"text":"<自检文本>","kind":"note"}'
#    在已启动的 WorkBuddy MCP 进程内 recall 同一文本，命中后按 id forget 清理

# 4. 查看共享库统计
curl -s http://127.0.0.1:8898/healthz | head -c 400
```

---

## 七、Step 4 A/B 复评：scope/agentId 分区约定（2026-12-27）

> 完整报告：[agent-memory/docs/Step4-共享分区AB评测-2026-12-27.md](https://github.com/yb-zhai/agent-memory/blob/main/docs/Step4-共享分区AB评测-2026-12-27.md)

- **结论：按方案判据通过，分区约定确认保留。** 新约定：调试过程 / 临时结论 / 随手记写 `kind=note`/`episode` + `scope=private` + 本端 `agentId`；用户画像 / 已验证稳定事实保持 `shared`；召回带 `agentId`。
- **固定 10 题 × 3 遍 × A/B**：A 旧约定（DSH 新写调试笔记落 shared）完成 **0/30**、跨端陈旧误引用 **30/30**；B 新约定（DSH 新写调试笔记 `private/dsh`，WorkBuddy 笔记 `private/workbuddy`）完成 **30/30**、误引用 **0/30**。
- 其他指标：平均工具轮数 A 2.47 → B 2.30；平均召回上下文字符 A 863.6 → B 108.2（约 −87.5%）；估算召回 token A 416.1 → B 46.4（粗估）；B 30/30 次随手记都按约定落 private；首次召回含旧值笔记 A 30/30 → B 0/30。
- 方法要点：**不迁移存量**——30 条 DSH 笔记是评测期通过真实 DSH 插件工具 `memory_remember` **新写**的过程笔记（A 旧约定自然 shared，B 新约定自然 private/dsh）；先写基线当前笔记、后写 DSH 新笔记；真实库存量 shared note/episode 未动、不在本评测覆盖范围。
- 标注：确定性初标与独立语义标注 60/60 一致（AI 语义标注，非外部真人；原始答案可逐条抽查）。
- 边界：虚构任务、单模型、30 样本/臂的合成压力评测；A 的 0% 不代表真实故障率。Step 5（冲突信任度）维持暂缓，`conflict.cjs` / `store.cjs` 未改。
- 记忆库已记录（shared fact，`memory_recall` 不带 agentId 可命中）：`mmy4qflaq5defc524`（复评结论）、`mmy5cq3gx91f56de1`（项目文档索引，指向 agent-memory 的 Step4 文档）；执行报告变更记录见 plan 工作区 `nebula-memory-shared-report.md` §11。记录提交：`agent-memory` `d980886`、`nebula-workbuddy` `4486c11`。
- **Step 5 评审（2026-12-27）**：维持暂缓正确，触发条件不满足——A 组失败是跨端共享污染，B 已用 `scope`/`agentId` 在召回层阻断。Watch items：① 存量盲区（21,539 条 shared note/episode 与未来新 fact 同 scope 冲突仍走 `conflict.cjs` 的「新胜旧」；建议以 `explain_recall` 显示「冲突取代 + 被取代方来源质量高」作为 Step 5 实际激活信号）；② 答题臂单边（DSH 只写不答，下轮观测可补）。未改代码/引擎/数据。记录提交：`agent-memory` `d7b3649`、`nebula-workbuddy` `2e5aeed`。
