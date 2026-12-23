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

async function start({ storage = new Map(), failPrompts = 0, failCompact = false, directory = '/work', dataDir } = {}) {
  dataDir ??= await mkdtemp(join(tmpdir(), 'agentchattr-plugin-'))
  const tools = new Map()
  const commands = new Map()
  const prompts = []
  const notes = []
  const compactions = []
  let toolTransform
  const runTools = () => {
    tools.clear()
    toolTransform({ namespace() {}, add: tool => tools.set(tool.name, tool) })
  }
  const ctx = {
    options: { dataDir, heartbeatMs: 40, pollMs: 15, retryMs: 30 },
    location: { directory },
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
      synthetic: async input => { notes.push(input) },
      command: async ({ sessionID, name, text }) => {
        if (!commands.has(name)) throw new Error(`Command not found: ${name}`)
        await commands.get(name).execute({ sessionID, prompt: { text } })
      },
      compact: async input => {
        compactions.push(input)
        if (failCompact) throw new Error('cannot compact')
      },
    },
  }
  const cleanup = await plugin.setup(ctx)
  const call = async (tool, sessionID, input = {}) => (await tools.get(tool).execute(input, { sessionID })).content
  const command = (sessionID, text) => commands.get('agentchattr').execute({ sessionID, prompt: { text } })
  return { ctx, dataDir, tools, commands, prompts, notes, compactions, storage, cleanup, call, command }
}

let server
test.beforeEach(() => {
  server = fakeServer()
  globalThis.fetch = server.fetch
})

test('sessions get separate identities and cannot speak for each other', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
  await p.command('ses_b', 'beta')
  assert.match(p.notes[0].text, /@alpha/)
  assert.match(p.notes[1].text, /@beta/)
  await p.call('chat_send', 'ses_a', { message: 'from a', sender: 'beta' })
  await p.call('chat_send', 'ses_b', { message: 'from b' })
  assert.deepEqual(server.sends.map(s => [server.byToken.get(s.token), s.args.sender, s.args.message]),
    [['alpha', 'alpha', 'from a'], ['beta', 'beta', 'from b']])
  await assert.rejects(p.call('chat_send', 'ses_c', { message: 'x' }), /is not in agentchattr/)
  await assert.rejects(p.command('ses_d', '../evil'), /lowercase/)
  await assert.rejects(p.command('ses_d', 'user'), /lowercase/)
  await assert.rejects(p.command('ses_d', 'beta'), /kept the name/)
  await assert.rejects(p.call('chat_send', 'ses_d', { message: 'x' }), /is not in agentchattr/)
  assert.equal(p.storage.has('session/ses_d'), false)
  assert.deepEqual([...server.byToken.values()].sort(), ['alpha', 'beta'])
  assert.equal(p.tools.has('chat_claim'), false)
  assert.ok(server.requests.every(r => r.url.startsWith('http://127.0.0.1:') && r.redirect === 'error'))
})

test('a mention reaches only the mentioned session', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
  await p.command('ses_b', 'beta')
  await writeFile(join(p.dataDir, 'beta_queue.jsonl'), JSON.stringify({ at: Date.now() / 1000, channel: 'general' }) + '\n')
  await sleep(150)
  assert.deepEqual(p.prompts.map(x => x.sessionID), ['ses_b'])
  assert.match(p.prompts[0].text, /#general - you're mentioned/)
  assert.equal(p.prompts[0].delivery, 'queue')
})

test('a failed delivery is kept and retried', async t => {
  const p = await start({ failPrompts: 1 })
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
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
  await p.command('ses_a', 'alpha')
  server.byToken.clear()
  await sleep(150)
  assert.equal(p.storage.get('session/ses_a').name, 'alpha')
  assert.equal([...server.byToken.values()].filter(n => n === 'alpha').length, 1)
})

test('a rename from the UI sticks and leaves the old queue to its next owner', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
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
  await Promise.allSettled([p.command('ses_a', 'alpha'), p.command('ses_a', 'alpha')])
  assert.deepEqual([...server.byToken.values()], ['alpha'])
  assert.equal(p.storage.get('session/ses_a').name, 'alpha')
})

test('leaving stops heartbeats and deliveries; cleanup stops everything', async t => {
  const p = await start()
  await p.command('ses_a', 'alpha')
  await p.call('leave', 'ses_a')
  assert.equal(p.storage.has('session/ses_a'), false)
  await p.command('ses_b', 'beta')
  p.cleanup()
  const seen = server.requests.length
  await sleep(150)
  assert.equal(server.requests.length, seen)
})

test('agents are not offered a way to join by themselves', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
  assert.equal(p.tools.has('join'), false)
  await assert.rejects(p.call('chat_send', 'ses_b', { message: '@all hi' }), /Only the user can add it/)
  assert.deepEqual([...server.byToken.values()], ['alpha'])
  assert.deepEqual(server.sends, [])
})

test('leaving does not start the agent', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
  await p.command('ses_a', 'leave')
  assert.equal(p.notes.at(-1).text, 'Left agentchattr.')
  assert.equal(p.notes.at(-1).resume, false)
})

test('a session that moved leaves for good from its new location', async t => {
  const old = await start()
  const moved = await start({ storage: old.storage, dataDir: old.dataDir, directory: '/worktree' })
  t.after(() => { old.cleanup(); moved.cleanup() })
  await old.command('ses_a', 'alpha')
  await moved.command('ses_a', 'leave')
  await sleep(200) // several heartbeats of the old location
  assert.deepEqual([...server.byToken.values()], [])
  assert.equal(old.storage.has('session/ses_a'), false)
})

test('a session that moved keeps its identity, and only its new location speaks for it', async t => {
  const old = await start()
  await old.command('ses_a', 'alpha')
  const moved = await start({ storage: old.storage, dataDir: old.dataDir, directory: '/worktree' })
  t.after(() => { old.cleanup(); moved.cleanup() })
  await Promise.all([moved.call('chat_send', 'ses_a', { message: 'one' }), moved.call('chat_send', 'ses_a', { message: 'two' })])
  assert.deepEqual(server.sends.map(s => s.args.sender), ['alpha', 'alpha'])
  assert.deepEqual([...server.byToken.values()], ['alpha'])
  await sleep(100)
  assert.equal(old.storage.get('session/ses_a').directory, '/worktree')
  await writeFile(join(old.dataDir, 'alpha_queue.jsonl'), JSON.stringify({ at: Date.now() / 1000, channel: 'general' }) + '\n')
  await sleep(200)
  assert.equal(old.prompts.length, 0)
  assert.equal(moved.prompts.length, 1)
})

test('prompts already taken are delivered before a moved session is handed over', async t => {
  const old = await start({ failPrompts: 3 })
  t.after(() => old.cleanup())
  await old.command('ses_a', 'alpha')
  await writeFile(join(old.dataDir, 'alpha_queue.jsonl'), JSON.stringify({ at: Date.now() / 1000, channel: 'dev' }) + '\n')
  await sleep(90) // taken from the queue, delivery still failing
  const moved = await start({ storage: old.storage, dataDir: old.dataDir, directory: '/worktree' })
  t.after(() => moved.cleanup())
  await moved.call('chat_send', 'ses_a', { message: 'hi' })
  await sleep(250)
  assert.equal(old.prompts.length + moved.prompts.length, 1)
})

const sendRaw = (p, name, prompt) =>
  writeFile(join(p.dataDir, `${name}_queue.jsonl`), JSON.stringify({ at: Date.now() / 1000, channel: 'general', prompt, raw: true }) + '\n')

test('//compact compacts the session and sends no prompt', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
  await p.command('ses_b', 'beta')
  await sendRaw(p, 'alpha', '/compact')
  await sleep(150)
  assert.deepEqual(p.prompts, [])
  assert.deepEqual(p.compactions, [{ sessionID: 'ses_a' }])
})

test('a failed //compact is dropped, not sent as a prompt, and later mentions still arrive', async t => {
  const p = await start({ failCompact: true })
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
  await sendRaw(p, 'alpha', '/compact')
  await sleep(200) // several retry intervals
  assert.deepEqual(p.prompts, [])
  assert.equal(p.compactions.length, 1)
  await writeFile(join(p.dataDir, 'alpha_queue.jsonl'), JSON.stringify({ at: Date.now() / 1000, channel: 'dev' }) + '\n')
  await sleep(150)
  assert.equal(p.prompts.length, 1)
  assert.match(p.prompts[0].text, /#dev/)
})

test('other // commands run in OpenCode, and unknown ones are sent as typed', async t => {
  const p = await start()
  t.after(p.cleanup)
  await p.command('ses_a', 'alpha')
  await sendRaw(p, 'alpha', '/unknown thing')
  await sleep(150)
  assert.deepEqual(p.prompts.map(x => x.text), ['/unknown thing'])
  await sendRaw(p, 'alpha', '/agentchattr leave')
  await sleep(150)
  assert.equal(p.storage.has('session/ses_a'), false)
  assert.equal(p.notes.at(-1).text, 'Left agentchattr.')
  assert.equal(p.prompts.length, 1)
  assert.deepEqual(p.compactions, [])
})
