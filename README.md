# 思维链中文（`cot-zh`）

一款为 [Orca](https://github.com/stablyai/orca) 打造的侧边栏插件：自动捕获 coding agent 的英文思维链（Reasoning / Thinking），按时间倒序（最新置顶）翻译为简体中文并展示在右侧面板中。零第三方依赖，纯原生 Node.js ESM + 单文件 HTML 面板实现。

---

## 核心特性

- **自动跟随当前聊天**：在本地 Orca 桌面环境下自动跟随当前聚焦的聊天标签；在不支持原生读取的环境下自动回退扫描本地会话日志（支持 Claude、Codex、OpenCode、DeepSeek 等，按工作区严格隔离，支持多聊天手动切换）。
- **最新思维链置顶**：最新轮次及轮内最新思考块始终显示在最上方，后台翻译队列同步优先翻译最新内容。
- **代码与术语保护**：翻译前自动将代码块、行内代码、Markdown 链接、URL、文件路径与标识符替换为占位符（`⟪P0⟫`），校验译文完整保留占位符后再精准还原，并内置常用开发术语表。
- **兼容 OpenAI Chat Completions 协议**：默认接入 DeepSeek（`deepseek-chat` / `deepseek-reasoner`），支持自由输入任意兼容模型名与自定义接口地址（远程接口强制 HTTPS，本机回环地址 `localhost` / `127.0.0.1` / `[::1]` 允许 HTTP）。
- **舒适的侧边栏阅读体验**：
  - 支持 **浅色 / 深色 / 跟随系统** 主题切换；
  - **阅读正文字号** 与 **界面基础字号**（13–18 px）独立调节，设置页支持实时预览；
  - 支持全局双语对照快捷切换与单张思考块按需展开原文；
  - 卡片级增量更新，后台轮询不清空已划选的文本；
  - 超长思考块自动渐隐折叠（无双层滚动条陷阱），支持一键全部展开/折叠与「仅看失败」筛选。
- **本地缓存与容错机制**：
  - 内置 600 条持久化 LRU 翻译缓存，相同内容不重复消耗 Token；
  - `401 / 403` 自动暂停后台轮询直至更新密钥，`429` 遵循 `Retry-After` 限流冷却，网络异常与超时自动指数退避重试（最多 3 次）。

---

## 环境要求

- **Orca**：`>= 1.4.248`（使用 `orca-plugin.json` Manifest v2，`trusted-worker` 模式；仓库内另附 `orca-plugin.v1.json` 供旧版参考）
- **Node.js**：仅在本地运行测试脚本时需要

---

## 快速开始

1. 在 Orca 中加载本项目目录作为本地插件。
2. 打开右侧边栏的 **「思维链中文」** 面板。
3. 点击右上角设置图标（⚙），填入 DeepSeek 或其他 OpenAI 兼容接口的 **API Key**（可点击 **「测试连接」** 验证连通性），点击 **「保存设置」**。
4. 启动或切换到任意包含思考过程的对话，插件会自动同步并翻译思考块。

### 已注册的 Orca 命令

| 命令 ID | 说明 |
| --- | --- |
| `cotZh.translateAll` | 思维链中文：翻译全部 |
| `cotZh.togglePanel` | 思维链中文：显示/隐藏面板 |

---

## 配置项说明

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| 界面主题 (`theme`) | `auto` | `auto`（跟随系统）/ `light`（浅色）/ `dark`（深色） |
| 思考正文字号 (`fontSize`) | `13` | 思考原文与中文译文的字号（13–18 px） |
| 界面基础字号 (`uiFontSize`) | `13` | 面板标题、按钮、标签与设置界面的基础字号（13–18 px） |
| 自动翻译 (`autoTranslate`) | `true` | 检测到新思考块后自动调用接口翻译 |
| 默认显示原文对照 (`showOriginal`) | `false` | 关闭时仍可在每张卡片内按需展开原文 |
| 保护代码与路径术语 (`termProtection`) | `true` | 翻译前对代码、路径、URL 等进行占位符保护 |
| API Key (`apiKey`) | `""` | 仅保存在插件私有存储中，前端以掩码展示 |
| 模型名称 (`model`) | `deepseek-chat` | 可下拉选择 `deepseek-chat` / `deepseek-reasoner`，或输入任意兼容模型 |
| 接口地址 (`apiBase`) | `https://api.deepseek.com/v1` | 远程接口强制 HTTPS，本机回环允许 HTTP；跨域变更地址时需重新输入 API Key |
| 额外 transcript 目录 (`transcriptRoots`) | `""` | 可选，每行一个目录；默认已扫描 `~/.claude`、`~/.codex`、`~/.local/share/opencode`、`~/.deepseek` 等 |
| 回看时长 (`lookbackHours`) | `24` | 日志回退模式下扫描最近 N 小时内的会话文件（1–720 小时） |

---

## 项目结构

```text
orca-cot-zh/
├── orca-plugin.json        # 插件清单（Manifest v2，trusted-worker）
├── orca-plugin.v1.json     # 旧版 Manifest v1 清单备份
├── main.mjs                # 插件主入口：生命周期、状态调度、RPC 处理、事件订阅
├── lib/
│   ├── native-chats.mjs    # 本地 Orca 桌面聊天焦点跟随与推理消息读取（只读 SQLite）
│   ├── transcript.mjs      # 多 Agent 本地会话日志扫描、工作区过滤、去重与轮次解析
│   ├── translator.mjs      # 文本占位符保护/还原、分块翻译、接口安全校验与连接测试
│   └── cache.mjs           # SHA-256 哈希与持久化 LRU 缓存（上限 600 条）
├── panel/
│   └── index.html          # 插件右侧边栏 UI（含主题、安全 Markdown 渲染、增量更新与设置页）
├── test-regressions.mjs    # 回归测试套件（node:test，15 项用例）
└── test-translation.mjs    # 独立翻译验证脚本（支持离线模拟与在线实测）
```

---

## 隐私与本地存储

- **仅发送必要内容**：翻译时仅将思考块文本发送到用户配置的接口；开启术语保护后，代码、路径和链接会先被占位符替换。
- **不持久化原始会话记录**：插件仅通过 Orca 私有存储（`storage:own`）保存 `settings` 与 `translation-cache`（最多 600 条中文译文分块缓存），不会将原始 transcript 写入磁盘；旧版本遗留的 `snapshot` 会在启动时自动清除。
- **存储位置参考**（Windows）：
  ```text
  %APPDATA%\orca\plugins-data\local.cot-zh\storage.json
  ```

---

## 本地测试

```bash
# 运行全部回归测试
node --test test-regressions.mjs

# 运行离线翻译模拟测试（无需 API Key）
node test-translation.mjs --offline

# 使用真实 DeepSeek API Key 实测（请通过环境变量传入，切勿写入代码）
DEEPSEEK_API_KEY=sk-your-key node test-translation.mjs
```

---

## License

MIT
