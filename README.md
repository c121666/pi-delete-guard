# pi-delete-guard

给 pi 加上"删除进回收站 + 拒绝丢内容的 git 操作"。取向和 tongchou 的「删除可恢复」一致：
**不限制其他权限，只把删除兜住**。

## 装

```bash
pi install <这个目录的绝对路径>
```

或者从 git 装（适合多台机器）：

```bash
pi install git:github.com/<你>/pi-delete-guard@v1
```

装完 `pi` 启动时会加载扩展和一个同名 skill（`/skill:delete-guard`）。想先试不写配置：

```bash
pi -e <这个目录>
```

卸载：`pi remove <这个目录>`。

## 多机复用

这个目录本身就是一个 pi package，推到 git 之后每台机器一条命令：

```bash
# 首次（本地）
git init && git add -A && git commit -m "init"
git remote add origin git@github.com:<你>/pi-delete-guard.git && git push -u origin main

# 其它机器
pi install git:github.com/<你>/pi-delete-guard@v1
```

之后改动用 `pi update --extensions` 同步。没有 git 也能用：把整个目录拷过去，再 `pi install <路径>`。

装到多台机器时唯一要注意的是配置差异：`trashDir`、`logFile` 默认都落在 `$PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）下，所以不用改；只有你想把回收站放到别处时才需要写 `delete-guard.json`。

## 行为

| 场景 | 处理 |
|---|---|
| `bash` / `powershell` 里出现 `rm`、`rmdir`、`del`、`rd`、`Remove-Item`、`unlink`、`shred`、`truncate`、`find -delete`、`rsync --delete`、`dd of=` | 拦下，提示模型改用 `trash` 工具 |
| 同上但只针对白名单路径（`node_modules`、`dist`、`.cache`、`__pycache__`、`*.log`、`*.tmp`、系统临时目录） | 放行，照常真删 |
| `git clean`、`reset --hard`、`checkout -- <路径>`、`checkout .`、`restore`、`stash drop\|clear`、`branch -D`、`push --force`、`push --delete`、`worktree remove -f` | 直接拒绝（`clean -n`、`restore --staged` 等只读等价物照常放行） |
| `write` 覆盖已存在文件 | 覆盖前把旧内容备份到回收站的 `overwrite/` |
| 自己敲的 `!rm`（单条简单命令） | 自动改成移入回收站并返回结果 |
| 自己敲的 `!` 复杂命令里含删除 | 拦下并说明原因 |
| 其他命令（`mv` 等） | 只记日志，不拦 |

## 回收站

```
~/.pi/agent/trash/<时间戳>-<来源>/
├── files/<原绝对路径>       # 模型/用户删除的东西
└── overwrite/<原绝对路径>   # write 覆盖前的旧内容
```

默认保留 14 天，启动时清理超期批次。恢复就是把文件从批目录搬回原路径。`/trash` 命令列出最近批次。

## 配置（可选）

`~/.pi/agent/delete-guard.json`，字段和默认值见 `delete-guard.example.json`。

```json
{
  "trashDir": "~/.pi/agent/trash",
  "retentionDays": 14,
  "allowPatterns": ["**/node_modules/**", "**/dist/**", "/tmp/**"],
  "backupWriteOverwrite": true,
  "notifyOnStart": true
}
```

`allowPatterns` 按规范化后的绝对路径匹配，`**` 跨目录、`*` 不跨。命中即照常真删——只在确定这些目录可以随时重建时才加。

## 日志

`~/.pi/agent/delete-guard.log`，JSONL，一行一个事件：`block` / `allow` / `trash` / `overwrite-backup` / `mv` / `prune`。

## 边界（重要）

- 这是**防手滑 + 可恢复**，不是安全边界。脚本内部（Python、Node）的删除、`bash -c` 之外的逃逸方式拦不住，只能靠日志事后发现。
- 扩展和 pi 同进程、同权限，它能拦的是经过工具管道的调用。
- 要真边界得靠容器、VM 或独立的系统账户；见 pi 的 `docs/security.md`。
- 被拒的 git 操作不会自动执行，人工确认后自己做。
