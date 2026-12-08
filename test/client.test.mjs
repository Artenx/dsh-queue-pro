import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

function loadFactory() {
  let registration
  const window = {
    __ModuleLoader__: {
      load(value) { registration = value },
    },
  }
  vm.runInNewContext(source, { window }, { filename: 'client.js' })
  assert.ok(registration)
  assert.equal(registration.id, 'dsh-queue-pro')
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
    useEffect() {},
    useCallback(fn) { return fn },
  }
  return { plugin: registration.factory(() => React), React }
}

test('client declares the namespaced remote dependency and shadows the native queue', async () => {
  const { plugin } = loadFactory()
  assert.ok(plugin.inject.includes('remote.commands'))
  const registrations = []
  const ctx = {
    effect(fn) { return fn() },
    remote: { commands: { execute: async () => ({ ok: true, value: undefined }) } },
    locale: {
      register() { return () => {} },
      bind() { return key => key },
    },
    slots: {
      inject(name, callback) {
        assert.equal(name, 'conversation.input.dock')
        callback()
      },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].options.id, 'queue')
  assert.equal(registrations[0].options.priority, -1)
  assert.equal(registrations[0].options.locale, 'conversation')
  assert.equal(typeof registrations[0].component, 'function')
})

test('each durable queue row renders an inline parallel action', async () => {
  const { plugin, React } = loadFactory()
  let Component
  const ctx = {
    effect(fn) { return fn() },
    remote: { commands: { execute: async () => ({ ok: true, value: undefined }) } },
    locale: {
      register() { return () => {} },
      bind() { return key => key },
    },
    slots: {
      inject(_name, callback) { callback() },
      register(_options, component) { Component = component; return () => {} },
    },
  }
  plugin.apply(ctx)
  const inbox = {
    'next-turn': [{
      id: 'm1',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'update a.txt' }],
    }],
    'next-step': [],
  }
  const tree = Component({
    useProjection: key => (key === 'inbox' ? inbox : undefined),
    useSession: selector => selector({ pendingSubmissions: [], running: true, subagent: null }),
    updateQueue: async () => {},
    notify: () => {},
    loadImage: async () => '',
    renderFactorySlot: (_name, props) => props.text,
    t: key => key,
    promote: async () => {},
  })
  assert.equal(tree.type, 'div')
  const serialized = JSON.stringify(tree, (key, value) => (key === 'type' && value === React.Fragment ? 'Fragment' : value))
  assert.match(serialized, /parallel/)
  assert.match(serialized, /update a\.txt/)
})

test('client source imports no Harness client packages and uses no iframe or body append', async () => {
  assert.doesNotMatch(source, /require\(['"]@deepseek-ai\/dsh-client-/)
  assert.doesNotMatch(source, /document\.body\.append/)
  assert.doesNotMatch(source, /<iframe|createElement\(['"]iframe/)
})
