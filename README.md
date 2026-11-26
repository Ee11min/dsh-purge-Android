# dsh-purge Android / Linux 版

破甲插件（dsh-purge 1.1.90）的 **Android / Linux 安装器**。Windows 版是 PowerShell + app.asar 解包，
Android/Termux 是 proot Ubuntu，没有 pwsh、没有 app.asar → 换成本安装器：**纯 Node ESM，零依赖、零网络、零系统 tar**。

## 三种安装方式（任选一个）

### A. 单文件（最省事，推荐）

```sh
sh dsh-purge-android.sh
```

一个文件 1.1 MB，里面同时塞了安装器（base64）和插件本体（base64 tgz）。运行时自解到 `$TMPDIR`，装完自动删。

带参数：

```sh
sh dsh-purge-android.sh --apply            # 装完立刻打补丁
sh dsh-purge-android.sh --status           # 只读报告
sh dsh-purge-android.sh --uninstall        # 卸载干净
sh dsh-purge-android.sh --dsh-home /root/.dsh --profile dsh-profile-desktop
```

### B. 双文件

```sh
node install.mjs
```

需要 `install.mjs` 与 `payload.tgz` 放在同一目录。

### C. 抄到手机上（离线）

把 `dsh-purge-android.sh` 用微信/QQ/数据线传到手机，比如 `~/storage/downloads/`，然后：

```sh
cd ~/storage/downloads && sh dsh-purge-android.sh
```

## 前置条件

| 项 | 要求 |
|---|---|
| Node | ≥ 16.7（`fs.cpSync`）。Termux：`pkg install nodejs`；proot Ubuntu：`apt install nodejs` |
| DSH | 先跑一次 `dsh`，让它生成 `~/.dsh/profiles/*` |
| 网络 | **不需要**，全部离线 |

本机不依赖：pwsh / powershell / app.asar / 系统 tar / npm registry / pnpm。

## 它改了什么

对**每个** profile（`~/.dsh/profiles/<name>`）：

1. 解包插件到 `<profile>/node_modules/dsh-purge`（81 文件，旧目录留 `.bak-<stamp>`，只保留最近 2 个）
2. `package.json` → `dsh.profile.bundles += "dsh-purge"`
3. `cordis.patch.yml` → 追加本体 insert 块（`inject: [systemPrompt, tools]`，`enabled/stripMnemon/capabilityProtocol/hooksDenyBypass` 全 true）
4. `pnpm-workspace.yaml` → `allowBuilds: dsh-purge: true`
5. `~/.dsh/prompt-inject.md` 不存在时预铺（`--no-prompt` 关）

全部幂等：重复跑，三个配置文件 sha256 不变。

## 装完要做的

```sh
# 1. 找到插件根（含 dsh-agent-instructions/lib 的 @deepseek-ai 目录）
node install.mjs --status

# 2. 打补丁
node install.mjs --apply
#    定位不到就手动指定：
node install.mjs --apply --ai-base /root/.dsh/profiles/dsh-profile-desktop/node_modules/@deepseek-ai

# 3. 重启 dsh，面板里点【应用】
```

## 命令表

| 命令 | 作用 |
|---|---|
| `sh dsh-purge-android.sh` | 安装 |
| `sh dsh-purge-android.sh --apply` | 安装 + 打补丁 |
| `sh dsh-purge-android.sh --status` | 只读报告 |
| `sh dsh-purge-android.sh --revert` | 从 `.dshpurge.bak` 还原宿主 |
| `sh dsh-purge-android.sh --uninstall` | 还原 + 删插件 + 清 profile 条目 |
| `sh dsh-purge-android.sh --dry-run` | 演练，不落盘 |
| `sh dsh-purge-android.sh --force` | 同版本重装 / 忽略占用 |

完整选项：`sh dsh-purge-android.sh --help`

## 和 Windows 版的关系

插件本体完全一样（同一份 `lib/`、`client.js`、`cordis.patch.yml`），只是安装器换了实现：
Windows 用 PowerShell 解 app.asar 打补丁；Android/Linux 用 Node 自己的 zlib + 手写 ustar 解析器解 payload。

`--apply` 在 Android 上通常不需要解 asar —— DSH 是 npm 装的，插件根就在 `node_modules/@deepseek-ai` 下。

## 卸载

```sh
sh dsh-purge-android.sh --uninstall
```

会调插件自己的 `--revert` 把宿主文件从 `.dshpurge.bak` 还原，再删插件目录、从 `bundles` 和 `cordis.patch.yml` 里摘掉。

## 排错

**`找不到 node`** → `pkg install nodejs`（Termux）或 `apt install nodejs`（proot）

**`DSH_HOME 不存在`** → 先跑一次 `dsh`，或 `--dsh-home /path/to/.dsh`

**`没有找到任何 profile`** → `~/.dsh/profiles` 为空，先让 DSH 生成默认 profile

**`插件根 未定位`** → 正常，`node install.mjs --status` 看 `@deepseek-ai` 在哪，用 `--ai-base` 指过去

**`目录被占用`** → 退出正在跑的 dsh，或 `--force`

## 目录约定

```
~/.dsh/
├── prompt-inject.md              ← 提示词（自动预铺）
├── dsh-purge/                    ← 状态（applied.json 等）
└── profiles/
    └── dsh-profile-desktop/
        ├── package.json          ← bundles
        ├── cordis.patch.yml      ← 本体 insert
        ├── pnpm-workspace.yaml   ← allowBuilds
        └── node_modules/
            └── dsh-purge/        ← 插件本体
```
