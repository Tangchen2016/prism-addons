# Prism Addons

Antigravity 桌面端独立增强守护进程（`ag-pa-*` 命名空间），与 `obsidian-prism` 完全隔离、互不覆盖。

## 功能特性

- **侧栏「优先事项」合并与 Codex 风格稳定锁序**（`sidebarDateGroups`）
  - 合并 Antigravity 原生「正在运行 / 未读 / 空闲」状态分组头为统一的「优先事项」列表，直接通过 loading 转圈、未读蓝点、已读 `✓` 区分状态。
  - 已在「优先事项」中的会话，无论是追加新消息触发 `running` 还是任务完成切换状态，均保持位置不变；仅当新会话进入「优先事项」时置顶插入，彻底防止误点串台。
  - 下方自动按日历日期（昨天、M月D日）分组。
- **自动中文会话标题**（`autoChineseTitles`）
  - 后台监听新生成的英文标题会话，调用本地 `agy` CLI（默认 `Gemini 4 Hydrogen (High)`）生成简洁中文标题并通过原生接口写回。
- **侧栏两行回复预览**（`conversationPreviews`）
- **侧栏折叠悬停滑出 & 未读角标**（`sidebarHoverPeek`、`collapsedUnreadBadge`）
- **下一步提示词持久化**（`suggesterPersist`）
- **本地 OpenAI 兼容桥接**（`agyBridge`）

## 一键安装

前提：本机已安装 Node.js（>= 22）与 `agy` CLI，且 Antigravity 已开启本地 CDP 调试端口。

### 方式 A：远程一键安装（推荐，无需手动 clone）

已登录 `gh` CLI 时，一行命令自动拉取最新代码、初始化配置并安装开机自启：

```bash
gh api repos/Tangchen2016/prism-addons/contents/install.sh -H "Accept: application/vnd.github.raw" | bash
```

> 若仓库设为公开（Public），也可直接使用：
> ```bash
> curl -fsSL https://raw.githubusercontent.com/Tangchen2016/prism-addons/main/install.sh | bash
> ```

### 方式 B：克隆后一键安装 / 本地开发同步

```bash
git clone git@github.com:Tangchen2016/prism-addons.git && cd prism-addons && ./install.sh
```

> 重复运行 `./install.sh`（或 `./sync-to-local.sh`）会自动保留你本地的 `config.json` 与 `titles-state.json`，仅更新源码并重载服务。

## 常用命令

```bash
# 查看守护进程与实机注入状态
node ~/.gemini/antigravity/prism-addons/ctl.mjs status

# 重载守护进程与界面注入
node ~/.gemini/antigravity/prism-addons/ctl.mjs reload

# 批量将历史英文会话标题翻译为中文
node ~/.gemini/antigravity/prism-addons/ctl.mjs retitle

# 仅翻译单条会话 / 仅预览
node ~/.gemini/antigravity/prism-addons/ctl.mjs retitle --id <conversation-id>
node ~/.gemini/antigravity/prism-addons/ctl.mjs retitle --dry-run

# 卸载开机自启并清理界面注入（不删除源码与配置）
node ~/.gemini/antigravity/prism-addons/ctl.mjs uninstall
```

## 配置说明

运行目录配置位于 `~/.gemini/antigravity/prism-addons/config.json`（参考 [`config.example.json`](./config.example.json)），保存后自动热生效：

```json
{
  "enabled": true,
  "titleModel": "Gemini 4 Hydrogen (High)",
  "addons": {
    "sidebarHoverPeek": true,
    "collapsedUnreadBadge": true,
    "conversationPreviews": true,
    "sidebarDateGroups": true,
    "autoChineseTitles": true,
    "suggesterPersist": true,
    "agyBridge": true,
    "doubleEscStop": false,
    "inlineMessageEdit": false
  }
}
```
