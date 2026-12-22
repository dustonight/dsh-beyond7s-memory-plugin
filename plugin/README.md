# 七秒之外

**七秒之外**（Beyond 7s Memory，包名 `dsh-beyond7s-memory-plugin`）是本地长期记忆插件（公开测试版，v0.7.0）。给 DeepSeek Harness（DSH）使用：把跨会话看到的内容整理成记忆卡，需要时检索并注入上下文；另带「自我区」、画像和本地 SQLite 搜索索引。所有记忆数据只保存在本机。

交流群：QQ 群「7s+」，群号 **1014991712**。

## 安装

1. 从 GitHub Releases 下载 `dsh-beyond7s-memory-0.7.0-bundle.zip`，解压到固定目录；安装后不要移动或删除该目录（DSH 的本地目录安装是链接模式）。
2. 打开 DSH 的「插件」页面，选择「添加插件」，选中解压后的 `dsh-beyond7s-memory-0.7.0` 目录。
3. 确认「七秒之外」出现，按需启用；新开会话后检查「记忆面板」入口。

要求：DSH `>= 0.2.1-rc.5`（当前验证版本 `0.3.0-rc.2`），Node.js 24；不需要第三方运行时依赖。

## 数据与卸载

- 默认数据目录：Windows `C:\Users\<用户>\.dsh\memory`，macOS/Linux `~/.dsh/memory`。
- 在插件页移除插件**不会删除**该目录；需要保留先备份，不需要再手动删除。
- 只是暂时不用时，优先停用，不要卸载。
- 记忆数据不上传云端；详细说明见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 许可

**MITNC-1.0（MIT + NO CLAUDE License）**：普通第三方可按 MIT 式条款使用、修改、分发和商用；Anthropic 及其关联方、代理和相关产品被排除在授权范围之外，并保留禁止其用于训练、微调、评估等用途的权利。

该许可属于 **source-available（源码可用）**，不是 OSI 认证的开源许可证；GitHub 可能显示为 `Other`。完整条款见 [`LICENSE`](LICENSE)。
