# 七秒之外（dsh-beyond7s-memory-plugin）

> ⚠️ **项目状态：公开测试版（v0.7.2），没有稳定版**
>
> 接口、配置项、数据格式与面板行为都可能随版本变化。目前已在 DSH `0.3.0-rc.5` 上完成启动与测试验证（兼容声明 `>=0.2.1-rc.5`，历史验证过 `0.3.0-rc.2`）并使用 Node.js 24；**不代表其他 DSH 版本、Node 版本或环境可用**。请勿直接用于生产或重要数据，试用前先备份 `memory/`。

**七秒之外**（英文名 **Beyond 7s Memory**，包名 `dsh-beyond7s-memory-plugin`）是给 DeepSeek Harness（DSH）用的本地长期记忆插件：把跨会话看到的内容整理成记忆卡，需要时检索并注入上下文；另带「自我区」，用助手自己的回复写日记、做梦和回顾，并把稳定内容整页写成四段自我。

当前版本：**v0.7.2**。

代码仓库：<https://github.com/dustonight/dsh-beyond7s-memory-plugin>（公开测试版；记忆数据不入库）。

交流群：QQ 群「7s+」，群号 **1014991712**。安装、使用和公开测试反馈都可以在群里聊。

## 功能

- **记忆**：候选采集 → 卡片 → 检索注入；支持 L2/L3 分层、关系记忆、待确认候选与分诊。
- **候选管理**：分诊、自动转正（默认关、日上限、可预演）、低优先/已忽略可恢复；任务书与元信息碎片在写入前软忽略。
- **自我区**：日记 / 做梦 / 回顾；样本只来自助手自己的回复；用户消息以可溯源摘要供日记/做梦按需深读；回顾是四段自我唯一正式写入口。
- **画像**：五份 L2 文件，每份用整页叙述作概览，条目作依据层。
- **性格基底**：用户可写的 500 字以内方向，只进自我任务提示词，不写记忆卡、不参与检索。
- **SQLite 搜索索引**：默认 `sqlite`，只索引卡片；启动全量重建、卡片变更增量同步、手动重建，失败回退 `legacy`；FTS5 trigram + 1–2 字 LIKE 兜底。
- **面板**：记忆、待确认、画像、有冲突、暂存、自我、用量、设置。
- **数据本地**：记忆数据保存在本机 `<DSH_HOME>/memory`；插件自己不运营云端存储。后台整理/日记/观察会调用你在 DSH 中配置的模型服务（详见「数据与隐私」）。

## 环境要求

- DSH `0.3.0-rc.5` 验证通过（历史验证 `0.3.0-rc.2`）；兼容声明 `>=0.2.1-rc.5`。
- Node.js：直接使用 DSH 自带运行时。DSH CLI 当前要求 **Node.js ≥ 24.9.0**；插件本身使用 Node 24 的 `node:sqlite`，不要用 Node 18/20 手工启动。
- 无第三方运行时依赖；SQLite 索引只使用 Node 自带 `node:sqlite`。

## 安装

1. 从 GitHub Releases 下载 `dsh-beyond7s-memory-0.7.2-bundle.zip`，解压到一个**固定目录**。压缩包内已有顶层目录 `dsh-beyond7s-memory-0.7.2/`，不要直接把里面的文件平铺出来；安装后不要移动或删除该目录（DSH 的本地目录安装是链接模式）。
2. 打开 DSH 的「插件」页面，选择「添加插件」，选中解压出来的 `dsh-beyond7s-memory-0.7.2` 目录。
3. 安装完成后确认「七秒之外」出现，按需启用。
4. 新开一个会话：会话标题旁会出现「记忆开/关」按钮（用于切换本会话记忆）；要打开完整记忆面板，在对话里发送 `/memory panel` 获取面板地址，也可以从插件页状态卡查看。首次启动会在默认记忆根建空目录和 SQLite 索引，失败时自动回退 `legacy` 检索。

不需要手工改 profile 的 `cordis.patch.yml`，也不要把插件目录复制到别处。

### 校验下载文件

GitHub Release 会同时提供 `.zip` 和同名 `.zip.sha256`。先核对 SHA-256 再解压：

```powershell
# Windows
certutil -hashfile dsh-beyond7s-memory-0.7.2-bundle.zip SHA256
```

```bash
# macOS / Linux
sha256sum dsh-beyond7s-memory-0.7.2-bundle.zip
```

输出应和 Release 页 `.sha256` 文件里的值一致。

### 避免双挂与旧工作区迁移

- 只保留一个入口：bundle 或手工 profile，不要同时挂载；两者默认根相同，双挂会互相争用锁。
- 新用户的默认记忆根是 `<DSH_HOME>/memory`（Windows 通常是 `C:\Users\<用户>\.dsh\memory`）。
- 如果此前手工挂过 `plugin/index.js` 或设置过 `DSH_MEMORY_ROOT`，先停用旧入口，只保留一个实例。
- 旧工作区 `memory/` 的迁移：确认旧插件已停用 → 备份旧 `memory/` → 把旧目录内容复制到 `<DSH_HOME>/memory`（或在新插件配置 `memoryRoot` 指向旧目录）→ 启动后在面板「设置」确认记忆根并重建索引。
- 启动后看插件页状态卡的面板地址与 `/api/state` 的 `root`，确认没有同时出现两个记忆根。

## 卸载与恢复

- 卸载：在 DSH「插件」页移除「七秒之外」；**不会自动删除** `<DSH_HOME>/memory`。
- 需要保留记忆：先备份整个 `memory/`；不需要再手动删除该目录。
- 恢复：把备份的 `memory/` 放回原位置，再重新安装/启用插件。
- 升级：先备份 `memory/`，再用新 bundle 覆盖安装；升级后核对插件页版本与面板状态。
- 卸载后如果安装目录或 profile 链接有残留：只要插件页已移除，不影响重新安装；确认 DSH 已完全退出后，可手动删除残留的**插件安装目录**（不要删 `<DSH_HOME>/memory`）。该残留可能与宿主或 pnpm 的链接管理有关，报告里已记录。

## 出问题时

- 面板地址：`http://127.0.0.1:<面板端口>/dsh-memory/`（以界面提示为准）。
- 索引坏了：面板「设置」→「重建索引」；仍失败可停插件后删除 `memory/index/search.sqlite`，重启会自动重建。
- 想退回旧检索：面板「设置」→ 检索后端切 `legacy`；切回 `sqlite` 会自动重建。
- 记忆异常：先不要删 `memory/`；保留 `memory/logs/plugin.log`，用备份目录恢复，再报问题。
- 日志可能含路径和摘要，不要整份公开发布。

## 开发与测试

```bash
cd plugin
node --test test/core.test.mjs test/retrieval.test.mjs test/http.test.mjs test/commands.test.mjs
```

当前基线：**196/196**。受限环境若 `node --test` 报 `EPERM: spawn`，加 `--experimental-test-isolation=none`。

## 数据与隐私

- `memory/` 是本机的个人记忆数据，不随仓库分发，也不随源码包上传。
- 插件自己不运营云端存储，也不会把记忆主动上传到插件服务器；但日记、做梦、回顾、观察、整理等后台功能会调用你在 DSH 中配置的模型服务，相关对话片段会发送给该模型提供方并按其实施的隐私政策处理。"数据本地"指记忆文件、索引和日志保存在本机，不等于"全程不联网"。
- 仓库不包含任何 API Key 或账号凭据；文档中的本机路径使用 `C:\Users\<用户>\...` 或 `~/...` 占位。
- 公开版只保留插件源码、面向用户的说明和脱敏后的测试；内部开发记录、验收报告、个人档案与真实截图不包含在公开仓库中。
- 面板/HTTP 只监听回环地址；`Origin: null`（如 file:// 页面）会被拒绝（403）。

## 许可

**MITNC-1.0（MIT + NO CLAUDE License）**：普通第三方可按 MIT 式条款使用、修改、分发和商用；Anthropic 及其关联方、代理和相关产品被排除在授权范围之外，并保留禁止其用于训练、微调、评估等用途的权利。

该许可属于 **source-available（源码可用）**，不是 OSI 认证的开源许可证；GitHub 可能显示为 `Other`。完整条款见 [`LICENSE`](LICENSE)；使用说明见 [`plugin/docs/DETAIL.md`](plugin/docs/DETAIL.md)。
