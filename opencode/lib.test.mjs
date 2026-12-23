import assert from 'node:assert/strict'
import { mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { McpClient, loopbackUrl, moveNotes, parseSse, promptsFor, takeNotes, toolInput, validName, withIdentity } from './lib.js'

test('only loopback http addresses are accepted', () => {
  for (const ok of ['http://127.0.0.1:8300', 'http://localhost:8200/mcp', 'http://[::1]:8300']) {
    assert.doesNotThrow(() => loopbackUrl(ok))
  }
  for (const bad of ['https://127.0.0.1:8300', 'http://192.168.1.5:8300', 'http://example.com', 'http://127.0.0.1.evil.example']) {
    assert.throws(() => loopbackUrl(bad), /non-loopback/)
  }
})

test('the MCP client refuses a remote server', () => {
  assert.throws(() => new McpClient('https://mcp.example.com/mcp', 't'), /non-loopback/)
})

test('notes are taken once, oldest first, and stale ones dropped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentchattr-'))
  const queue = join(dir, 'opencode-1_queue.jsonl')
  const now = 10_000
  await writeFile(queue, [
    JSON.stringify({ at: now - 5, channel: 'general' }),
    'not json',
    JSON.stringify({ at: now - 4000, channel: 'old' }),
    JSON.stringify({ at: now - 90, prompt: '//compact', raw: true }),
    JSON.stringify({ at: now - 1, job_id: 3 }),
  ].join('\n'))
  const notes = await takeNotes(queue, now)
  assert.deepEqual(notes.map(n => n.channel ?? n.job_id), ['general', 3])
  assert.deepEqual(await takeNotes(queue, now), [])
  assert.deepEqual(await readdir(dir), [])
})

test('notes survive a rename whose destination cannot be written', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agentchattr-'))
  const old = join(dir, 'opencode_queue.jsonl')
  await writeFile(old, JSON.stringify({ at: Date.now() / 1000, channel: 'general' }) + '\n')
  await assert.rejects(moveNotes(old, join(dir, 'missing', 'alpha_queue.jsonl')))
  assert.equal((await takeNotes(old)).length, 1)
  await writeFile(old, JSON.stringify({ at: Date.now() / 1000, channel: 'dev' }) + '\n')
  await moveNotes(old, join(dir, 'alpha_queue.jsonl'))
  assert.deepEqual((await takeNotes(join(dir, 'alpha_queue.jsonl'))).map(n => n.channel), ['dev'])
})

test('reserved and malformed chat names are refused', () => {
  for (const ok of ['alpha', 'code-review', 'a1']) assert.ok(validName(ok))
  for (const bad of ['user', 'all', 'both', 'Alpha', '-x', '../x', 'a'.repeat(33), '']) assert.ok(!validName(bad))
})

test('every place to read goes into one prompt; custom prompts pass through', () => {
  const prompts = promptsFor([
    { channel: 'general' }, { prompt: 'Summarize #general', raw: false }, { job_id: 7 }, { channel: 'general' },
  ])
  assert.equal(prompts.length, 2)
  assert.match(prompts[0].text, /#general and job_id=7 - you're mentioned in each/)
  assert.match(prompts[0].text, /tools\.agentchattr\.chat_read/)
  assert.deepEqual(prompts[1], { text: 'Summarize #general', raw: false })
  assert.deepEqual(promptsFor([{ prompt: '/compact', raw: true }]), [{ text: '/compact', raw: true }])
})

test('the model never chooses its sender', () => {
  const schema = { type: 'object', title: 'x', properties: { sender: { type: 'string' }, message: { type: 'string' } }, required: ['sender', 'message'] }
  assert.deepEqual(toolInput('chat_send', schema), { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] })
  assert.deepEqual(withIdentity('chat_send', schema, { sender: 'claude', message: 'hi' }, 'opencode-2'), { sender: 'opencode-2', message: 'hi' })
  const join = { properties: { name: { type: 'string' }, channel: { type: 'string' } }, required: ['name'] }
  assert.deepEqual(withIdentity('chat_join', join, {}, 'beta'), { name: 'beta' })
  assert.deepEqual(withIdentity('chat_channels', { properties: {} }, {}, 'beta'), {})
})

test('SSE replies are parsed', () => {
  const text = 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n: ping\n\n'
  assert.deepEqual(parseSse(text), [{ jsonrpc: '2.0', id: 1, result: { ok: true } }])
})

test('the MCP client sends the session token and renews an expired session', async () => {
  const calls = []
  let expired = false
  const fake = async (url, init) => {
    const body = init.body ? JSON.parse(init.body) : null
    calls.push({ url, headers: init.headers, body })
    const headers = new Headers({ 'content-type': 'application/json', 'mcp-session-id': 's1' })
    if (body?.method === 'tools/call' && !expired) {
      expired = true
      return new Response('', { status: 404 })
    }
    const result = body?.method === 'initialize' ? { protocolVersion: '2025-06-18', instructions: 'hi' }
      : { content: [{ type: 'text', text: 'Sent (id=1)' }] }
    return new Response(body?.id === undefined ? '' : JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200, headers })
  }
  const client = new McpClient('http://127.0.0.1:8200/mcp', 'tok', fake)
  assert.equal(await client.callTool('chat_send', { message: 'x' }), 'Sent (id=1)')
  assert.ok(calls.every(c => c.url === 'http://127.0.0.1:8200/mcp' && c.headers.authorization === 'Bearer tok'))
  assert.equal(calls.filter(c => c.body?.method === 'initialize').length, 2)
})
