/**
 * `@local/dsh-lanes` — parallel board (M0).
 *
 * One session hosts background lanes: each lane is an in-process subagent
 * (`spawn` provider) started in its own git worktree, so it never queues
 * behind the current turn and never edits the main working tree. The lane
 * runs the acceptance command itself and reports a structured verdict; the
 * subagent manager then posts the completion notice into this session.
 *
 * M0 keeps the surface deliberately small: a `/p` command, an in-memory lane
 * registry, per-lane worktrees under `<repo>/.dsh/lanes`, and a Host-side
 * commit of a passing lane. Projection, the dock strip, multi-lane boards,
 * races and adoption land in later milestones.
 *
 * The bundle imports nothing: a profile-linked local package cannot resolve
 * `@deepseek-ai/*` helpers, and one unresolvable import makes the whole row
 * fail to activate.
 */

export const name = 'lanes'
export const inject = ['commands', 'shell']

/**
 * Lane checkouts live inside the session workspace so every tool view (the
 * Host's shell seam and the container the tools actually run in) resolves the
 * same path. An absolute value is used as-is; a relative one hangs off the
 * repository root.
 */
const DEFAULT_WORKTREE_ROOT = '.dsh/lanes'
const DEFAULT_MAX_LANES = 3
const DEFAULT_LANE_TIMEOUT_MS = 30 * 60 * 1000
const SHELL_STDOUT_BYTES = 256 * 1024
const COMMAND_NAME = 'p'
const ERROR_CLIP = 400

const USAGE = '用法: /p 需求    (只发 /p 列出当前车道)'

/** Judgement a queue promotion asks for before choosing a lane mode. */
const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    needsCode: { type: 'boolean', description: 'true when the request must edit files in the workspace' },
    conflict: { type: 'boolean', description: 'true when editing the workspace would collide with work already in progress' },
    reason: { type: 'string', description: 'one short sentence explaining the judgement' },
  },
  additionalProperties: false,
}

/**
 * Read the plugin row's config without trusting its shape.
 * @param {unknown} raw - the row's `config`.
 * @returns {{ worktreeRoot: string, maxLanes: number, laneTimeoutMs: number }} resolved settings.
 */
function readConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  const worktreeRoot = typeof source.worktreeRoot === 'string' && source.worktreeRoot.trim() !== ''
    ? source.worktreeRoot.trim()
    : DEFAULT_WORKTREE_ROOT
  const maxLanes = Number.isSafeInteger(source.maxLanes) && source.maxLanes >= 1
    ? source.maxLanes
    : DEFAULT_MAX_LANES
  const laneTimeoutMs = Number.isSafeInteger(source.laneTimeoutMs) && source.laneTimeoutMs >= 1000
    ? source.laneTimeoutMs
    : DEFAULT_LANE_TIMEOUT_MS
  return { worktreeRoot, maxLanes, laneTimeoutMs }
}

/**
 * What a lane reports back. There is deliberately no pass/fail field here:
 * acceptance judging belongs to the race milestone, not to queue promotion.
 */
const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'one paragraph: what changed and what was self-tested' },
    files: { type: 'array', items: { type: 'string' }, description: 'repo-relative files changed' },
  },
  additionalProperties: false,
}

/** Tail-limit one line of output so a command result stays readable. */
function clipLine(text, cap) {
  const single = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim()
  return single.length <= cap ? single : `${single.slice(0, cap)}…`
}

/** Build the lane task prompt; the child starts with an empty conversation. */
function lanePrompt(lane) {
  const scope = lane.mode === 'isolated'
    ? [
      `你的工作目录（独立 git worktree）：${lane.worktree}`,
      `你的分支：${lane.branch}`,
      '只修改本工作目录内的文件。不要 commit、不要 push、不要切分支、不要动其它目录。',
    ]
    : [
      `你的工作目录：${lane.worktree}（与主会话同一份工作区，不要新建分支、不要 commit、不要 push）`,
      '只修改满足需求所需的文件；其它车道或主会话可能同时在改这个目录，动手前先看 git status，避免覆盖别人的改动。',
      '如果不需要改代码（只是查询、阅读、总结），直接用只读工具回答即可，不要写入任何文件。',
    ]
  return [
    lane.mode === 'isolated'
      ? '你是 DSH 并行台的一条车道（lane），在独立 git worktree 里独立完成一个需求，不和任何其它车道共享工作区。'
      : '你是 DSH 并行台的一条车道（lane），和主会话共用同一个工作区，独立完成一个需求。',
    '',
    `目标需求：${lane.demand}`,
    ...scope,
    '',
    '规则：',
    '1. 遵守上面的目录与分支约束。',
    '2. 自主完成需求：能自测就用 bash 跑项目现有相关测试，跑不通就继续改，最多 5 轮。',
    '3. 结束后必须调用结构化结果工具回报：summary（做了什么、是否自测通过）、files（改动文件列表）。',
    '4. 信息不足时不要调用 ask_user_question（子代理调用会被拒绝）；改用 send_message 向父会话（lead）提出一个简短、明确的问题，然后等待回复。',
    '   若你判断等待成本高于收益，也可以直接按最小可行实现推进，并在 summary 里写明所采取的假设。',
  ].join('\n')
}

export function apply(ctx, config) {
  const settings = readConfig(config)
  /** @type {Map<number, object>} lane id → live lane record */
  const lanes = new Map()
  const reservations = new Set()
  const pendingPromotions = new Set()
  const forkBoundaries = new Map()
  let forkProviderName = 'fork'
  let counter = 0

  // The built-in fork provider snapshots at activation time. Queue promotion
  // needs the stricter click-time boundary, so register a local provider that
  // slices the parent log at the sequence captured when the user clicked.
  const subagents = ctx.get('subagents')
  if (subagents && typeof subagents.registerProvider === 'function') {
    try {
      subagents.registerProvider({
        name: 'queue-pro-fork',
        capabilities: { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true },
        inheritsParentContext: true,
        async prepareContinuable(request) {
          const boundary = forkBoundaries.get(request.sessionId)
          const events = await request.parent.session.readEvents()
          const eligible = boundary === undefined ? events : events.filter(event => event.seq <= boundary)
          const lastEnd = eligible.findLast(event => event.type === 'turn/end')
          return lastEnd === undefined ? {} : { seed: eligible.slice(0, lastEnd.seq + 1) }
        },
      })
      forkProviderName = 'queue-pro-fork'
    } catch {
      // Fall back to the built-in fork provider if registration is unavailable.
    }
  }

  /** Start a fork child with an explicit click-time context boundary. */
  async function startForkActivation(spec, boundarySeq) {
    const childId = `queue-pro-${globalThis.crypto.randomUUID()}`
    forkBoundaries.set(childId, boundarySeq)
    try {
      return await subagents.startActivation({ ...spec, provider: forkProviderName, childId })
    } finally {
      forkBoundaries.delete(childId)
    }
  }

  /**
   * Run one shell command through the host's `shell` seam.
   *
   * These commands are the plugin's own git bookkeeping, not model-authored,
   * so they run under an explicit full-access policy: without it the executor
   * falls back to the deployment's confined default and needs a confinement
   * runner that this host does not provide (the failure looked like
   * `spawn <runner> ENOENT`). Model-authored work stays inside the lane
   * subagent, which uses the normal per-session policy.
   *
   * @param {string} command - command line.
   * @param {string} cwd - working directory; also the policy's workspace root.
   * @param {number} timeoutMs - execution bound.
   * @returns {Promise<{ exitCode: number | null, stdout: string, stderr: string, timedOut: boolean, failure?: string }>} outcome.
   */
  async function exec(command, cwd, timeoutMs, signal) {
    try {
      const spec = ctx.shell.resolve({
        command,
        workdir: cwd,
        timeoutMs,
        signal: signal || new AbortController().signal,
        stdoutMaxBytes: SHELL_STDOUT_BYTES,
        sandboxPolicy: { mode: 'danger-full-access', workspaceRoot: cwd },
      })
      const execution = await ctx.shell.execute(spec)
      const result = await execution.result()
      return {
        exitCode: Number.isSafeInteger(result.exitCode) ? result.exitCode : null,
        stdout: result.stdout && typeof result.stdout.text === 'string' ? result.stdout.text : '',
        stderr: result.stderr && typeof result.stderr.text === 'string' ? result.stderr.text : '',
        timedOut: result.timedOut === true,
      }
    } catch (error) {
      return {
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        failure: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /** Render the current lane board as plain text for the command result. */
  function boardText(sessionId) {
    const own = [...lanes.values()].filter(lane => lane.sessionId === sessionId)
    if (own.length === 0) return `并行台：暂无车道。${USAGE}`
    const rows = own.map(lane => {
      const state = lane.state === 'running' ? '运行中'
        : lane.state === 'passed' ? '通过'
          : lane.state === 'failed' ? '未通过'
            : lane.state
      return `#${lane.id} ${lane.demandLabel}  ·  ${state}  ·  ${lane.branch}`
    })
    const running = own.filter(lane => lane.state === 'running' || lane.state === 'starting').length
    return [`并行台：${own.length} 条车道 · ${running} 运行中`, ...rows, USAGE].join('\n')
  }

  /** Resolve the session's directory; fall back to the host's cwd. */
  async function currentDirectory(agent, signal) {
    try {
      const directory = ctx.get('workingDirectory')
      if (directory && typeof directory.ensure === 'function') {
        const ensured = await directory.ensure(agent, signal)
        if (typeof ensured === 'string' && ensured !== '') return ensured
      }
      if (directory && typeof directory.defaultDirectory === 'string') return directory.defaultDirectory
    } catch {
      // Fall through to the process directory.
    }
    return process.cwd()
  }

  /**
   * The path the shell executor itself reports for one directory. The Host's
   * session path is a mirror name; git commands must address the executor's
   * own view of it.
   */
  async function executorDirectory(base, signal) {
    const probe = await exec('pwd', base, 30_000, signal)
    const dir = probe.exitCode === 0 ? probe.stdout.trim() : ''
    return dir !== '' ? dir : base
  }

  /** Commit a passing lane's work so its branch carries the result. */
  async function commitLane(lane) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const added = await exec(`git -C ${JSON.stringify(lane.containerPath)} add -A`, lane.baseDir, 120_000)
      if (added.exitCode !== 0) {
        await new Promise(resolve => setTimeout(resolve, 1000))
        continue
      }
      // Never interpolate user demand text into a shell command. A numeric
      // lane id is safe even under danger-full-access; arbitrary text could
      // contain $(...) or backticks and execute in the Host shell.
      const committed = await exec(
        `git -C ${JSON.stringify(lane.containerPath)} commit -q -m ${JSON.stringify(`queued lane ${lane.id}`)}`,
        lane.baseDir,
        120_000,
      )
      if (committed.exitCode === 0) return true
      const status = await exec(`git -C ${JSON.stringify(lane.containerPath)} status --porcelain`, lane.baseDir, 30_000)
      if (status.exitCode === 0 && status.stdout.trim() === '') return true
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    return false
  }

  /**
   * Merge one isolated lane's branch back into the session's main tree. A
   * conflict aborts the merge and leaves the tree untouched, reporting the
   * branch the user can resolve by hand.
   */
  async function mergeLane(lane, base, signal) {
    const at = `git -C ${JSON.stringify(lane.execBase)}`
    // Never abort a merge that was already in progress before this lane.
    const before = await exec(`${at} rev-parse -q --verify MERGE_HEAD`, base, 30_000, signal)
    if (before.exitCode === 0) {
      lane.merged = false
      lane.mergeError = '主工作树已有进行中的合并，已拒绝自动合入'
      return { ok: false }
    }
    if (before.exitCode === null) {
      lane.merged = false
      lane.mergeError = '无法确认主工作树的合并状态，已拒绝自动合入'
      return { ok: false }
    }
    const merged = await exec(
      `${at} merge --no-ff ${JSON.stringify(lane.branch)} --no-edit`,
      base,
      120_000,
      signal,
    )
    if (merged.exitCode === 0) {
      lane.merged = true
      // The candidate branch and its checkout have served their purpose: the
      // main tree now holds the result, so reclaim both.
      if (typeof lane.containerPath === 'string' && lane.containerPath !== '') {
        const removed = await exec(`${at} worktree remove --force ${JSON.stringify(lane.containerPath)}`, base, 60_000, signal)
        if (removed.exitCode === 0) {
          lane.worktreeRemoved = true
          await exec(`${at} branch -D ${JSON.stringify(lane.branch)}`, base, 30_000, signal)
        }
      }
      return { ok: true }
    }
    // Abort only when MERGE_HEAD points at this lane's tip. If another
    // process started a merge after our pre-check, leave it untouched.
    const laneTip = await exec(`${at} rev-parse ${JSON.stringify(lane.branch)}`, base, 30_000, signal)
    const after = await exec(`${at} rev-parse -q --verify MERGE_HEAD`, base, 30_000, signal)
    const heads = after.exitCode === 0 ? after.stdout.trim().split(/\s+/) : []
    if (laneTip.exitCode === 0 && heads.includes(laneTip.stdout.trim())) {
      await exec(`${at} merge --abort`, base, 60_000, signal)
    }
    lane.merged = false
    lane.mergeError = clipLine(merged.stderr || merged.failure, ERROR_CLIP)
    return { ok: false }
  }

  /** Fold one settled activation into the lane record. */
  function settleLane(lane, result, error) {
    lane.settled = true
    if (lane.timer !== undefined) clearTimeout(lane.timer)
    const activation = lane.activation
    if (activation !== undefined) {
      try {
        void activation.dispose().catch(() => {})
      } catch {
        // Teardown failure does not replace a captured result.
      }
    }
    if (error) {
      lane.state = 'failed'
      lane.summary = `车道失败：${clipLine(error instanceof Error ? error.message : String(error), ERROR_CLIP)}`
      return
    }
    if (!result || result.stopReason !== 'completed') {
      lane.state = 'failed'
      lane.summary = `车道未正常完成：${result && result.stopReason ? result.stopReason : 'unknown'}`
      return
    }
    const structured = result && typeof result === 'object' && result.structured && typeof result.structured === 'object'
      ? result.structured
      : null
    if (structured) {
      lane.summary = typeof structured.summary === 'string' ? structured.summary : ''
      lane.files = Array.isArray(structured.files) ? structured.files.filter(item => typeof item === 'string') : []
    } else {
      const text = (result && Array.isArray(result.output))
        ? result.output.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')
        : ''
      lane.summary = clipLine(text, 300)
      lane.files = []
    }
    // A lane is "done" when the child finished normally; judging whether the
    // work is acceptable belongs to the race milestone, not here.
    lane.state = 'done'
    if (lane.mode === 'isolated') {
      lane.state = 'merging'
      void (async () => {
        try {
          const committed = await commitLane(lane)
          if (!committed) {
            lane.mergeError = '车道改动未能提交，已保留 worktree 供检查'
            lane.state = 'done'
            return
          }
          const result = await mergeLane(lane, lane.baseDir, lane.controller ? lane.controller.signal : undefined)
          lane.state = result.ok ? 'merged' : 'done'
          if (!result.ok && lane.agent && typeof lane.agent.followup === 'function') {
            try {
              lane.agent.followup({
                content: [{ type: 'text', text: `并行台：车道 #${lane.id} 未能自动合入。${lane.mergeError || '请检查分支与工作树。'}分支 ${lane.branch} 已保留。` }],
                source: { kind: 'farmers', form: 'notice', summary: `lane ${lane.id} merge failed` },
              })
            } catch {
              // The status query still exposes mergeError.
            }
          }
        } catch (error) {
          lane.mergeError = clipLine(error instanceof Error ? error.message : String(error), ERROR_CLIP)
          lane.state = 'done'
        }
      })()
    }
  }

  /**
   * Start one lane.
   *
   * `isolated` gives the lane its own git worktree and branch (used when the
   * judgement sees a conflict risk), `shared` runs it in the session's own
   * directory on the current branch — and needs no git repository at all.
   */
  async function startLane(invocation, demand, options = {}) {
    const backend = typeof options.backend === 'string' ? options.backend : 'spawn'
    const isolated = options.mode !== 'shared'
    if (!ctx.shell) return { kind: 'error', text: '并行台：shell 服务不可用，无法创建 worktree。' }
    const subagents = ctx.get('subagents')
    if (!subagents) return { kind: 'error', text: '并行台：subagents 服务不可用，无法起车道。' }

    if (reservations.has(invocation.agent.id)) {
      return { kind: 'error', text: '并行台：当前会话已有一条车道正在启动，请稍后重试。' }
    }
    reservations.add(invocation.agent.id)
    try {
    const running = [...lanes.values()].filter(lane => lane.sessionId === invocation.agent.id
      && (lane.state === 'running' || lane.state === 'starting')).length
    if (running >= settings.maxLanes) {
      return { kind: 'error', text: `并行台：已达并行上限 ${settings.maxLanes}，先等一条车道结束（/p 查看）。` }
    }

    const base = await currentDirectory(invocation.agent, invocation.signal)
    const execBase = await executorDirectory(base, invocation.signal)
    let repoRoot = ''
    if (isolated) {
      const repo = await exec(`git -C ${JSON.stringify(execBase)} rev-parse --show-toplevel`, base, 30_000, invocation.signal)
      repoRoot = repo.exitCode === 0 ? repo.stdout.trim() : ''
      if (repoRoot === '') {
        return { kind: 'error', text: `并行台：当前目录不是 git 仓库，无法开独立分支车道（${clipLine(repo.stderr || repo.failure, ERROR_CLIP)}）` }
      }
    }

    counter += 1
    const laneId = counter
    const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const branch = isolated ? `lanes/${runId}/lane-${laneId}` : ''
    const worktreeRoot = isolated && settings.worktreeRoot.startsWith('/')
      ? settings.worktreeRoot.replace(/\/+$/, '')
      : `${repoRoot}/${settings.worktreeRoot.replace(/\.\//g, '').replace(/\/+$/, '')}`
    const worktree = isolated ? `${worktreeRoot}/${runId}/lane-${laneId}` : base
    // git reports the repository root in the execution world's own path
    // (`/root` here), while the session directory is its mirrored path; the
    // lane is created in the git view and handed to the agent in the session
    // view, where both its bash and its file tools resolve the same place.
    const sameFilesystemRoot = base === repoRoot || base.startsWith(`${repoRoot}/`)
    let agentWorktree = worktree
    if (isolated && !sameFilesystemRoot && worktree.startsWith(repoRoot)) {
      if (base.endsWith(execBase)) {
        // Mirror root plus a subdirectory cwd: map the repository root, not
        // the subdirectory, otherwise `<base>/.dsh/lanes` points one level too
        // deep (e.g. /repo/sub/.dsh instead of /repo/.dsh).
        const hostRepoRoot = `${base.slice(0, base.length - execBase.length)}${repoRoot}`
        agentWorktree = `${hostRepoRoot}${worktree.slice(repoRoot.length)}`
      } else {
        agentWorktree = `${base}${worktree.slice(repoRoot.length)}`
      }
    }
    const lane = {
      id: laneId,
      sessionId: invocation.agent.id,
      agent: invocation.agent,
      mode: isolated ? 'isolated' : 'shared',
      baseDir: base,
      execBase,
      demand,
      demandLabel: clipLine(demand, 28),
      branch,
      containerPath: worktree,
      worktree: agentWorktree,
      state: 'starting',
      settled: false,
      summary: '',
      files: [],
      childId: null,
    }

    // Keep in-workspace lane checkouts out of the repository's own status listing.
    if (isolated && !settings.worktreeRoot.startsWith('/')) {
      const pattern = settings.worktreeRoot.replace(/\.\//g, '').replace(/^\/+/, '')
      const exclude = `gd=$(git -C ${JSON.stringify(execBase)} rev-parse --git-dir) && `
        + `{ grep -qxF ${JSON.stringify(pattern)} "$gd/info/exclude" 2>/dev/null `
        + `|| printf "%s\\n" ${JSON.stringify(pattern)} >> "$gd/info/exclude"; }`
      await exec(exclude, base, 30_000, invocation.signal)
    }

    const added = isolated ? await exec(
      `git -C ${JSON.stringify(execBase)} worktree add -b ${JSON.stringify(branch)} ${JSON.stringify(worktree)} HEAD`,
      base,
      120_000,
      invocation.signal,
    ) : { exitCode: 0, stdout: '', stderr: '' }
    if (added.exitCode !== 0) {
      return { kind: 'error', text: `并行台：git worktree add 失败（${clipLine(added.stderr || added.failure, ERROR_CLIP)}）` }
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), settings.laneTimeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    lane.controller = controller
    lane.timer = timer
    lanes.set(laneId, lane)
    lane.state = 'running'

    try {
      const activationSpec = {
        provider: backend,
        label: `lane-${laneId}`,
        name: `lane-${runId}-${laneId}`,
        prompt: [{ type: 'text', text: lanePrompt(lane) }],
        parent: invocation.agent,
        cwd: agentWorktree,
        signal: typeof AbortSignal.any === 'function'
          ? AbortSignal.any([invocation.signal, controller.signal])
          : controller.signal,
        delivery: 'parent',
        outputSchema: OUTPUT_SCHEMA,
      }
      const activation = backend === 'fork'
        ? await startForkActivation(activationSpec, options.boundarySeq)
        : await subagents.startActivation(activationSpec)
      lane.activation = activation
      lane.childId = activation.childId
      activation.result.then(
        result => settleLane(lane, result, null),
        error => settleLane(lane, null, error),
      )
    } catch (error) {
      clearTimeout(timer)
      lane.state = 'failed'
      lane.settled = true
      if (isolated) {
        // Cleanup must survive cancellation of the operation that failed.
        const cleanupSignal = new AbortController().signal
        await exec(`git -C ${JSON.stringify(execBase)} worktree remove --force ${JSON.stringify(worktree)}`, base, 30_000, cleanupSignal)
        await exec(`git -C ${JSON.stringify(execBase)} branch -D ${JSON.stringify(branch)}`, base, 30_000, cleanupSignal)
      }
      return {
        kind: 'error',
        text: `并行台：车道启动失败（${clipLine(error instanceof Error ? error.message : String(error), ERROR_CLIP)}）`,
      }
    }

    return {
      kind: 'success',
      laneId,
      text: [
        `并行台：车道 #${laneId} 已在后台启动 · ${isolated ? branch : '同一工作区（聚焦原分支）'}`,
        isolated ? `worktree: ${worktree}` : `目录: ${base}`,
        '它不会占用当前对话；结束时系统会在此会话里发一条完成通知。/p 查看全部车道。',
      ].join('\n'),
    }
    } finally {
      reservations.delete(invocation.agent.id)
    }
  }

  /** Extract the plain-text demand from one durable queued user message. */
  function messageText(message) {
    if (!message || !Array.isArray(message.content)) return ''
    return message.content
      .filter(block => block && block.type === 'text' && typeof block.text === 'string')
      .map(block => block.text)
      .join('\n')
      .trim()
  }

  /**
   * Ask a cheap child to judge whether this request needs code edits and
   * whether those edits would collide with work already in progress. It reads
   * the live working tree itself, so uncommitted edits are visible evidence.
   * A null answer means the judgement could not be made.
   */
  async function judgeDemand(agent, demand, signal, boundarySeq) {
    if (!subagents) return null
    const base = await currentDirectory(agent, signal)
    const execBase = await executorDirectory(base, signal)
    try {
      // Fork (not spawn) so the judge sees the completed turns that gave the
      // queued message its meaning — e.g. "yes, clean it all up" is a request
      // to act on the immediately preceding offer, not a request to add a
      // "clear all" feature to the plugin.
      const activation = await startForkActivation({
        label: 'lanes-judge',
        parent: agent,
        cwd: base,
        signal,
        delivery: 'caller',
        outputSchema: JUDGE_SCHEMA,
        prompt: [{ type: 'text', text: [
          '你是并行台的判定器。只做判断，不改任何文件。',
          '',
          `排队中的新需求：${demand}`,
          `会话目录（文件工具视角）：${base}`,
          `bash 执行目录（git 操作视角）：${execBase}`,
          '',
          '请只用 bash 做只读检查，并且所有 git 命令都显式使用执行目录：',
          `1. \`git -C ${JSON.stringify(execBase)} rev-parse --show-toplevel\`（判断是否 git 仓库）`,
          `2. 如果是仓库：\`git -C ${JSON.stringify(execBase)} status --porcelain\` 与 \`git -C ${JSON.stringify(execBase)} diff --stat\`，看清有哪些未提交改动`,
          '注意：文件工具看到的会话目录与 bash 的 pwd 可能不是同一路径；以 bash 执行目录为准。',
          '',
          '然后判断两件事并调用结构化结果工具回报：',
          '- needsCode：这个需求是否需要修改工作区里的代码/文件。纯查询、阅读、解释、总结类需求填 false。',
          '- conflict：如果现在动手改，是否会和上面看到的未提交改动（也就是正在进行中的工作）冲突。',
          '  规则：需求要改的文件与未提交改动高度重叠 → true；只读/无关文件 → false；不确定时取 true（宁可隔离）。',
          '- reason：一句话说明理由。',
        ].join('\n') }],
      }, boundarySeq)
      const result = await Promise.resolve(activation.result)
      try { void activation.dispose().catch(() => {}) } catch { /* ignore */ }
      const structured = result && typeof result === 'object' ? result.structured : undefined
      if (!structured || typeof structured !== 'object') return null
      return {
        needsCode: structured.needsCode === true,
        conflict: structured.conflict === true,
        reason: typeof structured.reason === 'string' ? clipLine(structured.reason, 120) : '',
      }
    } catch {
      return null
    }
  }

  /**
   * Tri-state repository probe: true = repo, false = definitely not a repo,
   * null = the probe itself failed (timeout/cancel/infrastructure error).
   */
  async function repositoryState(agent, signal) {
    const base = await currentDirectory(agent, signal)
    const dir = await executorDirectory(base, signal)
    const probe = await exec(`git -C ${JSON.stringify(dir)} rev-parse --show-toplevel`, base, 30_000, signal)
    if (probe.exitCode === 0 && probe.stdout.trim() !== '') return true
    if (probe.exitCode === null) return null
    return false
  }

  /**
   * Create one race candidate's checkout. Each candidate gets its own branch
   * so failures never touch the main tree.
   */
  async function createRaceWorktree(base, repoRoot, runId, index) {
    const branch = `farmers/race/${runId}/lane-${index + 1}`
    const root = settings.worktreeRoot.startsWith('/')
      ? settings.worktreeRoot.replace(/\/+$/, '')
      : `${repoRoot}/${settings.worktreeRoot.replace(/\.\//g, '').replace(/\/+$/, '')}`
    const containerPath = `${root}/${runId}/lane-${index + 1}`
    const sameFilesystemRoot = base === repoRoot || base.startsWith(`${repoRoot}/`)
    const agentPath = !sameFilesystemRoot && containerPath.startsWith(repoRoot)
      ? `${base}${containerPath.slice(repoRoot.length)}`
      : containerPath
    const added = await exec(
      `git worktree add -b ${JSON.stringify(branch)} ${JSON.stringify(containerPath)} HEAD`,
      base,
      120_000,
    )
    if (added.exitCode !== 0) return null
    return { branch, containerPath, agentPath }
  }

  /** Smallest-diff comparison used to pick the adopted candidate. */
  async function changedLines(dir) {
    const stat = await exec('git diff --shortstat HEAD', dir, 30_000)
    const numbers = stat.stdout.match(/\d+/g)
    if (numbers === null) return 0
    return numbers.map(Number).reduce((sum, value) => sum + value, 0)
  }

  /**
   * Race several candidate lanes on one demand: different models and/or
   * different prompts, each on its own branch. The smallest passing candidate
   * is merged back; the rest keep their branches for inspection.
   */
  async function raceRun(invocation, spec, signal) {
    const subagents = ctx.get('subagents')
    if (!subagents) return { ok: false, text: 'subagents 服务不可用' }
    if (!ctx.shell) return { ok: false, text: 'shell 服务不可用' }

    const lanes = Array.isArray(spec.lanes) ? spec.lanes : []
    if (lanes.length < 2 || lanes.length > 4) return { ok: false, text: '竞速需要 2–4 条车道' }
    for (const lane of lanes) {
      if (!lane || typeof lane.provider !== 'string' || typeof lane.model !== 'string'
        || lane.provider.trim() === '' || lane.model.trim() === '') {
        return { ok: false, text: '每条车道都需要 provider 与 model' }
      }
    }

    const base = await currentDirectory(invocation.agent, signal)
    const repo = await exec('git rev-parse --show-toplevel', base, 30_000, signal)
    const repoRoot = repo.exitCode === 0 ? repo.stdout.trim() : ''
    if (repoRoot === '') return { ok: false, text: '竞速需要 git 仓库（每条车道要独立分支）' }

    const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 4)}`
    const started = []
    for (const [index, lane] of lanes.entries()) {
      const slot = await createRaceWorktree(base, repoRoot, runId, index)
      if (slot === null) {
        await finishRace(invocation.agent, runId, started, base, `第 ${index + 1} 条车道的 worktree 创建失败`)
        return { ok: false, text: 'worktree 创建失败' }
      }
      started.push({ index, spec: lane, ...slot, passed: false, summary: '' })
    }

    const promptText = lanePrompt({
      mode: 'isolated',
      demand: spec.demand,
      contract: spec.contract,
      worktree: started[0].agentPath,
      branch: started[0].branch,
    })

    // Detached execution: the command returns immediately and the outcome
    // arrives as a follow-up notice in the session.
    void (async () => {
      const candidates = started.map(candidate => {
        const turn = Promise.resolve().then(() => subagents.startActivation({
          provider: 'fork',
          label: `race-${runId}-${candidate.index + 1}`,
          parent: invocation.agent,
          cwd: candidate.agentPath,
          signal,
          delivery: 'caller',
          agentOptions: { provider: candidate.spec.provider, model: candidate.spec.model },
          outputSchema: OUTPUT_SCHEMA,
          prompt: [{
            type: 'text',
            text: candidate.spec.prompt && candidate.spec.prompt.trim() !== ''
              ? `${promptText}\n\n本车道的额外策略：${candidate.spec.prompt}`
              : promptText,
          }],
        }).catch(() => null))
        return { candidate, turn }
      })
      for (const entry of candidates) {
        const activation = await entry.turn
        if (activation === null) {
          entry.candidate.summary = '车道启动失败'
          continue
        }
        try {
          const result = await Promise.resolve(activation.result)
          try { void activation.dispose().catch(() => {}) } catch { /* ignore */ }
          const structured = result && typeof result === 'object' ? result.structured : undefined
          entry.candidate.passed = Boolean(structured && structured.passed === true && result.stopReason === 'completed')
          entry.candidate.summary = structured && typeof structured.summary === 'string' ? structured.summary : ''
          entry.candidate.diff = await changedLines(entry.candidate.agentPath)
        } catch (error) {
          entry.candidate.summary = clipLine(error instanceof Error ? error.message : String(error), 160)
        }
      }
      await finishRace(invocation.agent, runId, started, base, null)
    })()

    return { ok: true, text: `竞速已启动：${lanes.length} 条车道 · runId ${runId}` }
  }

  /** Rank, adopt the smallest passing candidate, and post the outcome notice. */
  async function finishRace(agent, runId, candidates, base, failure) {
    let adopted = null
    if (failure === null) {
      const passing = candidates.filter(candidate => candidate.passed)
        .sort((a, b) => (a.diff ?? 0) - (b.diff ?? 0))
      adopted = passing.length > 0 ? passing[0] : null
      if (adopted !== null) {
        const committed = await exec('git add -A', adopted.agentPath, 120_000)
        if (committed.exitCode === 0) {
          await exec('git commit -q -m "farmers race candidate"', adopted.agentPath, 120_000)
          const merged = await exec(`git merge --no-ff ${adopted.branch} --no-edit`, base, 120_000)
          if (merged.exitCode !== 0) {
            await exec('git merge --abort', base, 60_000)
            adopted.mergeConflict = true
          } else {
            adopted.merged = true
            await exec(`git worktree remove --force ${JSON.stringify(adopted.containerPath)}`, base, 60_000)
            await exec(`git branch -D ${JSON.stringify(adopted.branch)}`, base, 30_000)
          }
        }
      }
    }

    const lines = [
      failure === null
        ? `竞速结果 · runId ${runId}`
        : `竞速失败 · runId ${runId}：${failure}`,
    ]
    for (const candidate of candidates) {
      const state = candidate.mergeConflict === true ? '需手动解冲突'
        : candidate.passed ? '通过' : '未通过'
      lines.push(`lane ${candidate.index + 1} · ${candidate.spec.provider}/${candidate.spec.model} · ${state} · +${candidate.diff ?? 0} 行`)
    }
    lines.push(adopted === null
      ? '没有车道通过，分支与 worktree 已保留'
      : `已采纳 lane ${adopted.index + 1}（${adopted.branch}）${adopted.mergeConflict === true ? '，合并冲突已 abort，需手动处理' : '，已合入主分支'}`)
    try {
      agent.followup({
        content: [{ type: 'text', text: lines.join('\n') }],
        source: { kind: 'farmers', form: 'notice', summary: `race ${runId}` },
      })
    } catch {
      // A notice failure must not lose the race record already written to git.
    }
  }

  /**
   * Promote one exact queued message into a lane. The queue occurrence is
   * removed before any asynchronous work, so the running turn cannot claim
   * it between the click and the hand-off.
   */
  async function promoteQueued(sessionId, messageId, signal) {
    const agents = ctx.get('agents')
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    if (!agent) return { ok: false, text: '会话当前不在线，无法转移排队消息。' }
    const queue = agent.inbox && Array.isArray(agent.inbox.nextTurn) ? agent.inbox.nextTurn : []
    const index = queue.findIndex(message => message && message.id === messageId)
    if (index < 0) return { ok: false, text: '这条消息已不在排队队列中（可能已被执行或移除）。' }
    const message = queue[index]
    if (Array.isArray(message.content) && message.content.some(block => block && block.type !== 'text')) {
      return { ok: false, text: '这条消息包含附件，暂时只能并行转移纯文本需求。' }
    }
    const text = messageText(message)
    if (text === '') return { ok: false, text: '这条消息没有可执行的文本。' }
    const demand = text
    // Synchronous click-time cut. Later turns completed while the judge or
    // worktree setup runs must not leak into this lane's context.
    const boundarySeq = agent.session && Number.isSafeInteger(agent.session.seq) ? agent.session.seq : -1
    pendingPromotions.add(sessionId)

    try {
      agent.inbox.remove(message.id)
      const judgement = await judgeDemand(agent, demand, signal, boundarySeq)
      const needsCode = judgement === null ? true : judgement.needsCode
      const conflict = judgement === null ? true : judgement.conflict
      let mode = 'shared'
      if (judgement !== null && needsCode && conflict) mode = 'isolated'
      if (mode === 'isolated' || judgement === null) {
        const repoState = await repositoryState(agent, signal)
        if (repoState === null) throw new Error('无法确认 git 仓库状态，已停止并行推进以避免覆盖主工作树')
        if (mode === 'isolated' && repoState !== true) {
          throw new Error('判定需要隔离，但当前目录不是 git 仓库；原消息已放回队列')
        }
        if (judgement === null) mode = repoState === true ? 'isolated' : 'shared'
      }
      // `fork` seeds the child with the parent's completed-turn prefix and
      // excludes the in-flight turn, exactly matching "start from the end of
      // the previous turn" without copying partial work into the lane.
      const result = await startLane({ agent, signal }, demand, { backend: 'fork', mode, boundarySeq })
      if (result.kind === 'error') throw new Error(result.text)
      return { ok: true, laneId: result.laneId, text: result.text }
    } catch (error) {
      // The inbox API has no splice-and-wake operation. Restore the exact
      // message through the normal admission path so an idle agent also runs.
      try {
        if (typeof agent.status === 'string' && agent.status === 'idle') {
          agent.followup({ content: message.content, source: message.source })
        } else {
          agent.inbox.splice('next-turn', Math.min(index, agent.inbox.nextTurn.length), 0, [message])
        }
      } catch {
        // The original message remains in the log even if restoration fails.
      }
      return { ok: false, text: `${error instanceof Error ? error.message : String(error)} 原消息已尝试放回队列；若未恢复，请重发该消息。` }
    } finally {
      pendingPromotions.delete(sessionId)
    }
  }

  /** Whether this session still has a lane that the main turn should wait for. */
  function hasActiveLanes(sessionId) {
    return pendingPromotions.has(sessionId) || reservations.has(sessionId)
      || [...lanes.values()].some(lane => lane.sessionId === sessionId
      && (lane.state === 'starting' || lane.state === 'running' || lane.state === 'merging'))
  }

  /**
   * Keep the main turn open while its lanes run. If a lane sends a question or
   * other fresh input to the parent, yield immediately so the parent can
   * answer it; the next turn-stopping pass will wait again.
   */
  ctx.effect(() => ctx.on('agent/turn-stopping', async payload => {
    const agent = payload && payload.agent
    if (!agent || !hasActiveLanes(agent.id)) return
    if (!subagents || typeof subagents.waitForTreeWork !== 'function') return
    if (payload.signal && payload.signal.aborted) return
    while (hasActiveLanes(agent.id)) {
      if (payload.signal && payload.signal.aborted) return
      if (agent.inbox && (agent.inbox.nextStep.length > 0 || agent.inbox.nextTurn.length > 0)) return
      await Promise.race([
        Promise.resolve().then(() => subagents.waitForTreeWork(agent)).catch(() => false),
        new Promise(resolve => setTimeout(resolve, 200)),
      ])
      // `waitForTreeWork` may resolve immediately for an idle tree; always
      // yield once so the loop cannot spin in a microtask starvation cycle.
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }))

  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: '起一条后台车道并行推进需求（需要隔离时自动新开分支，不排队、不新建会话）',
    input: { hint: '需求' },
    handler: async invocation => {
      const raw = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
      if (raw === '') return { kind: 'success', text: boardText(invocation.agent.id) }

      // `/p !diag` reports every value the lane path depends on, so a failing
      // run can be diagnosed from the command result alone.
      if (raw === '!diag') {
        const base = await currentDirectory(invocation.agent, invocation.signal)
        const probe = await exec('pwd; git rev-parse --show-toplevel', base, 30_000)
        const subagents = ctx.get('subagents')
        return {
          kind: 'success',
          text: [
            '并行台诊断',
            `session cwd: ${base}`,
            `shell: ${ctx.shell ? 'ok' : 'missing'}`,
            `subagents: ${subagents ? 'ok' : 'missing'}`,
            `worktreeRoot(配置): ${settings.worktreeRoot}`,
            `probe exit: ${probe.exitCode === null ? 'null' : probe.exitCode}`,
            `probe stdout: ${clipLine(probe.stdout, 300)}`,
            `probe stderr: ${clipLine(probe.stderr, ERROR_CLIP)}`,
            `probe failure: ${clipLine(probe.failure, ERROR_CLIP)}`,
          ].join('\n'),
        }
      }

      const demand = raw.trim()
      if (demand === '') return { kind: 'error', text: `并行台：需求为空。${USAGE}` }
      const boundarySeq = invocation.agent.session && Number.isSafeInteger(invocation.agent.session.seq)
        ? invocation.agent.session.seq
        : -1
      return startLane(invocation, demand, { boundarySeq })
    },
  }))

  // Hidden browser-action command. The ticket strip calls the ordinary
  // commands Remote endpoint, which supplies the exact live Agent and keeps
  // the action in the session's durable command lifecycle.
  ctx.effect(() => ctx.commands.register({
    name: 'lanes-promote',
    description: '将一条指定 id 的排队消息转为并行车道',
    input: { hint: 'messageId' },
    handler: async invocation => {
      const messageId = typeof invocation.rawInput === 'string' ? invocation.rawInput.trim() : ''
      if (messageId === '') return { kind: 'error', text: '缺少排队消息 id。' }
      const result = await promoteQueued(invocation.agent.id, messageId, invocation.signal)
      if (!result.ok) return { kind: 'error', text: result.text }
      return { kind: 'success', text: `laneId=${result.laneId === null ? '' : result.laneId}\n${result.text}` }
    },
  }))

  ctx.effect(() => ctx.commands.register({
    name: 'lanes-status',
    description: '读取当前会话的并行车道状态',
    handler: invocation => ({
      kind: 'success',
      text: JSON.stringify({
        lanes: [...lanes.values()]
          .filter(lane => lane.sessionId === invocation.agent.id)
          .map(lane => ({
            id: lane.id,
            demand: lane.demand,
            label: lane.demandLabel,
            branch: lane.branch,
            merged: lane.merged === true,
            mergeError: typeof lane.mergeError === 'string' ? lane.mergeError : '',
            worktree: typeof lane.worktree === 'string' ? lane.worktree : '',
            worktreeRemoved: lane.worktreeRemoved === true,
            state: lane.state,
            summary: lane.summary,
          })),
      }),
    }),
  }))

  // 需求二（竞速）暂时搁置：createRaceWorktree / raceRun / finishRace 三个
  // 函数已写好但未注册任何入口，恢复时重新挂一条命令即可。
}
