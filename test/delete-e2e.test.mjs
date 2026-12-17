/**
 * End-to-end check of the real deletion path, driven through a Host context
 * that mirrors the live services (persistence, markers, registry).
 *
 * The point is to prove `deleteSessionAndFolder` — the function the sidebar
 * confirmation calls — removes both the Session and the folder, and refuses to
 * touch a folder it does not own.
 *
 * Run: node test/delete-e2e.test.mjs
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failures = 0
const results = []

/**
 * Assert one condition.
 * @param {string} name - check name.
 * @param {boolean} ok - the condition.
 * @param {string} [detail] - context on failure.
 * @returns {void}
 */
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (!ok) failures += 1
}

const root = await mkdtemp(join(tmpdir(), 'session-folders-e2e-'))
const workspace = join(root, 'Space')
await mkdir(workspace, { recursive: true })

const sessionId = 'session-e2e-delete'
const folder = join(workspace, '会话-端到端测试')
await mkdir(join(folder, '上传文件'), { recursive: true })
await writeFile(join(folder, 'sample.txt'), 'data\n', 'utf8')
await writeFile(join(folder, '上传文件', 'upload.txt'), 'uploaded\n', 'utf8')
await writeFile(join(folder, '.dsh-session-folder.json'), JSON.stringify({
  plugin: 'dsh-session-folders',
  sessionId,
}), 'utf8')

// A folder owned by a DIFFERENT session, which must survive.
const foreign = join(workspace, '会话-别人的文件夹')
await mkdir(foreign, { recursive: true })
await writeFile(join(foreign, 'keep.txt'), 'keep\n', 'utf8')
await writeFile(join(foreign, '.dsh-session-folder.json'), JSON.stringify({
  plugin: 'dsh-session-folders',
  sessionId: 'session-somebody-else',
}), 'utf8')

// A plain user folder with no marker at all, which must also survive.
const plain = join(workspace, '会话-用户自己建的')
await mkdir(plain, { recursive: true })
await writeFile(join(plain, 'mine.txt'), 'mine\n', 'utf8')

// A folder whose Session log was already removed: only the stale UI row and
// this plugin-owned folder remain.
const ghostId = 'session-e2e-ghost'
const ghostFolder = join(workspace, '会话-已删除会话的残留')
await mkdir(ghostFolder, { recursive: true })
await writeFile(join(ghostFolder, 'keep.txt'), 'ghost\n', 'utf8')
await writeFile(join(ghostFolder, '.dsh-session-folder.json'), JSON.stringify({
  plugin: 'dsh-session-folders',
  sessionId: ghostId,
}), 'utf8')

const calls = { deleted: [] }
const detached = []
const events = []
const workspaceRecord = {
  workspaceId: 'ws-1',
  path: workspace,
  title: 'Space',
  sessionIds: [],
  archivedSessionIds: [],
  async detachSession(id) {
    detached.push(String(id))
    this.sessionIds = this.sessionIds.filter((candidate) => candidate !== String(id))
  },
}
const world = {
  workspaces: [workspaceRecord],
  goneSessions: new Set(),
  agents: new Map(),
  pendingSessions: new Set(),
}

// A fake JSONL persistence root shaped like the real one:
//   <root>/<project>/<sessionId>/session.v4.jsonl
const sessionsRoot = join(root, 'sessions')
const projectDir = join(sessionsRoot, '--d-zbw-space--')
const artifactDir = join(projectDir, sessionId)
await mkdir(artifactDir, { recursive: true })
await writeFile(join(artifactDir, 'session.v4.jsonl'), '{"type":"session"}\n', 'utf8')

// A second Session that must survive.
const survivorId = 'session-e2e-survivor'
const survivorDir = join(projectDir, survivorId)
await mkdir(survivorDir, { recursive: true })
await writeFile(join(survivorDir, 'session.v4.jsonl'), '{"type":"session"}\n', 'utf8')

const ctx = {
  logger: { info: () => {}, warn: () => {} },
  emit(name, ...args) {
    events.push([name, ...args])
  },
  get(name) {
    if (name === 'workspaceRegistry') {
      // Deliberately NO deleteSession: this is the shipped behaviour, and the
      // plugin must work without the archive-manager that adds it.
      return { list: () => world.workspaces }
    }
    if (name === 'sessionPersistence') {
      return {
        root: sessionsRoot,
        // DSH 0.3 can hold a created Session in memory with no artifact yet.
        // `flush()` materializes it, as the real JSONL backend does.
        flush: async () => {
          for (const pendingId of [...world.pendingSessions]) {
            const dir = join(projectDir, pendingId)
            await mkdir(dir, { recursive: true })
            await writeFile(join(dir, 'session.v4.jsonl'), '{"type":"session"}\n', 'utf8')
            world.pendingSessions.delete(pendingId)
          }
        },
        // Report the artifact the way the real backend does, so the primary
        // discovery strategy (snapshot.location.path) is exercised.
        stat: async (id) => {
          const key = String(id)
          if (world.goneSessions.has(key)) return undefined
          if (world.pendingSessions.has(key)) return { revision: 'memory:1' }
          const dir = join(projectDir, key)
          if (!existsSync(dir)) return undefined
          return { location: { kind: 'jsonl', path: join(dir, 'session.v4.jsonl') } }
        },
      }
    }
    if (name === 'workingDirectory') {
      return {
        defaultDirectory: workspace,
        get: (session) => session?.header?.cwd,
        set: async () => workspace,
      }
    }
    if (name === 'sessionTitle') return { get: () => undefined }
    if (name === 'attachments') return undefined
    if (name === 'agents') return { get: (id) => world.agents.get(String(id)) }
    if (name === 'connection') {
      // DSH 0.3 removed requestRejection; admission now arrives as the route
      // handler's Peer argument, which `invoke` passes below.
      return {}
    }
    if (name === 'webServer') return undefined
    if (name === 'sessionProjectionCache') return undefined
    return undefined
  },
  on() {
    return () => {}
  },
  effect(callback) {
    return callback()
  },
}

// Load the plugin and reach the deletion helper through the HTTP-free path:
// the module exports only `apply`, so we drive it through the same description
// and removal logic by invoking the Host route handlers it registers. A stub
// web server captures them.
const routes = new Map()
ctx.get = ((original) => (name) => {
  if (name === 'webServer') {
    return {
      register: (route) => {
        routes.set(route.path, route.handler)
        return () => routes.delete(route.path)
      },
    }
  }
  return original(name)
})(ctx.get)

const { apply } = await import('../index.js')
const dispose = apply(ctx, {})

check('the plugin registered its deletion routes', routes.has('/api/dsh-session-folders/delete'),
  [...routes.keys()].join(','))

/**
 * Invoke a registered route handler with a fake request/response pair.
 * @param {string} path - route path.
 * @param {object} body - JSON body.
 * @returns {Promise<{status: number, json: object | null}>} the response.
 */
function invoke(path, body) {
  const handler = routes.get(path)
  return new Promise((resolveP) => {
    const listeners = new Map()
    let status = 0
    let sent = ''
    const request = {
      method: 'POST',
      headers: { 'content-type': 'application/json', host: '127.0.0.1:49155' },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, listener) {
        listeners.set(event, listener)
        return request
      },
    }
    const response = {
      writeHead(nextStatus) {
        status = nextStatus
        return response
      },
      setHeader() {},
      end(chunk) {
        sent = chunk === undefined ? '' : String(chunk)
        resolveP({ status, json: sent === '' ? null : JSON.parse(sent) })
      },
    }
    const peer = { principal: { kind: 'owner' } }
    Promise.resolve(handler(request, response, peer)).then(() => undefined).catch(() => undefined)
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    queueMicrotask(() => {
      listeners.get('data')?.(payload)
      listeners.get('end')?.()
    })
  })
}

// --- 1. The preview names the exact folder and file count -------------------
const preview = await invoke('/api/dsh-session-folders/delete-preview', { sessionId })
check('preview answers', preview.status === 200, JSON.stringify(preview))
check('preview names the owning folder', preview.json?.preview?.folder === folder,
  JSON.stringify(preview.json?.preview))
check('preview counts the files inside', preview.json?.preview?.files >= 2,
  String(preview.json?.preview?.files))

// --- 2. The deletion removes both -------------------------------------------
const deletion = await invoke('/api/dsh-session-folders/delete', { sessionId })
check('deletion answers ok', deletion.status === 200 && deletion.json?.ok === true,
  JSON.stringify(deletion))
check('the session artifact is gone', !existsSync(artifactDir), artifactDir)
check('a sibling session artifact survives', existsSync(survivorDir), survivorDir)
check('the folder is gone', !existsSync(folder), folder)
check('the deleted session is detached from the workspace', detached.includes(sessionId),
  detached.join(','))
check('the deleted session is announced as removed',
  events.some(([name, id]) => name === 'api-session/removed' && id === sessionId), JSON.stringify(events))

// --- 3. Nothing else was touched -------------------------------------------
check("another session's folder survives", existsSync(foreign), (await readdirSafe(workspace)).join(','))
check('a folder with no marker survives', existsSync(plain), (await readdirSafe(workspace)).join(','))
check('the surviving folder keeps its file',
  existsSync(join(foreign, 'keep.txt')) && existsSync(join(plain, 'mine.txt')), '')

/**
 * List a directory's names, or an empty list when it is gone.
 * @param {string} path - directory.
 * @returns {Promise<string[]>} names.
 */
async function readdirSafe(path) {
  try {
    const { readdir } = await import('node:fs/promises')
    return await readdir(path)
  } catch {
    return []
  }
}

// --- 4. An unknown session is refused, not silently "succeeding" ------------
const unknown = await invoke('/api/dsh-session-folders/delete', { sessionId: 'session-does-not-exist' })
check('deleting a session with no artifact is refused',
  unknown.status !== 200, JSON.stringify(unknown))

// --- 4b. A *running* session is refused before any file is touched ----------
// DSH keeps an Agent object for every opened Session, so existence alone must
// not block a deletion — only `status === 'running'` may.
world.agents.set(survivorId, { id: survivorId, status: 'running' })
const live = await invoke('/api/dsh-session-folders/delete', { sessionId: survivorId })
check('a running session is refused', live.status !== 200, JSON.stringify(live))
check('the running session artifact is untouched', existsSync(survivorDir), survivorDir)

// An idle Agent must NOT block deletion: this is the case the sidebar hits for
// almost every session, and refusing it made the feature unusable.
world.agents.set(survivorId, { id: survivorId, status: 'idle' })
const idle = await invoke('/api/dsh-session-folders/delete-preview', { sessionId: survivorId })
check('an idle session is not reported as running',
  idle.status === 200 && idle.json?.ok === true, JSON.stringify(idle))
world.agents.delete(survivorId)

// --- 4c. A stale row whose log is already gone can still be cleaned up ------
workspaceRecord.sessionIds.unshift(ghostId)
const ghostPreview = await invoke('/api/dsh-session-folders/delete-preview', { sessionId: ghostId })
check('a stale session preview reports its missing log',
  ghostPreview.status === 200 && ghostPreview.json?.preview?.logExists === false,
  JSON.stringify(ghostPreview))
check('a stale session preview still finds its owned folder',
  ghostPreview.json?.preview?.folder === ghostFolder,
  JSON.stringify(ghostPreview.json?.preview))

const ghost = await invoke('/api/dsh-session-folders/delete', { sessionId: ghostId })
check('deleting a stale session succeeds as a cleanup',
  ghost.status === 200 && ghost.json?.ok === true && ghost.json?.result?.alreadyGone === true,
  JSON.stringify(ghost))
check('the stale session folder is removed', !existsSync(ghostFolder), ghostFolder)
check('the stale session is detached from the workspace',
  detached.includes(ghostId) && !workspaceRecord.sessionIds.includes(ghostId),
  workspaceRecord.sessionIds.join(','))
check('the stale session is announced as removed',
  events.some(([name, id]) => name === 'api-session/removed' && id === ghostId), JSON.stringify(events))

// --- 4d. A pending (not yet materialized) Session can still be deleted -----
const pendingId = 'session-e2e-pending'
const pendingFolder = join(workspace, '会话-尚未落盘的会话')
await mkdir(pendingFolder, { recursive: true })
await writeFile(join(pendingFolder, '.dsh-session-folder.json'), JSON.stringify({
  plugin: 'dsh-session-folders',
  sessionId: pendingId,
}), 'utf8')
world.pendingSessions.add(pendingId)
workspaceRecord.sessionIds.unshift(pendingId)
const pendingPreview = await invoke('/api/dsh-session-folders/delete-preview', { sessionId: pendingId })
check('a pending session is still reported as existing',
  pendingPreview.status === 200 && pendingPreview.json?.preview?.logExists === true,
  JSON.stringify(pendingPreview))
const pending = await invoke('/api/dsh-session-folders/delete', { sessionId: pendingId })
check('a pending session is flushed and deleted',
  pending.status === 200 && pending.json?.result?.deleted === true && pending.json?.result?.alreadyGone === false,
  JSON.stringify(pending))
check('the pending session artifact is gone', !existsSync(join(projectDir, pendingId)),
  join(projectDir, pendingId))
check('the pending session folder is gone', !existsSync(pendingFolder), pendingFolder)

// --- 5. A malformed id is rejected before any filesystem work ---------------
const bad = await invoke('/api/dsh-session-folders/delete', { sessionId: '../../Windows' })
check('a path-shaped id is rejected', bad.status === 400, JSON.stringify(bad))

dispose()
await rm(root, { recursive: true, force: true })

for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.ok ? '' : `  — ${result.detail}`}`)
}
console.log(`\n${results.length - failures}/${results.length} passed`)
process.exit(failures === 0 ? 0 : 1)
