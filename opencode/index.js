// OpenCode plugin: lets any OpenCode session join a local agentchattr room under its own identity.
// It talks only to agentchattr on loopback, and sends only what a session passes to its tools.
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HIDDEN_TOOLS, McpClient, loopbackUrl, moveNotes, promptsFor, queueName, takeNotes, toolInput, validName, withIdentity } from './lib.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const NAMESPACE = 'agentchattr'

export default {
  id: 'agentchattr',
  async setup(ctx) {
    const options = ctx.options ?? {}
    const web = loopbackUrl(options.url ?? 'http://127.0.0.1:8300')
    const mcpUrl = loopbackUrl(options.mcpUrl ?? 'http://127.0.0.1:8200/mcp')
    const dataDir = resolve(options.dataDir ?? join(HERE, '..', 'data'))
    const base = options.base ?? 'opencode'
    const heartbeatMs = options.heartbeatMs ?? 5000
    const pollMs = options.pollMs ?? 1000
    const retryMs = options.retryMs ?? 10_000
    const directory = ctx.location.directory
    const sessions = new Map()
    let catalog = (await ctx.storage.get('catalog')) ?? []
    let disposed = false

    const live = entry => !disposed && !entry.closed
    const queueFile = name => join(dataDir, `${name}_queue.jsonl`)

    async function api(path, { method = 'GET', token, body } = {}) {
      const headers = {}
      if (token) headers.authorization = `Bearer ${token}`
      if (body !== undefined) headers['content-type'] = 'application/json'
      const res = await fetch(`${web}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
      })
      const data = await res.json().catch(() => ({}))
      return { status: res.status, data }
    }

    async function save(sessionID, entry) {
      if (!live(entry)) return
      await ctx.storage.set(`session/${sessionID}`, { name: entry.name, token: entry.token, label: entry.label ?? null, directory })
    }

    // Restored identities are unverified: they deliver nothing until a heartbeat proves the token is still theirs.
    function track(sessionID, record, verified) {
      sessions.get(sessionID)?.mcp.close()
      const entry = {
        name: record.name, token: record.token, label: record.label ?? null, verified,
        mcp: new McpClient(mcpUrl, record.token), rulesEpoch: 0, triggers: 0, busy: false,
        pending: [], polling: false, retryAt: 0, closed: false, recovering: false, claimAt: 0, reclaim: false, previous: null,
      }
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

    async function claim(entry, name) {
      const reply = JSON.parse(await entry.mcp.callTool('chat_claim', { sender: entry.name, name }))
      if (reply.confirmed_name !== name) throw new Error(`agentchattr kept the name ${reply.confirmed_name}, not ${name}`)
      await rename(entry, name)
    }

    // Our own claim: the old name was ours a moment ago, so its unread notes come along.
    async function rename(entry, name) {
      if (name === entry.name) return
      if (!adopt(entry, name)) return
      await moveNotes(queueFile(entry.previous), queueFile(name)).catch(() => {})
    }

    // A rename reported by the server (UI rename, slot renumbering): take the new name only.
    // The old name may already belong to someone else, so its queue is left alone.
    function adopt(entry, name) {
      if (!queueName(name)) {
        entry.verified = false // never build a path from an unexpected name
        return false
      }
      entry.previous = entry.name
      entry.name = name
      return true
    }

    async function refreshCatalog(entry) {
      const tools = (await entry.mcp.listTools())
        .map(tool => ({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema ?? {} }))
      if (JSON.stringify(tools) === JSON.stringify(catalog)) return
      catalog = tools
      await ctx.storage.set('catalog', catalog)
      await ctx.tool.reload()
    }

    const joining = new Map()
    function connect(sessionID, name) {
      const run = (joining.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(() => connectNow(sessionID, name))
      joining.set(sessionID, run)
      return run.finally(() => { if (joining.get(sessionID) === run) joining.delete(sessionID) })
    }

    async function connectNow(sessionID, name) {
      if (name !== undefined && !validName(name)) {
        throw new Error('Chat names use 1-32 lowercase letters, digits and dashes, and cannot be user, system, all, both, everyone or here.')
      }
      let entry = sessions.get(sessionID)
      if (!entry) {
        const stored = await ctx.storage.get(`session/${sessionID}`)
        if (stored?.token && queueName(stored.name)) {
          entry = track(sessionID, stored, false)
          if (!(await heartbeat(sessionID, entry))) entry = undefined
        }
      }
      let fresh = false
      if (!entry) {
        const registration = await register(name)
        entry = track(sessionID, { name: registration.name, token: registration.token }, true)
        fresh = true
      }
      if (name && entry.name !== name) {
        try {
          await claim(entry, name)
        } catch (error) {
          if (fresh) await disconnect(sessionID) // a failed join leaves no identity behind
          throw error
        }
      }
      if (name) entry.label = name
      await save(sessionID, entry)
      await refreshCatalog(entry)
      return entry
    }

    async function disconnect(sessionID) {
      const entry = sessions.get(sessionID)
      sessions.delete(sessionID)
      await ctx.storage.remove(`session/${sessionID}`)
      if (!entry) return
      entry.closed = true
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

    // True when the identity is confirmed (possibly after re-registering), false when the
    // server rejected it, undefined when the chat is unreachable.
    async function heartbeat(sessionID, entry) {
      if (!live(entry) || entry.recovering) return entry.recovering ? undefined : false
      let result
      try {
        result = await api(`/api/heartbeat/${encodeURIComponent(entry.name)}`, {
          method: 'POST', token: entry.token, body: { active: entry.busy },
        })
      } catch {
        return undefined
      }
      if (!live(entry)) return false
      const { status, data } = result
      if (status === 409 || status === 403) {
        // The token is gone (deregistered or superseded). Start a new identity and take the name back.
        entry.verified = false
        entry.recovering = true
        try {
          const registration = await register(entry.label)
          if (!live(entry)) {
            await api(`/api/deregister/${encodeURIComponent(registration.name)}`, { method: 'POST', token: registration.token }).catch(() => {})
            return false
          }
          await entry.mcp.close()
          entry.token = registration.token
          entry.name = registration.name
          entry.mcp = new McpClient(mcpUrl, entry.token)
          // Old notes stay put: the old name may already belong to someone else.
          if (entry.label && entry.name !== entry.label) await claim(entry, entry.label).catch(() => { entry.reclaim = true })
          entry.verified = queueName(entry.name)
          await save(sessionID, entry)
          return entry.verified
        } catch {
          return undefined
        } finally {
          entry.recovering = false
        }
      }
      if (status !== 200) return false
      if (data.name && data.name !== entry.name && adopt(entry, data.name) && entry.label) entry.label = data.name
      entry.verified = !data.name || data.name === entry.name
      // A name lost in recovery is retried now and then until it is free again.
      if (entry.verified && entry.reclaim && entry.name !== entry.label && Date.now() >= entry.claimAt) {
        entry.claimAt = Date.now() + 30_000
        await claim(entry, entry.label).then(() => { entry.reclaim = false }, () => {})
      }
      await save(sessionID, entry)
      return entry.verified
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
      const prompt = raw ? text : await decorate(entry, text)
      if (!live(entry)) throw new Error('left agentchattr')
      await ctx.session.prompt({ sessionID, text: prompt, delivery: 'queue' })
      if (!entry.busy && typeof ctx.session.wait === 'function') {
        entry.busy = true
        ctx.session.wait({ sessionID }).catch(() => {}).finally(() => { entry.busy = false })
      }
    }

    // Each session polls on its own, so one slow delivery never holds up another session.
    async function poll(sessionID, entry) {
      if (entry.polling || !entry.verified || !live(entry) || Date.now() < entry.retryAt) return
      entry.polling = true
      try {
        entry.pending.push(...promptsFor(await takeNotes(queueFile(entry.name))))
        while (entry.pending.length && live(entry)) {
          await deliver(sessionID, entry, entry.pending[0])
          entry.pending.shift()
        }
      } catch (error) {
        if (!live(entry)) return
        console.warn(`agentchattr: could not deliver to ${sessionID}: ${error.message}`)
        if (await ctx.session.get({ sessionID }).then(() => false, () => true)) await disconnect(sessionID)
        else entry.retryAt = Date.now() + retryMs // keep the prompts and try again
      } finally {
        entry.polling = false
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
        input: { type: 'object', properties: { name: { type: 'string', description: '1-32 lowercase letters, digits and dashes' } } },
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
      for (const tool of catalog.filter(t => !HIDDEN_TOOLS.has(t.name))) {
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

    // Sessions that joined before a reload keep their identity once a heartbeat confirms it.
    let cursor
    do {
      const page = await ctx.storage.scan({ prefix: 'session/', after: cursor })
      for (const { key, value } of page.entries) {
        if (value?.directory === directory && value.token && queueName(value.name)) {
          const sessionID = key.slice('session/'.length)
          void heartbeat(sessionID, track(sessionID, value, false))
        }
      }
      cursor = page.next
    } while (cursor)

    const beat = setInterval(() => {
      for (const [sessionID, entry] of sessions) void heartbeat(sessionID, entry)
    }, heartbeatMs)
    const watch = setInterval(() => {
      for (const [sessionID, entry] of sessions) void poll(sessionID, entry)
    }, pollMs)
    return () => {
      disposed = true
      clearInterval(beat)
      clearInterval(watch)
      for (const entry of sessions.values()) void entry.mcp.close()
    }
  },
}
