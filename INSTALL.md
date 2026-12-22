# 装到其他 DSH 上

三种方式，按推荐顺序。任选其一即可。

---

## 方式一：插件设置里添加本地目录（最快，单机使用）

适合：你自己的另一台电脑、同机另一个 DSH 实例。

1. 把整个 `dsh-session-folders` 文件夹复制过去（放哪都行，不要放进 `.dsh` 目录内部）
2. 打开 DSH → **设置 → 插件**
3. 点击 **添加插件 / Add plugin**，选择刚复制的 `dsh-session-folders` 文件夹
4. 插件列表里出现「会话文件夹」即成功
5. **重启 DSH**（首次安装后建议重启，让 Host 与 Client 两侧都完成加载）

验证：新建一个会话并发送一条消息，工作区根目录应出现 `会话-<标题>` 文件夹，会话的工作目录在该文件夹内，系统提示中声明只能在该文件夹内写入。默认不改会话权限；只有显式设置 `enforceWorkspaceWrite: true` 后，才会把 `danger-full-access` 收紧为 `workspace-write`（只读会话保持只读）。

---

## 方式二：打包成 tgz，通过文件安装

适合：发给别人，或跨网络传输。目录结构能完整保留。

在一台装有 Node 的机器上，进入 `dsh-session-folders` 的**上一级**目录执行：

```bash
npm pack ./dsh-session-folders
```

得到 `dsh-session-folders-1.0.6.tgz`。对方收到后：

```bash
dsh plugin --profile <profile名> add ./dsh-session-folders-1.0.6.tgz
```

然后重启 DSH。

> `npm pack` 会依据 `package.json` 里的 `files` 字段打包，只包含运行时必需文件（不含 `test/`）。这是期望行为。

---

## 方式三：放进 npm 私有仓库或 GitHub

适合：团队内长期分发与版本管理。

1. 把 `package.json` 里的 `"private": true` 改为 `false`
2. 发布到你们的私有 registry，或推到一个 Git 仓库

```bash
# npm 私有源
npm publish --registry https://<你们的registry>

# 或直接用 git 地址安装
dsh plugin --profile <profile名> add github:<用户名>/<仓库名>
```

别人安装：

```bash
dsh plugin --profile <profile名> add dsh-session-folders
```

---

## 对方机器上的前置条件

| 条件 | 说明 |
|---|---|
| DSH 版本 | `>= 0.2.2-rc.1`（含 0.3.x），已在 `package.json` 的 `engines.dsh` 中声明 |
| 操作系统 | Windows / macOS / Linux 均可。代码只用 Node 内置模块（`fs/promises`、`path`、`os`），无原生依赖 |
| Node | DSH 自带的即可，无需另装 |
| 其他插件 | **不需要**。早期版本依赖 archive-manager，现已移除该依赖 |

---

## 安装后的默认行为

- 新建会话 → 在该会话所属工作区根目录下创建 `会话-<标题>`
- 会话第一次真正执行时 → 工作目录切入该文件夹（即使原来在其它目录也会迁入）；默认保留 DSH 为会话记录的权限，不会自动收紧。需要硬限制时再把 `enforceWorkspaceWrite` 设为 `true`，它会将 `danger-full-access` 收紧为 `workspace-write`，只读会话保持只读
- 之后的每一步 → 系统提示持续要求本会话生成、下载、复制、导出、解压、转换以及临时文件都保存在该文件夹内
- 上传的图片/文件 → 另存一份到文件夹内的 `上传文件/`
- 右键会话 → 「删除会话与文件夹…」→ 二次确认后一并删除

**注意**：右键菜单里的删除是**永久删除**，不走回收站，删除前请确认。

文件限制由系统提示规则与可选的 DSH 文件策略组成。默认只启用提示规则；开启 `enforceWorkspaceWrite` 后才增加 DSH 的硬限制（`workspace-write`）。DSH 的 `workspace-write` 仍可能允许平台临时区，忽略工作目录、直接写固定外部路径的程序无法被插件绝对禁止，因此提示规则也要求把临时文件放进会话文件夹。子代理不建自己的文件夹，但共享母会话的文件夹和限制。

---

## 可调配置

在 **设置 → 插件** 里找到「会话文件夹」，或直接改该插件行的 `config`：

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `folderPrefix` | `会话-` | 文件夹名前缀 |
| `moveWorkingDirectory` | `true` | 是否把工作目录切进文件夹 |
| `collectUploads` | `true` | 是否收纳上传文件 |
| `deleteFolderWithSession` | `true` | 删除会话时是否连带删文件夹 |
| `maxRenames` | `20` | 随标题改名的次数上限 |
| `enforceWorkspaceWrite` | `false` | 显式开启后，工作目录进入会话文件夹后把 `danger-full-access` 收紧为 `workspace-write`；不会放宽只读会话 |

`moveWorkingDirectory: false` 会同时关闭目录迁移、文件策略收紧和文件归位提示，只保留建文件夹与上传文件收纳。`enforceWorkspaceWrite` 默认关闭；显式设为 `true` 才会追加策略收紧，目录迁移与提示规则仍生效。事后关闭它不会把已收紧的会话放宽。

---

## 排错

| 现象 | 检查 |
|---|---|
| 插件列表里看不到 | 确认选的是 `dsh-session-folders` 文件夹本身，不是它的上级目录；`package.json` 必须在该文件夹根下 |
| 装了但没建文件夹 | 重启 DSH；确认会话所在工作区已登记；子代理会话不建文件夹（设计如此） |
| 右键没有「删除会话与文件夹…」 | 需要重启 DSH 让 Client 半加载；确认插件处于启用状态 |
| 文件没有落在会话文件夹内 | 确认插件已升级到 1.0.6 并重启 DSH，该会话在重启后至少执行过一步；确认 `moveWorkingDirectory` 为 `true`；需要硬限制时再确认 `enforceWorkspaceWrite` 已显式设为 `true`（默认关闭），会话不是只读；检查插件日志中的目录切换或策略收紧失败警告。DSH 的 `workspace-write` 仍可能允许平台临时区，某些程序也可能忽略工作目录直接写固定路径，提示规则只能约束模型而不拦截程序 |
| 新会话权限自动变成 `workspace-write` | 1.0.5 默认在每一步把 `danger-full-access` 收紧，1.0.6 已改为默认关闭 `enforceWorkspaceWrite`，也只在你显式开启后才收紧。升级后需重启 DSH；已经收紧过的会话不会被新版自动放宽，请在 DSH 里把该会话权限改回去 |
| 改了代码但没生效 | **必须重启 DSH**。DSH 用原生 ESM `import()`，模块缓存不重启清不掉；禁用/启用或重装都无效 |
| 右键删除提示「接口返回了非 JSON 响应（400）」 | 这是 1.0.0 的已知缺陷，1.0.1 已修复。原因是插件重载时旧路由未被释放，新路由注册失败（Web server 对重复路径直接抛错），于是一个坏掉的旧 handler 一直占着路径。1.0.1 会在注册前主动接管同路径，重载不再残留。升级后需重启 DSH |
| 右键删除提示「接口返回了非 JSON 响应（404）」 | 1.0.2 在 DSH 0.3 上有两处不兼容，1.0.3 已修复：一是三条路由在插件激活时只读取一次 `webServer`，若当时该服务尚未就绪就永远不会注册，`/api` 回退会返回纯文本 `not found`（404）；二是路由未声明 `auth: 'required'`，仍调用 0.3 已移除的 `connection.requestRejection`。1.0.3 改为等 `webServer` 就绪后再注册，并迁移到 `auth: 'required'` + owner Peer 准入。升级后需重启 DSH |
| 右键删除提示「找不到该会话的日志文件」 | 1.0.4 已修复。DSH 0.3 新建的会话可能暂时只在内存中（尚未落盘），插件现在会先 flush 让它落盘再删除；如果日志此前已经被删掉、只剩工作区里的残留列表行，则不再报错，而是把该行从工作区成员中移除，并删除插件管理的文件夹。升级后需重启 DSH |

---

## 想自己再改的话

```
dsh-session-folders/
├── package.json          插件清单（bundle 声明 + client 声明）
├── cordis.patch.yml      插入 Host 与 Client 两条行
├── index.js              Host 半：建文件夹、切目录、收紧文件策略、提示规则、收纳上传、删除联动
├── client.js             Client 半：右键菜单项 + 确认弹窗
├── locale/{zh,en}.json   插件标题、描述、详情页指针
├── docs/                 详情页配图
└── test/                 6 个测试套件，共 99 项断言
```

跑测试（需要 Node 24+）：

```bash
cd dsh-session-folders
node test/folder-lifecycle.test.mjs    # 28 项：建/改名/收纳/子代理排除/删除联动
node test/delete-e2e.test.mjs          # 28 项：端到端删除、误删防护、运行中拒绝、残留行与待落盘会话
node test/status-route.test.mjs        # 1 项：未鉴权请求被拒
node test/route-auth.test.mjs          # 5 项：owner Peer 准入、非 owner 拒绝
node test/routes-deferred.test.mjs     # 10 项：webServer 就绪后再注册路由
node test/containment.test.mjs         # 27 项：目录迁入、文件策略收紧、只读保护、子代理共享、提示规则
```
