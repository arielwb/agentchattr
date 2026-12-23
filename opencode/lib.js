// Helpers for the agentchattr OpenCode plugin. No OpenCode imports, so they test under plain Node.
import { appendFile, readFile, rename, stat, unlink } from 'node:fs/promises'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const RESERVED = new Set(['user', 'system', 'all', 'both', 'everyone', 'here'])

// Names a session may ask for: what the web UI produces when renaming, minus human and broadcast names.
export function validName(name) {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(name) && !RESERVED.has(name)
}

// Server-assigned names become queue file names; refuse anything that could leave the data directory.
export function queueName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)
}

// Mirrors agents.py: unread notes expire after an hour, raw terminal commands after a minute.
export const NOTE_MAX_AGE = 60 * 60
export const COMMAND_MAX_AGE = 60

export function loopbackUrl(value) {
  const url = new URL(value)
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) {
    throw new Error(`agentchattr: refusing non-loopback address ${value}`)
  }
  return url.href.replace(/\/$/, '')
}

// Same hand-off as agents.take_notes: move the file aside first so a note written while
// we read starts a new file, and resume from .taken if a reader died mid-way.
export async function takeNotes(queueFile, now = Date.now() / 1000) {
  const taken = queueFile.replace(/\.jsonl$/, '.taken')
  if (!(await exists(taken))) {
    const info = await stat(queueFile).catch(() => null)
    if (!info || info.size === 0) return []
    await rename(queueFile, taken)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const written = (await stat(taken)).mtimeMs / 1000
  const text = await readFile(taken, 'utf8')
  await unlink(taken)
  const notes = []
  for (const line of text.split('\n')) {
    let note
    try { note = JSON.parse(line) } catch { continue }
    if (!note || typeof note !== 'object' || Array.isArray(note)) continue
    const maxAge = note.raw ? COMMAND_MAX_AGE : NOTE_MAX_AGE
    if (now - (note.at ?? written) < maxAge) notes.push(note)
  }
  return notes
}

// Like agents.move_notes: keep the notes of an identity that was renamed before it read them.
export async function moveNotes(oldFile, newFile) {
  const notes = await takeNotes(oldFile)
  if (!notes.length) return
  const lines = notes.map(note => JSON.stringify(note) + '\n').join('')
  try {
    await appendFile(newFile, lines)
  } catch (error) {
    await appendFile(oldFile, lines) // put them back rather than lose them
    throw error
  }
}

async function exists(path) {
  return stat(path).then(() => true, () => false)
}

const READ_HINT = 'use agentchattr chat_read (Code Mode: tools.agentchattr.chat_read) to read'

// Port of wrapper._prompts_for: custom prompts pass through, every place to read goes into one prompt.
export function promptsFor(notes) {
  const prompts = []
  const places = []
  let readAt = 0
  for (const note of notes) {
    const custom = typeof note.prompt === 'string' ? note.prompt.trim() : ''
    if (custom) {
      const raw = note.raw === true
      if (!prompts.some(p => p.text === custom && p.raw === raw)) prompts.push({ text: custom, raw })
      continue
    }
    const place = note.job_id ? `job_id=${note.job_id}` : `#${note.channel || 'general'}`
    if (!places.length) readAt = prompts.length
    if (!places.includes(place)) places.push(place)
  }
  if (!places.length) return prompts
  let read
  if (places.length > 1) {
    read = `${places.slice(0, -1).join(', ')} and ${places.at(-1)} - you're mentioned in each of them, take appropriate action and respond in each`
  } else if (places[0].startsWith('job_id=')) {
    read = `${places[0]} - you're mentioned in a job thread, take appropriate action and respond`
  } else {
    read = `${places[0]} - you're mentioned, take appropriate action and respond`
  }
  prompts.splice(readAt, 0, { text: `${READ_HINT} ${read} with chat_send.`, raw: false })
  return prompts
}

// The plugin fills in who is speaking, so the model never chooses an identity.
export const IDENTITY_FIELDS = { chat_join: 'name' }

// Renaming goes through join, which validates the name, so chat_claim is not offered.
export const HIDDEN_TOOLS = new Set(['chat_claim'])

export function identityField(tool) {
  return IDENTITY_FIELDS[tool] ?? 'sender'
}

export function toolInput(tool, schema) {
  const field = identityField(tool)
  const properties = { ...(schema?.properties ?? {}) }
  delete properties[field]
  const required = (schema?.required ?? []).filter(name => name !== field)
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

export function withIdentity(tool, schema, args, name) {
  const field = identityField(tool)
  if (!schema?.properties?.[field]) return { ...args }
  return { ...args, [field]: name }
}

export function parseSse(text) {
  const messages = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart())
    if (!data.length) continue
    try { messages.push(JSON.parse(data.join('\n'))) } catch { /* keep-alive or partial event */ }
  }
  return messages
}

class SessionExpired extends Error {}

// Minimal streamable-HTTP MCP client. One per chat identity, so the bearer token picks the sender.
export class McpClient {
  constructor(url, token, fetchImpl = fetch) {
    this.url = loopbackUrl(url)
    this.token = token
    this.fetch = fetchImpl
    this.session = null
    this.protocol = null
    this.instructions = ''
    this.nextId = 1
  }

  async post(body) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    if (this.token) headers.authorization = `Bearer ${this.token}`
    if (this.session) headers['mcp-session-id'] = this.session
    if (this.protocol) headers['mcp-protocol-version'] = this.protocol
    const res = await this.fetch(this.url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error' })
    if (res.status === 404 && this.session) {
      this.session = null
      throw new SessionExpired('MCP session expired')
    }
    if (!res.ok) throw new Error(`agentchattr MCP returned HTTP ${res.status}`)
    const session = res.headers.get('mcp-session-id')
    if (session) this.session = session
    const text = await res.text()
    if (body.id === undefined) return null
    const type = res.headers.get('content-type') ?? ''
    const replies = type.includes('text/event-stream') ? parseSse(text) : [JSON.parse(text)]
    const reply = replies.find(message => message.id === body.id)
    if (!reply) throw new Error('agentchattr MCP sent no reply')
    if (reply.error) throw new Error(reply.error.message ?? 'agentchattr MCP error')
    return reply.result
  }

  async initialize() {
    this.session = null
    this.protocol = null
    const result = await this.post({
      jsonrpc: '2.0', id: this.nextId++, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'opencode-agentchattr', version: '1.0.0' } },
    })
    this.protocol = result.protocolVersion
    this.instructions = result.instructions ?? ''
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' })
    return result
  }

  async request(method, params = {}) {
    if (!this.session) await this.initialize()
    try {
      return await this.post({ jsonrpc: '2.0', id: this.nextId++, method, params })
    } catch (error) {
      if (!(error instanceof SessionExpired)) throw error
      await this.initialize()
      return this.post({ jsonrpc: '2.0', id: this.nextId++, method, params })
    }
  }

  async listTools() {
    return (await this.request('tools/list')).tools ?? []
  }

  async callTool(name, args) {
    const result = await this.request('tools/call', { name, arguments: args })
    const text = (result.content ?? []).map(part => part.text ?? '').join('\n')
    if (result.isError) throw new Error(text || `${name} failed`)
    return text
  }

  async close() {
    if (!this.session) return
    const headers = { 'mcp-session-id': this.session }
    if (this.token) headers.authorization = `Bearer ${this.token}`
    this.session = null
    await this.fetch(this.url, { method: 'DELETE', headers, redirect: 'error' }).catch(() => {})
  }
}
