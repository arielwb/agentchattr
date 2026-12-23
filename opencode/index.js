// OpenCode plugin: lets any OpenCode session join a local agentchattr room under its own identity.
// It talks only to agentchattr on loopback, and sends only what a session passes to its tools.
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpClient, loopbackUrl, promptsFor, takeNotes, toolInput, withIdentity } from './lib.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const HEARTBEAT_MS = 5000
const POLL_MS = 1000
const NAMESPACE = 'agentchattr'

export default {
  id: 'agentchattr',
  async setup(ctx) {
    const options = ctx.options ?? {}
    const web = loopbackUrl(options.url ?? 'http://127.0.0.1:8300')
    const mcpUrl = loopbackUrl(options.mcpUrl ?? 'http://127.0.0.1:8200/mcp')
    const dataDir = resolve(options.dataDir ?? join(HERE, '..', 'data'))
    const base = options.base ?? 'opencode'
    const directory = ctx.location.directory
    const sessions = new Map()
    let catalog = (await ctx.storage.get('catalog')) ?? []
    let polling = false

    async function api(path, { method = 'GET', token, body } = {}) {
      const headers = {}
      if (token) headers.authorization = `Bearer ${token}`
      if (body !== undefined) headers['content-type'] = 'application/json'
      const res = await fetch(`${web}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
      const data = await res.json().catch(() => ({}))
      return { status: res.status, data }
    }

    async function save(sessionID, entry) {
      await ctx.storage.set(`session/${sessionID}`, { name: entry.name, token: entry.token, label: entry.label ?? null, directory })
    }

    function track(sessionID, record) {
      const entry = { ...record, mcp: new McpClient(mcpUrl, record.token), rulesEpoch: 0, triggers: 0, busy: false }
      sessions.set(sessionID, entry)
      return entry
    }

    async function register(label) {
      const { status, data } = await api('/api/register', { method: 'POST', body: { base, label: label ?? null } })
      if (status !== 200 || !data.token) {
        throw new Error(data.error ?? `agentchattr registration failed (HTTP ${status}). Is the chat running? Start it with macos-linux/opencode_chat.sh start`)
      }
      return data
    }

    async function refreshCatalog(entry) {
      const tools = (await entry.mcp.listTools())
        .map(tool => ({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema ?? {} }))
      if (JSON.stringify(tools) === JSON.stringify(catalog)) return
      catalog = tools
      await ctx.storage.set('catalog', catalog)
      await ctx.tool.reload()
    }

    async function connect(sessionID, name) {
      let entry = sessions.get(sessionID)
      if (!entry) {
        const stored = await ctx.storage.get(`session/${sessionID}`)
        if (stored?.token) {
          entry = track(sessionID, stored)
          if ((await heartbeat(sessionID, entry)) === false) entry = undefined
        }
      }
      if (!entry) {
        const registration = await register(name)
        entry = track(sessionID, { name: registration.name, token: registration.token, label: name ?? null })
        await save(sessionID, entry)
      }
      if (name && entry.name !== name) {
        await entry.mcp.callTool('chat_claim', { sender: entry.name, name })
        await heartbeat(sessionID, entry)
        entry.label = name
      }
      await save(sessionID, entry)
      await refreshCatalog(entry)
      return entry
    }

    async function disconnect(sessionID) {
      const entry = sessions.get(sessionID)
      sessions.delete(sessionID)
      await ctx.storage.remove(`session/${sessionID}`)
      if (!entry) return
      await entry.mcp.close()
      await api(`/api/deregister/${encodeURIComponent(entry.name)}`, { method: 'POST', token: entry.token }).catch(() => {})
    }

    function joinedText(entry) {
      return [
        `Connected to agentchattr as @${entry.name}. Others see and mention you by that name.`,
        'Your sender identity is filled in automatically: ignore guidance about choosing a base name or calling chat_claim.',
        'When someone mentions you, you receive a prompt here. Reply in the chat with chat_send, in the same channel or job.',
        'Tools: tools.agentchattr.chat_read, chat_send, chat_channels, chat_who and the rest of that namespace.',
        entry.mcp.instructions ? `\nServer guidance:\n${entry.mcp.instructions}` : '',
      ].join('\n')
    }

    // Returns false when the stored identity is gone and a fresh registration is needed.
    async function heartbeat(sessionID, entry) {
      try {
        const { status, data } = await api(`/api/heartbeat/${encodeURIComponent(entry.name)}`, {
          method: 'POST', token: entry.token, body: { active: entry.busy },
        })
        if (status === 409 || status === 403) {
          const registration = await register(entry.label)
          entry.name = registration.name
          entry.token = registration.token
          await entry.mcp.close()
          entry.mcp = new McpClient(mcpUrl, entry.token)
          await save(sessionID, entry)
          return true
        }
        if (status === 200 && data.name && data.name !== entry.name) {
          entry.name = data.name
          await save(sessionID, entry)
        }
        return status === 200
      } catch {
        return undefined // chat not running; keep the identity and retry
      }
    }

    async function decorate(entry, text) {
      const roles = await api('/api/roles').catch(() => ({ data: {} }))
      const role = roles.data?.[entry.name]
      if (role) text += `\n\nROLE: ${role}`
      const rules = await api('/api/rules/active', { token: entry.token }).catch(() => null)
      if (rules?.status === 200) {
        entry.triggers += 1
        const { epoch, rules: active = [], refresh_interval: every = 10 } = rules.data
        if (!entry.rulesEpoch || epoch !== entry.rulesEpoch || (every > 0 && entry.triggers % every === 0)) {
          if (active.length) text += `\n\nRULES:\n${active.join('; ')}`
          entry.rulesEpoch = epoch
          await api(`/api/rules/agent_sync/${encodeURIComponent(entry.name)}`, { method: 'POST', token: entry.token, body: { epoch } }).catch(() => {})
        }
      }
      return text
    }

    async function deliver(sessionID, entry, { text, raw }) {
      const command = raw && text.match(/^\/(\S+)\s*([\s\S]*)$/)
      if (command) {
        try {
          await ctx.session.command({ sessionID, name: command[1], text: command[2] })
          return
        } catch { /* not an OpenCode command: send it as typed */ }
      }
      await ctx.session.prompt({ sessionID, text: raw ? text : await decorate(entry, text), delivery: 'queue' })
      if (!entry.busy && typeof ctx.session.wait === 'function') {
        entry.busy = true
        ctx.session.wait({ sessionID }).catch(() => {}).finally(() => { entry.busy = false })
      }
    }

    async function poll() {
      if (polling) return
      polling = true
      try {
        for (const [sessionID, entry] of sessions) {
          let prompts
          try {
            prompts = promptsFor(await takeNotes(join(dataDir, `${entry.name}_queue.jsonl`)))
          } catch { continue }
          for (const prompt of prompts) {
            try {
              await deliver(sessionID, entry, prompt)
            } catch (error) {
              console.warn(`agentchattr: could not deliver to ${sessionID}: ${error.message}`)
              if (await ctx.session.get({ sessionID }).then(() => false, () => true)) await disconnect(sessionID)
              break
            }
          }
        }
      } finally {
        polling = false
      }
    }

    const sessionOf = context => {
      const entry = sessions.get(context.sessionID)
      if (!entry) throw new Error('This session has not joined agentchattr. Call tools.agentchattr.join first, or run /agentchattr.')
      return entry
    }

    await ctx.tool.transform(editor => {
      editor.namespace({
        name: NAMESPACE,
        description: 'Local agentchattr room shared with other agents and the human. Call join first; your identity is per session.',
      })
      const toolOptions = { namespace: NAMESPACE, codemode: true }
      editor.add({
        name: 'join',
        description: 'Join the local agentchattr room as this session. Optional name sets the chat name others mention (for example "reviewer").',
        input: { type: 'object', properties: { name: { type: 'string', description: 'Chat name, lowercase letters, digits and dashes' } } },
        options: toolOptions,
        execute: async (input, context) => ({ content: joinedText(await connect(context.sessionID, input?.name?.trim() || undefined)) }),
      })
      editor.add({
        name: 'leave',
        description: 'Leave the agentchattr room and stop mention notifications for this session.',
        input: { type: 'object', properties: {} },
        options: toolOptions,
        execute: async (_input, context) => {
          await disconnect(context.sessionID)
          return { content: 'Left agentchattr.' }
        },
      })
      for (const tool of catalog) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: toolInput(tool.name, tool.inputSchema),
          options: toolOptions,
          execute: async (input, context) => {
            const entry = sessionOf(context)
            return { content: await entry.mcp.callTool(tool.name, withIdentity(tool.name, tool.inputSchema, input ?? {}, entry.name)) }
          },
        })
      }
    })

    await ctx.command.transform(editor => {
      editor.add({
        name: 'agentchattr',
        description: 'Join the local agentchattr room as this session (optional name), or "leave"',
        execute: async ({ sessionID, prompt }) => {
          const arg = (prompt?.text ?? '').trim()
          if (arg === 'leave') {
            await disconnect(sessionID)
            await ctx.session.synthetic({ sessionID, text: 'Left agentchattr.' })
            return
          }
          const entry = await connect(sessionID, arg || undefined)
          await ctx.session.synthetic({ sessionID, text: joinedText(entry) })
        },
      })
    })

    // Sessions that joined before a reload keep their identity.
    let cursor
    do {
      const page = await ctx.storage.scan({ prefix: 'session/', after: cursor })
      for (const { key, value } of page.entries) {
        if (value?.directory === directory && value.token) track(key.slice('session/'.length), value)
      }
      cursor = page.next
    } while (cursor)

    const beat = setInterval(() => {
      for (const [sessionID, entry] of sessions) void heartbeat(sessionID, entry)
    }, HEARTBEAT_MS)
    const watch = setInterval(() => void poll(), POLL_MS)
    return () => {
      clearInterval(beat)
      clearInterval(watch)
      for (const entry of sessions.values()) void entry.mcp.close()
    }
  },
}
