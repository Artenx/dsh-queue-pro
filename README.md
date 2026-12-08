# dsh-queue-pro

Turn every queued message into a background lane, so a busy session keeps working instead of waiting.
把每条排队消息变成一条后台车道，让忙碌中的会话继续干活而不是干等。

## Features / 功能

A DeepSeek Harness plugin. When a session is busy, each queued message becomes a background lane: it forks a subagent seeded with the previous turn's completed context.

一个 DeepSeek Harness 插件。会话忙碌时，把每条排队消息变成一条后台车道：fork 一个子代理，继承上一轮已完成的上下文。

- **Judged first / 先判定.** A judge subagent checks the workspace before any work starts. Pure read-only requests touch no git at all.
  先由一个判定子代理检查工作区；纯查询类需求完全不碰 git。
- **Shared when safe / 安全时就共用.** Work that needs code changes and has no collision risk continues on the current branch, in the same workspace.
  需要改代码且无冲突风险时，在当前分支、同一工作区继续。
- **Isolated only on conflict / 只在冲突时隔离.** A real collision risk is the only reason to spin up a fresh git worktree plus branch, so lanes never fight over the same tree.
  只有真有冲突风险才会自动新建 git worktree + 分支隔离，车道之间不会抢同一棵工作树。
- **Clean hand-off / 收尾干净.** When a lane finishes, its work is committed automatically, merged back with `merge --no-ff`, and the temporary worktree is removed.
  车道完成后自动 commit，用 `merge --no-ff` 合回主分支，随后删除该 worktree。
- **No extra sessions / 不新建会话.** Everything stays in the session you already have — no sidebar conversations are created.
  全程留在原会话里，不新建侧栏会话。

## Install / 安装

```bash
dsh plugin add dsh-queue-pro
```

Or add it from the Plugins page. Requires DeepSeek Harness **0.2.3-alpha.4** or newer.

也可以在 Plugins 页面添加。需要 DeepSeek Harness **0.2.3-alpha.4** 及以上。

## Usage / 使用

- While a session is busy, each queued row shows **Start in parallel** (并行开始). Clicking it moves that message out of the queue and into its own lane, without blocking the current conversation.
- 会话忙碌时，排队消息行内出现「并行开始 / Start in parallel」。点击后该消息离开队列，进入自己的车道，不阻塞当前对话。
- `/p <request>` starts a lane by hand. `/p` alone lists the lanes of the current session.
- `/p 需求` 手动开一条车道；只发 `/p` 查看当前会话的车道。

## Notes / 说明

This plugin does no acceptance judging: it moves work, it does not decide whether the work is good. Acceptance and racing are later milestones.

本插件不做验收判定：它只负责搬活，不判断活干得好不好。验收与竞速属于后续里程碑。

## Limitations / 限制

- Text-only queued messages are supported; rows with attachments cannot be promoted yet.
  只支持纯文本排队消息；带附件的排队消息暂时不能转移。
- Isolation needs a git repository. Outside a repo the lane runs in shared mode.
  需要 git 仓库才能隔离；非仓库目录下车道以共享模式运行。
- Write files through `bash`: the local mirror sync has a delay, so file-tool writes may not land in the container immediately.
  写文件请走 bash：本机镜像同步有延迟，文件工具写入可能不会立刻落到容器里。

## License

MIT
