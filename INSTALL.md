# 安装（Android / Linux）

## 一条命令

```sh
sh dsh-purge-android.sh
```

## 前置

- Node ≥ 16.7（Termux: `pkg install nodejs`；proot Ubuntu: `apt install nodejs`）
- 先跑一次 `dsh`，生成 `~/.dsh/profiles/*`
- 不需要网络

## 装完

```sh
sh dsh-purge-android.sh --status      # 看插件根
sh dsh-purge-android.sh --apply       # 打补丁
# 重启 dsh，面板点【应用】
```

## 卸载

```sh
sh dsh-purge-android.sh --uninstall
```

## 全部命令

```sh
sh dsh-purge-android.sh --help
```
