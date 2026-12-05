---
name: delete-guard
description: 删除或清理文件、以及执行会丢内容的 git 操作时应遵循的规程。当需要删除文件/目录、清理构建产物、重置分支、或看到 delete-guard 拦截提示时使用。
---

# delete-guard 规程

删除在本机只有一个正确做法：**移入回收站**，不真删。

## 删除文件或目录

用 `trash` 工具，不要用 `rm` / `del` / `Remove-Item`：

```json
{"paths": ["build", "src/old.ts"], "reason": "清理构建产物"}
```

- 相对路径按当前工作目录解析；绝对路径也可以。
- 目标会被移到回收站（默认 `~/.pi/agent/trash/<时间戳>-<来源>/files/<原绝对路径>`），原路径结构保留 14 天。
- 返回值里有批目录，告诉用户位置即可；用户要恢复时把文件从批目录搬回原路径。

**可以直接 `rm` 的情况**（白名单，照常真删）：`node_modules`、`dist`、`.cache`、`__pycache__`、`*.log`、`*.tmp`、系统临时目录。其余一律走 `trash`。

## 被拦截时

`delete-guard：这个操作会删东西，已拦下` 表示命令里有删除语义。

1. 改成调用 `trash` 工具，**不要**换个写法绕开（`find -delete`、`git clean`、脚本里删文件都不行）。
2. 确实需要不可恢复的删除（清空回收站之外的场景），把这项写进交付报告，说明删什么、为什么必须真删，交给人工执行。
3. 同一条命令里既有删除又有别的操作时，把删除拆出来交给 `trash`，其余部分单独跑。

## 会丢内容的 git 操作一律被拒

`git clean`、`reset --hard`、`checkout -- <路径>`、`checkout .`、`restore`、`stash drop|clear`、`branch -D`、强推、删远程分支、`worktree remove --force`。

- 被拒不是故障：这些操作由人工判断后执行。
- 只读的等价物可以照常用：`git clean -n`、`git stash list`、`git branch -d`（非 -D）、`git checkout <分支>`（不带路径）、`git restore --staged`。

## 覆盖已有文件

`write` 覆盖已存在的文件前，旧内容会自动备份到回收站的 `overwrite/` 子目录。写之前先想清楚是不是该用 `edit` 做定点修改。

## 审计

每次拦截、放行白名单、移入回收站、覆盖备份都追加一行 JSONL 到 `~/.pi/agent/delete-guard.log`。收尾汇报时可以引用最近的拦截记录，但不要贴出敏感路径或凭据。

## 边界

脚本内部（Python、Node）的删除和 `bash -c` 之外的逃逸方式拦不住。这类风险靠事后审计和 git 兜底，不要宣称"绝对删不掉"。
