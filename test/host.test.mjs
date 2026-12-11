import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, access, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const pluginUrl = new URL('../index.js', import.meta.url).href
const { apply } = await import(pluginUrl)

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function makeRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'queue-pro-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.name', 'Queue Pro Test')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  await writeFile(join(dir, 'a.txt'), 'base\n')
  git(dir, 'add', 'a.txt')
  git(dir, 'commit', '-q', '-m', 'base')
  return dir
}

async function makePlainDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'queue-pro-plain-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

class ShellMock {
  calls = []
  resolve(request) {
    return { onExpiry: 'kill', stdoutMaxBytes: 256 * 1024, sandboxPolicy: undefined, ...request }
  }
  async execute(spec) {
    this.calls.push(spec)
    try {
      const { stdout, stderr } = await execFileAsync('bash', ['-c', spec.command], {
        cwd: spec.workdir,
        timeout: spec.timeoutMs,
        maxBuffer: 1024 * 1024,
        signal: spec.signal,
      })
      return {
        result: async () => ({
          exitCode: 0,
          stdout: { text: stdout },
          stderr: { text: stderr },
          timedOut: false,
          aborted: false,
        }),
      }
    } catch (error) {
      return {
        result: async () => ({
          exitCode: Number.isSafeInteger(error.code) ? error.code : 1,
          stdout: { text: error.stdout || '' },
          stderr: { text: error.stderr || String(error.message || error) },
          timedOut: false,
          aborted: false,
        }),
      }
    }
  }
}

function message(id, text) {
  return {
    id,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
}

function makeAgent(queue) {
  return {
    id: 'session-1',
    status: 'running',
    session: { seq: 0, readEvents: async () => [] },
    followups: [],
    inbox: {
      nextTurn: queue,
      nextStep: [],
      remove(id) {
        const index = this.nextTurn.findIndex(item => item.id === id)
        if (index < 0) return false
        this.nextTurn.splice(index, 1)
        return true
      },
      splice(target, start, deleteCount, inserted) {
        assert.equal(target, 'next-turn')
        this.nextTurn.splice(start, deleteCount, ...inserted)
      },
    },
    followup(value) {
      this.followups.push(value)
    },
  }
}

function makeSubagents({ judge, lane, waitForTreeWork } = {}) {
  const calls = []
  return {
    calls,
    registerProvider(provider) {
      this.provider = provider
      return () => {}
    },
    waitForTreeWork: waitForTreeWork || (async () => false),
    async startActivation(spec) {
    calls.push(spec)
    if (this.provider && typeof this.provider.prepareContinuable === 'function' && spec.childId) {
      const prepared = await this.provider.prepareContinuable({
        sessionId: spec.childId,
        parent: spec.parent,
        signal: spec.signal,
      })
      spec.seed = prepared.seed || []
    }
    const isJudge = spec.label === 'lanes-judge'
    const handler = isJudge ? judge : lane
      const value = handler ? handler(spec) : { stopReason: 'completed', structured: { summary: 'ok', files: [] } }
      if (value instanceof Error) throw value
      return {
        childId: `child-${calls.length}`,
        result: Promise.resolve(value),
        dispose: async () => {},
      }
    },
  }
}

function makeContext({ dir, subagents, agent }) {
  const commands = new Map()
  const effects = []
  const listeners = new Map()
  const ctx = {
    shell: new ShellMock(),
    get(name) {
      if (name === 'workingDirectory') return { ensure: async () => dir, defaultDirectory: dir }
      if (name === 'subagents') return subagents
      if (name === 'agents') return { get: id => (id === agent.id ? agent : undefined) }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    on(name, listener) {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => commands.delete(definition.name)
      },
    },
  }
  return { ctx, commands, effects, listeners }
}

async function invoke(commands, name, rawInput, agent, signal = new AbortController().signal) {
  const definition = commands.get(name)
  assert.ok(definition, `command ${name} should be registered`)
  return definition.handler({
    commandId: 'cmd-1',
    agent,
    rawInput,
    attachments: [],
    signal,
  })
}

async function waitForState(commands, agent, predicate, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const result = await invoke(commands, 'lanes-status', '', agent)
    const value = JSON.parse(result.text)
    if (value.lanes.some(predicate)) return value.lanes.find(predicate)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for lane state')
}

test('registers queue commands but no race entry', async () => {
  const dir = await makePlainDir(test)
  const agent = makeAgent([])
  const subagents = makeSubagents()
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  assert.deepEqual([...commands.keys()].sort(), ['lanes-promote', 'lanes-status', 'p'])
})

test('judge uses fork so it inherits completed conversation context', async t => {
  const dir = await makeRepo(t)
  const queued = message('m1', 'yes, clean it all up')
  const agent = makeAgent([queued])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: false, conflict: false, reason: 'contextual reply' } }),
    lane: async () => ({ stopReason: 'completed', structured: { summary: 'done', files: [] } }),
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'success')
  assert.equal(subagents.calls[0].provider, 'queue-pro-fork')
  assert.equal(subagents.calls[0].label, 'lanes-judge')
  assert.equal(subagents.calls[1].provider, 'queue-pro-fork')
  assert.match(subagents.calls[1].prompt[0].text, /yes, clean it all up/)
})

test('non-code request runs shared without requiring git', async t => {
  const dir = await makePlainDir(t)
  const queued = message('m1', 'explain this directory')
  const agent = makeAgent([queued])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: false, conflict: false, reason: 'read only' } }),
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /同一工作区/)
  assert.equal(subagents.calls[1].cwd, dir)
  assert.doesNotMatch(subagents.calls[1].prompt[0].text, /git worktree/)
  assert.equal(ctx.shell.calls.some(call => call.command.includes('worktree add')), false)
  assert.equal(agent.inbox.nextTurn.length, 0)
})

test('code request without conflict stays on the current branch and workspace', async t => {
  const dir = await makeRepo(t)
  const queued = message('m1', 'update a.txt')
  const agent = makeAgent([queued])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: false, reason: 'different file' } }),
    lane: async spec => {
      await writeFile(join(spec.cwd, 'a.txt'), 'lane change\n')
      return { stopReason: 'completed', structured: { summary: 'updated', files: ['a.txt'] } }
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /同一工作区/)
  assert.equal(subagents.calls[1].cwd, dir)
  assert.equal(ctx.shell.calls.some(call => call.command.includes('worktree add')), false)
  await waitForState(commands, agent, lane => lane.state === 'done')
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'lane change\n')
  assert.equal(git(dir, 'status', '--porcelain', 'a.txt'), 'M a.txt')
})

test('conflicting code request gets an isolated branch, merges, and cleans up', async t => {
  const dir = await makeRepo(t)
  const queued = message('m1', 'update a.txt')
  const agent = makeAgent([queued])
  let laneCwd = ''
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: async spec => {
      laneCwd = spec.cwd
      await writeFile(join(spec.cwd, 'a.txt'), 'lane change\n')
      return { stopReason: 'completed', structured: { summary: 'updated', files: ['a.txt'] } }
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /lanes\//)
  assert.notEqual(laneCwd, dir)
  const lane = await waitForState(commands, agent, item => item.state === 'merged')
  assert.equal(lane.merged, true)
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'lane change\n')
  await assert.rejects(access(laneCwd))
  assert.equal(git(dir, 'branch', '--list', 'lanes/*'), '')
  assert.equal(git(dir, 'status', '--porcelain'), '')
})

test('merge conflict aborts and preserves the isolated worktree', async t => {
  const dir = await makeRepo(t)
  const queued = message('m1', 'update a.txt')
  const agent = makeAgent([queued])
  let releaseLane
  let laneCwd = ''
  const laneResult = new Promise(resolve => { releaseLane = resolve })
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: async spec => {
      laneCwd = spec.cwd
      await writeFile(join(spec.cwd, 'a.txt'), 'lane change\n')
      return laneResult
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'success')
  await writeFile(join(dir, 'a.txt'), 'main change\n')
  git(dir, 'add', 'a.txt')
  git(dir, 'commit', '-q', '-m', 'main change')
  releaseLane({ stopReason: 'completed', structured: { summary: 'updated', files: ['a.txt'] } })
  const lane = await waitForState(commands, agent, item => item.state === 'done' && typeof item.summary === 'string')
  assert.equal(lane.merged, false)
  await access(laneCwd)
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'main change\n')
  assert.equal(git(dir, 'status', '--porcelain'), '')
  assert.throws(() => git(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'))
  assert.equal(git(dir, 'branch', '--list', 'lanes/*').includes('lanes/'), true)
})

test('lane startup failure restores the exact queued message', async t => {
  const dir = await makeRepo(t)
  const queued = message('m1', 'update a.txt')
  const agent = makeAgent([queued])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: () => { throw new Error('activation failed') },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /activation failed/)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(agent.inbox.nextTurn[0].id, 'm1')
  assert.equal(ctx.shell.calls.some(call => call.command.includes('worktree add')), true)
  assert.equal(ctx.shell.calls.some(call => call.command.includes('worktree remove')), true)
})

test('attachment messages are rejected without touching the queue', async t => {
  const dir = await makePlainDir(t)
  const queued = {
    id: 'm1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'look' }, { type: 'image', attachment: { attachmentId: 'a1' } }],
  }
  const agent = makeAgent([queued])
  const subagents = makeSubagents()
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /附件/)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(subagents.calls.length, 0)
})

test('judge failure falls back to shared outside git and isolated inside git', async t => {
  const plain = await makePlainDir(t)
  const agent1 = makeAgent([message('m1', 'do something')])
  const subagents1 = makeSubagents({ judge: async () => new Error('judge unavailable') })
  const first = makeContext({ dir: plain, subagents: subagents1, agent: agent1 })
  apply(first.ctx, {})
  const result1 = await invoke(first.commands, 'lanes-promote', 'm1', agent1)
  assert.equal(result1.kind, 'success')
  assert.match(result1.text, /同一工作区/)
  await waitForState(first.commands, agent1, lane => lane.state === 'done')

  const repo = await makeRepo(t)
  const agent2 = makeAgent([message('m2', 'do something')])
  const subagents2 = makeSubagents({ judge: async () => new Error('judge unavailable') })
  const second = makeContext({ dir: repo, subagents: subagents2, agent: agent2 })
  apply(second.ctx, {})
  const result2 = await invoke(second.commands, 'lanes-promote', 'm2', agent2)
  assert.equal(result2.kind, 'success')
  assert.match(result2.text, /lanes\//)
  await waitForState(second.commands, agent2, lane => lane.state === 'merged')
})

test('aborted child is failed and never merged', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([message('m1', 'update a.txt')])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: async () => ({ stopReason: 'aborted', structured: { summary: 'partial', files: ['a.txt'] } }),
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  await invoke(commands, 'lanes-promote', 'm1', agent)
  const lane = await waitForState(commands, agent, item => item.state === 'failed')
  assert.match(lane.summary, /aborted/)
  assert.equal(ctx.shell.calls.some(call => call.command.includes('merge --no-ff')), false)
})

test('queue contract has no acceptance fields and /p treats pipes as literal text', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([])
  let lanePrompt = ''
  const subagents = makeSubagents({
    lane: async spec => {
      lanePrompt = spec.prompt[0].text
      return { stopReason: 'completed', structured: { summary: 'done', files: [] } }
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'p', 'hello | world', agent)
  assert.equal(result.kind, 'success')
  assert.match(lanePrompt, /hello \| world/)
  assert.doesNotMatch(lanePrompt, /验收/)
  await waitForState(commands, agent, lane => lane.state === 'merged')
  const status = await invoke(commands, 'lanes-status', '', agent)
  const value = JSON.parse(status.text)
  assert.equal('passed' in value.lanes[0], false)
  assert.equal('contract' in value.lanes[0], false)
  assert.equal('command' in value.lanes[0], false)
  assert.equal('exitCode' in value.lanes[0], false)
})

test('commit message never interpolates demand text into the shell', async t => {
  const dir = await makeRepo(t)
  const marker = join(tmpdir(), `queue-pro-injected-${process.pid}`)
  await rm(marker, { force: true })
  t.after(() => rm(marker, { force: true }))
  const agent = makeAgent([message('m1', `update $(touch ${marker})`)])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: async spec => {
      await writeFile(join(spec.cwd, 'a.txt'), 'safe change\n')
      return { stopReason: 'completed', structured: { summary: 'updated', files: ['a.txt'] } }
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  await invoke(commands, 'lanes-promote', 'm1', agent)
  await waitForState(commands, agent, lane => lane.state === 'merged')
  await assert.rejects(access(marker))
})

test('lane questions are routed through send_message instead of ask_user_question', async t => {
  const dir = await makePlainDir(t)
  const agent = makeAgent([message('m1', 'explain this')])
  let prompt = ''
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: false, conflict: false, reason: 'read only' } }),
    lane: async spec => {
      prompt = spec.prompt[0].text
      return { stopReason: 'completed', structured: { summary: 'done', files: [] } }
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.match(prompt, /send_message/)
  assert.match(prompt, /ask_user_question（子代理调用会被拒绝）/)
})

test('pre-existing MERGE_HEAD is never aborted by an automatic lane merge', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([message('m1', 'update a.txt')])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: async spec => {
      await writeFile(join(spec.cwd, 'a.txt'), 'lane change\n')
      return { stopReason: 'completed', structured: { summary: 'updated', files: ['a.txt'] } }
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  // Simulate a merge already in progress before the lane finishes.
  await writeFile(join(dir, '.git', 'MERGE_HEAD'), `${git(dir, 'rev-parse', 'HEAD')}\n`)
  apply(ctx, {})
  await invoke(commands, 'lanes-promote', 'm1', agent)
  const lane = await waitForState(commands, agent, item => item.state === 'done' && item.mergeError !== '')
  assert.match(lane.mergeError, /已有进行中的合并/)
  assert.equal(git(dir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'), git(dir, 'rev-parse', 'HEAD'))
  assert.equal(ctx.shell.calls.some(call => call.command.includes('merge --abort')), false)
})

test('isolated judgement fails closed when the repository probe fails', async t => {
  const dir = await makeRepo(t)
  const queued = message('m1', 'update a.txt')
  const agent = makeAgent([queued])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  const original = ctx.shell.execute.bind(ctx.shell)
  ctx.shell.execute = async spec => {
    if (spec.command.includes('rev-parse --show-toplevel')) {
      return { result: async () => ({ exitCode: null, stdout: { text: '' }, stderr: { text: '' }, timedOut: false, aborted: false, failure: 'probe failed' }) }
    }
    return original(spec)
  }
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /无法确认 git 仓库状态/)
  assert.equal(agent.inbox.nextTurn[0].id, 'm1')
  assert.equal(ctx.shell.calls.some(call => call.command.includes('worktree add')), false)
  assert.equal(subagents.calls.length, 1)
})

test('startup cleanup uses a fresh signal after cancellation', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([message('m1', 'update a.txt')])
  const controller = new AbortController()
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: () => {
      controller.abort()
      throw new Error('cancelled')
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent, controller.signal)
  assert.equal(result.kind, 'error')
  const cleanupCalls = ctx.shell.calls.filter(call => call.command.includes('worktree remove') || call.command.includes('branch -D'))
  assert.ok(cleanupCalls.length >= 2)
  assert.ok(cleanupCalls.every(call => call.signal && call.signal.aborted === false))
})

test('mirrored subdirectory cwd maps the worktree from the repository root', async t => {
  const repo = await makeRepo(t)
  const execBase = join(repo, 'sub')
  await mkdir(execBase)
  const base = join(tmpdir(), `queue-pro-mirror-${process.pid}`, repo, 'sub')
  await mkdir(base, { recursive: true })
  t.after(() => rm(join(tmpdir(), `queue-pro-mirror-${process.pid}`), { recursive: true, force: true }))
  const agent = makeAgent([message('m1', 'update a.txt')])
  let laneCwd = ''
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: async spec => {
      laneCwd = spec.cwd
      return { stopReason: 'completed', structured: { summary: 'noop', files: [] } }
    },
  })
  const { ctx, commands } = makeContext({ dir: base, subagents, agent })
  const original = ctx.shell.execute.bind(ctx.shell)
  ctx.shell.execute = async spec => {
    if (spec.command === 'pwd') {
      return { result: async () => ({ exitCode: 0, stdout: { text: `${execBase}\n` }, stderr: { text: '' }, timedOut: false, aborted: false }) }
    }
    return original(spec)
  }
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'success')
  const expectedRoot = `${base.slice(0, base.length - execBase.length)}${repo}`
  assert.ok(laneCwd.startsWith(`${expectedRoot}/.dsh/lanes/`), laneCwd)
  await waitForState(commands, agent, lane => lane.state === 'merged')
})

test('judge and lane both use the click-time completed-turn boundary', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([message('m1', 'continue')])
  agent.session.seq = 3
  agent.session.readEvents = async () => [
    { seq: 0, type: 'turn/start' },
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'turn/end' },
    { seq: 3, type: 'user/message' },
    { seq: 4, type: 'turn/end' },
  ]
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: false, conflict: false, reason: 'read only' } }),
    lane: async () => ({ stopReason: 'completed', structured: { summary: 'done', files: [] } }),
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'lanes-promote', 'm1', agent)
  assert.equal(result.kind, 'success')
  assert.deepEqual(subagents.calls[0].seed.map(event => event.seq), [0, 1, 2])
  assert.deepEqual(subagents.calls[1].seed.map(event => event.seq), [0, 1, 2])
})

test('main turn stays open until its lane finishes', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([])
  let release
  const gate = new Promise(resolve => { release = resolve })
  const subagents = makeSubagents({ lane: () => gate, waitForTreeWork: () => gate })
  const { ctx, commands, listeners } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  await invoke(commands, 'p', 'update a.txt', agent)
  const listener = listeners.get('agent/turn-stopping')
  assert.equal(typeof listener, 'function')
  let settled = false
  const waiting = listener({ agent, turn: 1, signal: new AbortController().signal }).then(() => { settled = true })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(settled, false)
  release({ stopReason: 'completed', structured: { summary: 'done', files: [] } })
  await waiting
  await waitForState(commands, agent, lane => lane.state === 'merged')
})

test('/p uses the click-time fork provider and boundary', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([])
  // seq 1 is the click point: only the turn ending at seq 0 may be inherited.
  agent.session.seq = 1
  agent.session.readEvents = async () => [
    { seq: 0, type: 'turn/end' },
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'turn/end' },
  ]
  const subagents = makeSubagents({
    lane: async () => ({ stopReason: 'completed', structured: { summary: 'ok', files: [] } }),
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  apply(ctx, {})
  const result = await invoke(commands, 'p', 'update a.txt', agent)
  assert.equal(result.kind, 'success')
  assert.equal(subagents.calls[0].provider, 'queue-pro-fork')
  assert.deepEqual(subagents.calls[0].seed.map(event => event.seq), [0])
})

test('a lane still merging occupies a concurrency slot', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([])
  let release
  const gate = new Promise(resolve => { release = resolve })
  const subagents = makeSubagents({
    lane: async () => ({ stopReason: 'completed', structured: { summary: 'ok', files: [] } }),
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  const original = ctx.shell.execute.bind(ctx.shell)
  ctx.shell.execute = async spec => {
    if (spec.command.includes('add -A')) await gate
    return original(spec)
  }
  apply(ctx, { maxLanes: 1 })
  const first = await invoke(commands, 'p', 'update a.txt', agent)
  assert.equal(first.kind, 'success')
  await waitForState(commands, agent, lane => lane.state === 'merging')
  const second = await invoke(commands, 'p', 'update b.txt', agent)
  assert.equal(second.kind, 'error')
  assert.match(second.text, /已达并行上限/)
  release()
  await waitForState(commands, agent, lane => lane.state === 'merged', 10000)
})

test('commit failure notifies the session instead of failing silently', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([message('m1', 'update a.txt')])
  const subagents = makeSubagents({
    judge: async () => ({ stopReason: 'completed', structured: { needsCode: true, conflict: true, reason: 'same file' } }),
    lane: async spec => {
      await writeFile(join(spec.cwd, 'a.txt'), 'lane change\n')
      return { stopReason: 'completed', structured: { summary: 'updated', files: ['a.txt'] } }
    },
  })
  const { ctx, commands } = makeContext({ dir, subagents, agent })
  const original = ctx.shell.execute.bind(ctx.shell)
  ctx.shell.execute = async spec => {
    if (/git -C .* commit -q/.test(spec.command)) {
      return { result: async () => ({ exitCode: 1, stdout: { text: '' }, stderr: { text: 'commit refused' }, timedOut: false, aborted: false }) }
    }
    return original(spec)
  }
  apply(ctx, {})
  await invoke(commands, 'lanes-promote', 'm1', agent)
  const lane = await waitForState(commands, agent, item => item.state === 'done' && item.mergeError !== '', 10000)
  assert.match(lane.mergeError, /未能提交/)
  const notice = agent.followups.find(item => JSON.stringify(item.content).includes('未能提交'))
  assert.ok(notice, 'commit failure must reach the session as a notice')
})

test('main turn stops waiting once the wait timeout expires', async t => {
  const dir = await makeRepo(t)
  const agent = makeAgent([])
  const subagents = makeSubagents({
    lane: () => new Promise(() => {}),
    waitForTreeWork: () => new Promise(() => {}),
  })
  const { ctx, commands, listeners } = makeContext({ dir, subagents, agent })
  apply(ctx, { waitTimeoutMs: 200, laneTimeoutMs: 1000 })
  await invoke(commands, 'p', 'update a.txt', agent)
  const listener = listeners.get('agent/turn-stopping')
  const started = Date.now()
  await listener({ agent, turn: 1, signal: new AbortController().signal })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 200, `waited too briefly: ${elapsed}ms`)
  assert.ok(elapsed < 5000, `waited too long: ${elapsed}ms`)
  const status = JSON.parse((await invoke(commands, 'lanes-status', '', agent)).text)
  assert.equal(status.lanes[0].state, 'running')
})
