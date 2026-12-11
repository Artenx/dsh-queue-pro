# dsh-queue-pro

Turn every queued message into a background lane, so a busy session keeps working instead of waiting.
把每条排队消息变成一条后台车道，让忙碌中的会话继续干活而不是干等。

## Features / 功能

A DeepSeek Harness plugin. When a session is busy, each queued message row offers **Start in parallel**. Clicking it moves that message out of the queue and into a background `fork` subagent seeded with the completed turns so far. The in-flight turn is excluded.

一个 DeepSeek Harness 插件。会话忙碌时，每条排队消息行内提供「并行开始」。点击后该消息离开队列，由一个后台 `fork` 子代理执行；子代理继承此前已完成的上下文，不包含当前尚未结束的 turn。

- **Context-aware judgement / 带上下文判定.** The judge is itself a `fork` subagent, so short replies such as “yes, clean it all up” are interpreted against the preceding conversation instead of as isolated text.
  判定器也使用 `fork`，能看到前文；像“都清了吧”这种短回复会结合上一轮理解，而不是被当成孤立需求。
- **Click-time context boundary / 点击时上下文边界.** The session sequence is captured when you click Start in parallel. Both judge and lane inherit only the last completed turn at or before that point; turns finished later never leak in.
  点击「并行开始」时固定 session 序号；判定器和车道只继承该点之前最后一个完整 turn，之后主会话新增的内容不会混入。
- **Main turn waits, bounded / 主会话等待但有上限.** The main turn stays open while its lanes are starting, running or merging. If a lane sends a question to the parent, the parent yields to handle it and waits again on the next pass. Waiting is capped by `waitTimeoutMs` (default `laneTimeoutMs + 60s`) so a stuck git operation cannot hang the session.
  车道处于启动/运行/合并阶段时主会话保持打开；车道向父会话提问时先处理问题，下一轮再等待。等待有 `waitTimeoutMs` 上限（默认 `laneTimeoutMs + 60s`），不会因 git 卡住而永久挂起。
- **Visible lane state / 车道状态可见.** The queue dock keeps a lane strip showing each lane's state (starting, running, merging, merged, done, needs attention) and refreshes while a lane is active.
  排队气泡下多一条车道状态行，显示每条车道的状态（启动中/运行中/合并中/已合入/已完成/需处理），运行期间自动刷新。
- **Shared when safe / 安全时就共用.** Pure read-only requests touch no git. Code work with no collision risk continues on the current branch, in the same workspace.
  纯查询类需求完全不碰 git；需要改代码且无冲突风险时，在当前分支、同一工作区继续。
- **Isolated only on conflict / 只在冲突时隔离.** A real collision risk is the only reason to create a fresh git worktree plus branch.
  只有真有冲突风险才会自动新建 git worktree + 分支隔离。
- **Clean hand-off / 收尾干净.** A completed isolated lane is committed, merged back with `merge --no-ff`, and its temporary worktree and branch are removed. A merge conflict is aborted and the branch is kept for inspection.
  隔离车道完成后自动 commit，用 `merge --no-ff` 合回主分支，并删除临时 worktree 与分支；若合并冲突则 abort，保留分支供检查。
- **No extra sessions / 不新建会话.** Everything stays in the session you already have — no sidebar conversations are created.
  全程留在原会话里，不新建侧栏会话。
- **Questions allowed / 允许提问.** A lane sends clarification questions to the parent session with `send_message` (DSH rejects direct `ask_user_question` calls from subagents); otherwise it proceeds with a minimal implementation and records its assumptions.
  信息不足时车道通过 `send_message` 向父会话提问（DSH 不允许子代理直接调用 `ask_user_question`）；如果等待成本更高，也可以按最小可行方案推进，并在结果里写明假设。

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

## Development / 开发

```bash
npm test
npm run check
```

The test suite uses Node's built-in test runner and temporary git repositories. It covers queue promotion, context-aware judgement, the click-time context boundary, shared and isolated modes, merge success/conflict, cleanup, rollback, attachment rejection, commit-failure notification, the bounded main-turn wait, and the client slot contract.

测试使用 Node 内置测试运行器与临时 git 仓库，覆盖排队转化、上下文判定、点击时上下文边界、共享/隔离模式、合并成功与冲突、自动清理、失败回滚、附件拒绝、提交失败通知、有上限的主会话等待以及客户端 slot 契约。

## Limitations / 限制

- Text-only queued messages are supported; rows with attachments cannot be promoted yet.
  只支持纯文本排队消息；带附件的排队消息暂时不能转移。
- Isolation needs a git repository. Outside a repo the lane runs in shared mode.
  需要 git 仓库才能隔离；非仓库目录下车道以共享模式运行。
- Write files through `bash`: the local mirror sync has a delay, so file-tool writes may not land in the container immediately.
  写文件请走 bash：本机镜像同步有延迟，文件工具写入可能不会立刻落到容器里。

## License

MIT
