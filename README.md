# dsh-session-purge

**归档不是删除。**

DSH 自带的「归档」只是把会话从侧栏藏起来：聊天记录还躺在 `~/.dsh/sessions`，投影缓存还在，工作区记账还在，这次会话写出来的脚本、日志、生成文件也原封不动留在硬盘上。聊得越多、跑得越久，这个目录越肥；真到要清的时候，手动删目录又怕删错。

`dsh-session-purge` 把「真正删干净」做成侧栏右键菜单里的一项：**删除对话与本次工作产生的文件**。会话目录、投影缓存、工作区引用、归档与置顶记录一起清；本次会话产出的文件列成清单，勾哪个删哪个，不勾就一个不动。

- **嫌聊天记录占地方、不想留痕**：删会话就连根清，不在归档里留占位。
- **嫌 AI 生成的一堆临时文件脏手**：清单逐条勾选，工作目录外默认不碰。
- **嫌手动 `rm -rf` 提心吊胆**：`sessionId` 只认 UUID，路径必须命中清单，目录目标与 junction / symlink 逃逸直接拒。
- **怕删到正在跑的会话**：先做归档活动检查，运行中直接 409 中止，零删盘。
- **0.4.0 连子代理与侧会话一起清**：优先走官方 `deleteSession`，根会话、子代理、侧会话、header 索引、工作区记账一次带走。

## 归档 vs 彻底删除

| 项目 | DSH 自带归档 | dsh-session-purge |
| :--- | :--- | :--- |
| 侧栏显示 | 隐藏 | 移除 |
| 会话目录与聊天日志 | 原样保留 | 删除 |
| 投影缓存 | 保留 | 删除 |
| 工作区 / 归档 / 置顶引用 | 保留 | 清理 |
| 本次会话产出的文件 | 保留 | 按清单逐条勾选删除 |
| 子代理 / 侧会话 | 保留 | 0.4.0 随官方 `deleteSession` 一起删除 |

适配版本：**DSH 0.3.0-rc.5 至 0.4.0-rc.2**（`engines.dsh: >=0.3.0-rc.5 <0.5.0`）。

在 `0.4.0-rc.2` 上检测到 `workspaceRegistry.deleteSession` 时走官方永久删除路径，一次清理根会话、子代理与侧会话；旧版 DSH 回退到归档 + 手动清理流程。

---

## 特性

- **显式选择文件**：弹窗列出本次会话识别到的产物；默认只勾选根会话直接 `write`/`edit` 且确认新建的普通文件。扫描候选、子代理产物、`present` 记录与已有文件默认不勾选；全部不勾选时只清理会话。
- **会话 ID 严格校验**：只接受 `session-<uuid>` 或裸 UUID，拒绝 `.`、`..`、路径分隔符与任意非 UUID 输入；只定位 `sessions/<bucket>/<id>` 的直接子目录，符号链接目录直接拒绝。
- **路径白名单校验**：删除请求里的每个路径必须命中会话产物清单；目录目标一律拒绝，只删除普通文件；工作目录外文件需显式允许；工作目录内文件逐个校验父目录真实路径，阻断 junction / symlink 逃逸；请求省略 `paths` 时删除 0 个工作文件。
- **走 Host 官方服务**：`0.4.0-rc.2` 起优先调用 `workspaceRegistry.deleteSession(id)`，由官方处理会话历史、子代理与侧会话、header 索引、工作区/归档/置顶引用；旧版 DSH 回退到 `archiveSession` + `unpinSession` + `detachSession` + `unarchiveSession`。投影缓存统一通过 `storageDomain` 的 `session_projcache` 表删除，不再直接改 `workspace.json`。
- **打开中的会话也能删**：客户端把 `uiWorkspace` 写进 `exports.inject`，在调用 Host 前用 `uiWorkspace.archiveSession(id)` 归档并清空主视图；等客户端工作区快照收到归档态（最多 1500ms），再等 `sessions.retainInfo(id).referenceCount` 归零（最多 2000ms）释放引用。Host 侧在活动检查通过后、调用 `deleteSession` 前优先调用 AgentLoop 的 live teardown 闭包（`agents.list()` 与 `liveAgents` 同序映射），完整执行 cancel → scope dispose → data.close → detach，释放写入句柄；映射不可用时回退 `agent.scope.dispose()` / `agent.ctx.fiber.dispose()`。Host 仍返回 `session-open` 时客户端自动重试 6 次（间隔 300ms）。最终失败且归档由本插件发起时自动 `unarchiveSession` 恢复，并在弹窗附上当前窗口剩余的引用来源。另一个 DSH 进程占用写锁时仍显示「会话还开着」并提示关闭占用它的窗口。
- **运行中会话保护**：0.4.0 先做非破坏性活动检查 `waterfall("workspace/session-activity")`，会话仍在运行时直接 409 中止，不写归档、不删盘；旧版 DSH 与活动检查不可用时回退 `archiveSession(id)`（不带 `stopActivity`），运行中抛 `workspace/session-active`，失败回滚归档。
- **多会话投影缓存清理**：官方 `deleteSession` 返回的根会话与子会话/侧会话 id 逐个清理投影缓存，报告 `projcache.items` 记录每一条结果。
- **多帧 zstd 解析**：按 zstd 帧结构遍历帧边界，逐帧解压；尾部截断帧、坏帧、坏 JSON 行都会进入 `warnings`，不静默丢弃。
- **直接工具识别**：覆盖 `write` / `edit` / `apply_patch`（Add / Update / Move to）/ `present`，只收录有成功 `tool/result` 的调用；`Delete File` 与失败调用不计入；fork/seed 日志的继承前缀在 `session/end-seed { inherited: true }` 之前的事件不计入本会话产物。
- **子代理产物合并**：递归读取 `parentSession` 指向当前会话、`origin` 为 `subagent` 或 `side` 的后代会话日志，把其中的直接文件工具产物合并进清单并标注来源子会话。
- **命令/MCP 候选扫描**：检测到 `pwsh` / `bash` / `cua_run_code` / `mcp__*` / 子代理调用时，扫描工作目录中创建时间晚于会话开始（10 秒容差）的普通文件，作为待人工确认的候选；`created="unknown"`、`defaultSelected=false`，不参与默认勾选与批量全选。扫描上限 20000 项 / 5000 个文件，达到上限写入 `notices`。
- **已有文件保护**：只有文件创建时间晚于会话 `createdAt` 才视为新建；创建时间不可用、`present` 记录、`edit` 修改已有文件均不默认勾选。用户显式勾选后仍可删除。
- **不递归删目录**：工作文件只按普通文件逐个 unlink，不递归删除目录，不自动回收空目录；避免越过用户勾选清单带走目录内其他文件。
- **真实状态报告**：只有会话目录已删除、工作区状态已更新、投影缓存已清理、文件无失败、解析无告警时 `ok` 才为 `true`；部分失败返回 `ok: false, partial: true` 并列出未完成项。
- **HTTP 防护**：仅回环直连、校验 `Host`、拒绝转发头、校验 `Origin` / `Sec-Fetch-Site`、POST 要求 `Content-Type: application/json` 与自定义头 `X-DSH-Session-Purge: 1`。
- **可访问弹窗**：`role="dialog"`、`aria-modal`、焦点陷阱、`Escape` 关闭、打开后自动聚焦。

---

## 安装

克隆仓库后，在 DSH 的插件管理页选择本地路径安装，或使用官方 CLI：

```powershell
git clone https://github.com/jarui555/dsh-session-purge.git
dsh plugin --profile desktop add link:<仓库绝对路径>
```

安装后重启 DSH。插件目录内的 `cordis.patch.yml` 会把插件挂载进 profile；`dsh.client` 声明客户端入口为 `./client.js`。

---

## 使用

1. 侧栏会话行悬停，点行尾 `…`。
2. 选择红色菜单项 **「删除对话与本次工作产生的文件」**。
3. 弹窗中确认：
   - **删除会话记录**（必选）：会话目录 + 投影缓存 + 工作区引用。
   - **删除本次工作产生的文件**（可选）：逐条勾选；工作目录外的文件默认不勾选，需显式允许。
   - **全选**：显式选中所有可删除的普通文件（含命令扫描候选、已有文件与工作目录外文件）；默认安全勾选不变，工作目录外文件仍需再勾选「允许删除工作目录之外的文件」。
4. 点「确认删除」。Host 端按顺序执行，完成后刷新会话列表并显示逐项结果。

---

## 删除顺序

### DSH 0.4.0-rc.2 及以上（检测到 `deleteSession`）

客户端准备：

- 通过声明式注入的 `uiWorkspace` 调用 `archiveSession(id)`：目标为当前主视图时清空选择并释放 `mainView` 引用；归档态同时让 `recentViews` 放弃该会话。
- 先等 `workspaces.list.getSnapshot().archivedSessionIds` 收到该 id（最多 1500ms），再轮询 `sessions.retainInfo(id).getSnapshot().referenceCount` 直到归零（最多 2000ms），让当前窗口的写句柄先释放。
- Host 返回 `session-open` 时自动重试，最多 6 次、每次间隔 300ms。
- 最终删除失败且归档由本插件发起时，调用 `unarchiveSession(id)` 回滚归档并刷新列表。

Host 执行：

```text
① 非破坏性活动检查 waterfall("workspace/session-activity", { sessionId: id })
   会话仍在运行时直接 409 session-active，不写归档、不删盘
   检查接口不可用时回退 workspaceRegistry.archiveSession(id)，失败时回滚归档
② 释放本进程仍存活的根 Agent：优先调用 AgentLoop live teardown 闭包，回退 scope/fiber dispose，关闭写入句柄（活动检查通过后才执行）
③ workspaceRegistry.deleteSession(id)
   官方删除根会话、子代理与侧会话、header 索引、工作区/归档/置顶引用
   返回已删除 id 列表（根会话在前）
   会话仍被当前窗口或其它进程打开时抛 SessionAlreadyOwnedError → session-open 409，零删盘
   释放超时 → session-busy 409；存储层失败 → delete-failed 500，根会话保留
④ 复核根会话目录已消失，复核工作区无残留引用
⑤ 删除勾选的普通文件：逐个核对预览身份后 unlink；目录不递归删除，父目录不自动回收
⑥ 对返回的每个 id 调 storageDomain.get("session_projcache").table("sessions").delete(id)
⑦ sessions.refresh() 刷新客户端列表
```

### 旧版 DSH（没有 `deleteSession`）

```text
① workspaceRegistry.archiveSession(id)
② 删除 session 目录，并复核目录已消失
③ 会话目录确认消失后，仅删除勾选的根会话普通文件（子会话产物保留）
④ workspaceRegistry.unpinSession(id)
   遍历 workspaceRegistry.list()，对包含该会话的工作区调用 detachSession(id)
   workspaceRegistry.unarchiveSession(id)
⑤ storageDomain.get("session_projcache").table("sessions").delete(id)
⑥ sessions.refresh() 刷新客户端列表
```

旧版第 ② 步失败时会尝试 `unarchiveSession` 回滚归档，并把报告标为失败；工作文件尚未删除。投影缓存优先经 `storageDomain` 删除内存与磁盘记录；domain 未打开时回退到文件删除。

---

## 清理范围

```text
~/.dsh/sessions/<编码后的 cwd>/session-<id>/     根会话目录（0.4.0 官方删除还会清理子代理/侧会话目录）
~/.dsh/storages/session_projcache/sessions/<id>.json   根会话与已删除子会话的投影缓存
workspaceRegistry 的 sessionIds / archivedSessionIds / pinnedSessionIds
```

### 产物识别来源

根会话日志 `session.v4.jsonl.zstd` 里的 `tool/call` 事件：

| 工具名 | 识别内容 |
| :--- | :--- |
| `write` / `write_file` / `create_file` / `new_file` / `create` | 写入目标 |
| `edit` / `edit_file` / `multiedit` / `str_replace` / `replace` / `insert` | 修改目标 |
| `apply_patch` / `patch` | `*** Add File:`、`*** Update File:`、`*** Delete File:`、`*** Move to:` |
| `present` / `present_files` / `deliverables` | `files[]` 中的每个路径 |

同一路径只保留最早一次动作，并标注「新建/覆盖 · 修改 · 交付」。工具结果 `isError: true` 或带 `error` 字段的调用不计入产物。

补充来源：

| 来源 | 识别方式 | 标记 |
| :--- | :--- | :--- |
| 子代理 / 侧会话 | 读取 `parentSession` 链上 `origin` 为 `subagent` / `side` 的子会话日志，合并直接文件工具产物 | `source=subagent`，`sessionId` 为子会话 id |
| 命令 / MCP / `cua_run_code` 候选 | 出现这类调用时扫描 cwd，把创建时间晚于会话开始（10 秒容差）的普通文件列为待确认候选 | `action=scan`、`source=scan`、`created="unknown"`、`defaultSelected=false` |

**清单边界**：

- 命令写到工作目录之外的文件不会被扫描；子代理在 cwd 之外用命令写出的文件也不在清单内。
- 扫描排除 `.git`、`node_modules`、`.venv`、`venv`、`__pycache__`、`.cache`、`.dsh`。
- 修改已有文件（`created=false`）与扫描候选默认不勾选；删除已有文件会移除原文件，不会恢复会话前内容。
- 已不存在的文件记为跳过；符号链接与目录不进入可删除集合。
- 预览身份随勾选路径提交，服务端与执行前逐个比对；文件被替换、大小或修改时间变化时返回 `file-changed`（409）并保留文件。

---

## 报告字段

`POST /dsh-session-purge/api/purge` 返回：

| 字段 | 说明 |
| :--- | :--- |
| `ok` | 全部成功且无告警才为 `true` |
| `partial` | 会话目录已删除，但文件、工作区或投影缓存存在未完成项 |
| `code` / `error` | 失败时的机器码与说明 |
| `files` | `removed` / `failed` / `skipped` / `dirsRemoved` 四个列表 |
| `sessionDir` | 会话目录清理状态 |
| `projcache` | 投影缓存清理状态；`items[]` 记录每个 id 的 `status` / `removed` / `path` / `error` |
| `workspace` | `mode`（`deleteSession` 或 `archive-manual`）、`status`、`deleted[]`、`descendants`、归档/detach/取消置顶/取消归档与回滚状态 |
| `warnings` / `errors` | 日志解析告警与执行错误 |
| `notices` | 命令/MCP/子代理扫描范围与上限提示，不计入失败 |

客户端只在 `report.ok === true` 时显示绿色「已删除」；`partial` 显示橙色「部分完成」并列出未完成项。

### 错误码

| `code` | HTTP | 含义 |
| :--- | :--- | :--- |
| `invalid-session-id` | 400 | 会话 ID 不是合法 UUID 形式 |
| `invalid-paths` | 400 | `paths` 类型错误、未命中产物清单、包含目录或未允许的外部路径 |
| `file-changed` | 409 | 文件在预览后被替换、修改或大小变化，身份与勾选时不一致；文件保留 |
| `session-missing` | 404 | 会话目录不存在 |
| `log-missing` | 404 | 会话日志缺失 |
| `log-unreadable` | 422 | 日志超过 512 MiB、zstd 帧损坏或读取失败 |
| `session-active` | 409 | 会话仍在运行，活动检查或归档检查拒绝；零删盘 |
| `session-open` | 409 | 会话仍被当前窗口的打开标签页或另一个 DSH 进程持有写入句柄；关闭会话标签页或占用它的窗口后重试 |
| `session-busy` | 409 | `deleteSession` 停止会话后，写入锁在等待窗口内没有释放；零删盘 |
| `delete-origin` | 409 | 目标是子代理或侧会话，需到主会话执行删除 |
| `delete-unsupported` | 501 | 当前会话存储后端不支持永久删除 |
| `delete-failed` | 500 | `deleteSession` 存储层失败或未确认删除根会话；部分会话可能已清理，工作文件保留，需刷新列表核对 |
| `workspace-service-missing` | 503 | Host 未提供 `workspaceRegistry` |
| `archive-failed` / `archive-unavailable` | 500 | 归档失败或归档接口不可用 |
| `partial` | 200 | 会话目录已删除，但文件、工作区或投影缓存存在未完成项 |

---

## HTTP 接口

| 方法 | 路径 | 说明 |
| :--- | :--- | :--- |
| `GET` | `/dsh-session-purge/api/ping` | 存活探测，只返回 `{ ok, plugin, api }` |
| `GET` | `/dsh-session-purge/api/preview?sessionId=<id>` | 只读预览：会话信息、产物清单、告警 |
| `POST` | `/dsh-session-purge/api/purge` | 执行清理 |

POST 请求头要求：`Content-Type: application/json`、`X-DSH-Session-Purge: 1`。请求体：

```json
{
  "sessionId": "session-xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx",
  "deleteFiles": true,
  "allowOutside": false,
  "paths": ["D:\\work\\project\\out.txt"]
}
```

`paths` 省略表示删除清单内全部可删除文件；`paths: []` 表示删除 0 个文件。

---

## 安全边界

| 场景 | 行为 |
| :--- | :--- |
| `sessionId` 为 `.`、`..`、带路径分隔符、非 UUID | 400，零删除 |
| 会话目录是符号链接或 junction | 拒绝定位 |
| `deleteFiles: true, paths: []` | 删除 0 个文件 |
| `paths` 含清单外路径 | 400，零删除 |
| 目标是目录 | 拒绝删除 |
| 工作目录内文件的父目录经 junction / symlink 指向外部 | 删除失败，文件保留，报告 `partial` |
| 工作目录外文件且未允许 | 拒绝；缺省清单跳过该文件 |
| 会话仍在运行 | 409，零删盘 |
| 非回环直连、带转发头、`Host` 非本机 | 403 |
| POST 缺少 `Content-Type: application/json` | 415 |
| POST 缺少 `X-DSH-Session-Purge: 1` | 403 |
| `Origin` 与 `Host` 不一致 | 403 |
| `Sec-Fetch-Site` 为 `cross-site` | 403 |

---

## 自检与测试

需要 Node.js 24（使用 `zlib.zstdDecompressSync`）。

```bash
node --check index.js
node --check client.js
node test/regression-test.mjs
```

隔离回归测试使用临时 `DSH_HOME`，不会触碰真实会话。当前覆盖 **42 项**：非法会话 ID、目标目录定位、空 `paths`、缺省 `paths` 删除 0 个文件、清单外路径、外部路径开关、目录目标、junction 逃逸、活动会话中止、旧版工作区与投影缓存服务调用、`apply_patch` 与失败工具结果、多帧 zstd 与截断尾帧、投影缓存失败、工作区 detach 失败、HTTP 防护头、默认跳过外部文件、缺失工作区服务、目录删除失败保留工作文件并回滚归档、日志缺失与目录缺失区分，0.4.0 的 12 项：`deleteSession` 清理根会话与子会话、失败回滚且零删文件、释放超时返回 409 并回滚、活动会话不调用 `deleteSession`、未确认删除根会话判失败、子会话投影缓存失败转 `partial`、活动检查通过时不写归档、活动检查拒绝运行中会话、写入句柄占用映射 `session-open` 并给出中文指引、活动检查异常回退归档检查、存储后端不支持返回 501、插件版本号与 `package.json` 一致，产物与边界 11 项：命令扫描仅列普通文件候选且默认不勾选、修改已有文件默认不删除、显式勾选后删除已有文件、子代理会话产物合并、预览身份变化返回 409 并保留文件、归档 unknown 异常中止且不降级手动删除、fork/seed 继承前缀过滤、跨 bucket 子会话发现、旧版子会话产物保留、Host 释放 live Agent scope 后官方删除、Host 优先调用 AgentLoop live teardown 闭包释放写句柄。

宿主端是否装载：

```bash
cat ~/.dsh/dsh-session-purge/loaded.json
```

客户端是否装载，在 DevTools 中查看：

```js
window.__DSH_SESSION_PURGE__
// { applied: true, steps: ["menu:ok","overlay:ok"], canArchive: true, canDeleteSession: true, canRefreshList: true, hasContextMenus: true }
```

---

## 项目结构

| 文件 | 作用 |
| :--- | :--- |
| `index.js` | Host 端 Cordis 插件：注册 `/dsh-session-purge/api`（`ping` / `preview` / `purge`），日志解析、产物识别、校验、清理与报告 |
| `client.js` | 客户端插件：`ctx.contextMenus.register({ target: "session" })` + `shell.overlay` 弹窗 |
| `cordis.patch.yml` | bundle 挂载声明 |
| `package.json` | `dsh.bundle.patch` 与 `dsh.client` 双声明、`engines.dsh` |
| `test/regression-test.mjs` | 隔离回归测试 |

---

## 已知限制

- 一次清理一个会话，没有批量操作。
- 产物文件清单只覆盖根会话日志中可识别的工具调用；shell 重定向、MCP 与子代理/侧会话产生的文件不纳入。0.4.0 下子代理与侧会话的目录、投影缓存会随官方 `deleteSession` 一起清理，但它们的产物文件不在勾选清单内。
- 旧版 DSH 没有 `deleteSession`，只清理根会话目录与工作区引用，子代理与侧会话不随同删除。
- 会话日志上限 512 MiB；超过上限时显式报错，不静默丢弃。
- 日志尾部损坏帧与坏 JSON 行会在 `warnings` 中显示，并使清理报告转为 `partial`。
- 归档失败时客户端保留弹窗并展示原因；会话目录缺失时提供「从侧栏移除这一行」，归档接口失败会显示具体错误。

---

## License

[MIT](./LICENSE)
