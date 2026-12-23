// Runs the real plugin setup against a fake OpenCode context and a fake agentchattr server.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import plugin from './index.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function fakeServer() {
  const server = { byToken: new Map(), requests: [], sends: [], next: 1 }
  const reply = (data, status = 200, headers = {}) =>
    new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } })
  server.fetch = async (url, init = {}) => {
    server.requests.push({ url, redirect: init.redirect })
    const { pathname } = new URL(url)
    const body = init.body ? JSON.parse(init.body) : {}
    const token = (init.headers?.authorization ?? '').replace('Bearer ', '')
    if (pathname === '/api/register') {
      const slot = server.next++
      const name = slot === 1 ? 'opencode' : `opencode-${slot}`
      const tok = `tok-${slot}`
      server.byToken.set(tok, name)
      return reply({ name, token: tok })
    }
    if (pathname.startsWith('/api/heartbeat/')) {
      return server.byToken.has(token) ? reply({ ok: true, name: server.byToken.get(token) }) : reply({ error: 'stale_session' }, 409)
    }
    if (pathname.startsWith('/api/deregister/')) { server.byToken.delete(token); return reply({ ok: true }) }
    if (pathname === '/api/roles') return reply({})
    if (pathname === '/api/rules/active') return reply({ epoch: 1, rules: [], refresh_interval: 10 })
    if (pathname.startsWith('/api/rules/agent_sync/')) return reply({ ok: true })
    if (pathname === '/mcp') {
      if (body.method === 'initialize') return reply({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', instructions: '' } }, 200, { 'mcp-session-id': token })
      if (body.id === undefined) return new Response('', { status: 202 })
      if (body.method === 'tools/list') {
        const tools = ['chat_send', 'chat_claim'].map(name => ({ name, inputSchema: { properties: { sender: {}, message: {}, name: {} }, required: ['sender'] } }))
        return reply({ jsonrpc: '2.0', id: body.id, result: { tools } })
      }
      const { name, arguments: args } = body.params
      if (name === 'chat_claim') {
        const taken = [...server.byToken.entries()].some(([t, n]) => n === args.name && t !== token)
        if (!taken) server.byToken.set(token, args.name)
        const text = JSON.stringify({ confirmed_name: server.byToken.get(token) })
        return reply({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text }] } })
      }
      server.sends.push({ token, args })
      return reply({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'Sent' }] } })
    }
    return reply({ error: 'not found' }, 404)
  }
  return server
}

async function start({ storage = new Map(), failPrompts = 0 } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'agentchattr-plugin-'))
  const tools = new Map()
  const commands = new Map()
  const prompts = []
  let toolTransform
  const runTools = () => {
    tools.clear()
    toolTransform({ namespace() {}, add: tool => tools.set(tool.name, tool) })
  }
  const ctx = {
    options: { dataDir, heartbeatMs: 40, pollMs: 15, retryMs: 30 },
    location: { directory: '/work' },
    storage: {
      get: async key => storage.get(key),
      set: async (key, value) => { storage.set(key, value) },
      remove: async key => { storage.delete(key) },
      scan: async ({ prefix }) => ({ entries: [...storage].filter(([k]) => k.startsWith(prefix)).map(([key, value]) => ({ key, value })) }),
    },
    tool: { transform: async cb => { toolTransform = cb; runTools() }, reload: async () => runTools() },
    command: { transform: async cb => cb({ add: c => commands.set(c.name, c) }) },
    session: {
      prompt: async input => {
        if (failPrompts-- > 0) throw new Error('busy')
        prompts.push(input)
      },
      get: async () => ({}),
      synthetic: async () => {},
      command: async () => { throw new Error('no command') },
    },
  }
  const cleanup = await plugin.setup(ctx)
  const call = async (tool, sessionID, input = {}) => (await tools.get(tool).execute(input, { sessionID })).content
  return { ctx, dataDir, tools, commands, prompts, storage, cleanup, call }
}

let server
test.beforeEach(() => {
  server = fakeServer()
  globalThis.fetch = server.fetch
})

test('sessions get separate identities and cannot speak for each other', async t => {
  const p = await start()
  t.after(p.cleanup)
  assert.match(await p.call('join', 'ses_a', { name: 'alpha' }), /@alpha/)
  assert.match(await p.call('join', 'ses_b', { name: 'beta' }), /@beta/)
  await p.call('chat_send', 'ses_a', { message: 'from a', sender: 'beta' })
  await p.call('chat_send', 'ses_b', { message: 'from b' })
  assert.deepEqual(server.sends.map(s => [server.byToken.get(s.token), s.args.sender, s.args.message]),
    [['alpha', 'alpha', 'from a'], ['beta', 'beta', 'from b']])
  await assert.rejects(p.call('chat_send', 'ses_c', { message: 'x' }), /has not joined/)
  await assert.rejects(p.call('join', 'ses_d', { name: '../evil' }), /lowercase/)
  await assert.rejects(p.call('join', 'ses_d', { name: 'user' }), /lowercase/)
  await assert.rejects(p.call('join', 'ses_d', { name: 'beta' }), /kept the name/)
  await assert.rejects(p.call('chat_send', 'ses_d', { message: 'x' }), /has not joined/)
  assert.equal(p.storage.has('session/ses_d'), false)
  assert.deepEqual([...server.byToken.values()].sort(), ['alpha', 'beta'])
  assert.equal(p.tools.has('chat_claim'), false)
  assert.ok(server.requests.every(r => r.url.startsWith('http://127.0.0.1:') && r.redirect === 'error'))
})

test('a mention reaches only the mentioned session', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.call('join', 'ses_a', { name: 'alpha' })
  await p.call('join', 'ses_b', { name: 'beta' })
  await writeFile(join(p.dataDir, 'beta_queue.jsonl'), JSON.stringify({ at: Date.now() / 1000, channel: 'general' }) + '\n')
  await sleep(150)
  assert.deepEqual(p.prompts.map(x => x.sessionID), ['ses_b'])
  assert.match(p.prompts[0].text, /#general - you're mentioned/)
  assert.equal(p.prompts[0].delivery, 'queue')
})

test('a failed delivery is kept and retried', async t => {
  const p = await start({ failPrompts: 1 })
  t.after(p.cleanup)
  await p.call('join', 'ses_a', { name: 'alpha' })
  await writeFile(join(p.dataDir, 'alpha_queue.jsonl'), JSON.stringify({ at: Date.now() / 1000, channel: 'dev' }) + '\n')
  await sleep(200)
  assert.equal(p.prompts.length, 1)
  assert.match(p.prompts[0].text, /#dev/)
})

test('a restored identity whose token is stale never reads the current owner\'s mentions', async t => {
  server.byToken.set('tok-owner', 'alpha')
  server.next = 2
  const storage = new Map([['session/ses_old', { name: 'alpha', token: 'tok-gone', label: null, directory: '/work' }]])
  const queue = { at: Date.now() / 1000, channel: 'general' }
  const p = await start({ storage })
  t.after(p.cleanup)
  await writeFile(join(p.dataDir, 'alpha_queue.jsonl'), JSON.stringify(queue) + '\n')
  await sleep(200)
  assert.deepEqual(p.prompts, [])
  assert.match(await readFile(join(p.dataDir, 'alpha_queue.jsonl'), 'utf8'), /general/)
  assert.equal(storage.get('session/ses_old').name, 'opencode-2')
})

test('a named identity takes its name back after the server forgets it', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.call('join', 'ses_a', { name: 'alpha' })
  server.byToken.clear()
  await sleep(150)
  assert.equal(p.storage.get('session/ses_a').name, 'alpha')
  assert.equal([...server.byToken.values()].filter(n => n === 'alpha').length, 1)
})

test('a rename from the UI sticks and leaves the old queue to its next owner', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.call('join', 'ses_a', { name: 'alpha' })
  const token = [...server.byToken].find(([, n]) => n === 'alpha')[0]
  server.byToken.set(token, 'gamma')
  await sleep(100) // a heartbeat reports the new name
  await writeFile(join(p.dataDir, 'alpha_queue.jsonl'), JSON.stringify({ at: Date.now() / 1000, channel: 'general' }) + '\n')
  await sleep(150)
  assert.equal(p.storage.get('session/ses_a').name, 'gamma')
  assert.equal(server.byToken.get(token), 'gamma')
  assert.deepEqual(p.prompts, [])
  assert.match(await readFile(join(p.dataDir, 'alpha_queue.jsonl'), 'utf8'), /general/)
})

test('overlapping joins for one session end with one identity', async t => {
  const p = await start()
  t.after(p.cleanup)
  await Promise.allSettled([p.call('join', 'ses_a', { name: 'alpha' }), p.call('join', 'ses_a', { name: 'alpha' })])
  assert.deepEqual([...server.byToken.values()], ['alpha'])
  assert.equal(p.storage.get('session/ses_a').name, 'alpha')
})

test('leaving stops heartbeats and deliveries; cleanup stops everything', async t => {
  const p = await start()
  await p.call('join', 'ses_a', { name: 'alpha' })
  await p.call('leave', 'ses_a')
  assert.equal(p.storage.has('session/ses_a'), false)
  await p.call('join', 'ses_b', { name: 'beta' })
  p.cleanup()
  const seen = server.requests.length
  await sleep(150)
  assert.equal(server.requests.length, seen)
})
