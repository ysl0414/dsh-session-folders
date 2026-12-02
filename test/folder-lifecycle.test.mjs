/**
 * Behaviour test for dsh-session-folders, driven through a fake Host context.
 * Run: node test/folder-lifecycle.test.mjs
 */

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

let failures = 0
const results = []

/**
 * Assert one condition.
 * @param {string} name - check name.
 * @param {boolean} ok - the condition.
 * @param {string} [detail] - extra context on failure.
 * @returns {void}
 */
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (!ok) failures += 1
}

/**
 * Read the session id a folder's marker names.
 * @param {string} folder - absolute folder path.
 * @returns {Promise<string | null>} the session id, or null without a marker.
 */
async function readMarkerOf(folder) {
  try {
    return JSON.parse(await readFile(join(folder, '.dsh-session-folder.json'), 'utf8')).sessionId
  } catch {
    return null
  }
}

/**
 * Build a fake Host context with the services the plugin reads.
 * @param {object} world - mutable test world.
 * @returns {object} the fake ctx.
 */
function makeCtx(world) {
  const handlers = new Map()
  return {
    handlers,
    logger: { info: () => {}, warn: (message) => world.warnings.push(String(message)) },
    get(name) {
      if (name === 'workingDirectory') {
        return {
          defaultDirectory: world.defaultDirectory,
          get: (session) => world.cwdBySession.get(String(session.id)) ?? session.header.cwd,
          set: async (agent, path) => {
            world.cwdBySession.set(String(agent.id), path)
            world.cwdSets.push(path)
            return path
          },
        }
      }
      if (name === 'workspaceRegistry') {
        return { list: () => world.workspaces }
      }
      if (name === 'sessionTitle') {
        return { get: (session) => world.titles.get(String(session.id)) }
      }
      if (name === 'sessionPersistence') {
        return {
          stat: async (sessionId) => (world.goneSessions.has(String(sessionId)) ? undefined : { id: sessionId }),
        }
      }
      if (name === 'agents') {
        return {
          get: (sessionId) => (agentForSession(world, sessionId)),
        }
      }
      if (name === 'attachments') {
        return {
          fileHostPath: (ref) => world.attachmentPaths.get(String(ref.attachmentId)),
          imageHostPath: (ref) => world.attachmentPaths.get(String(ref.attachmentId)),
        }
      }
      return undefined
    },
    on(name, listener) {
      const list = handlers.get(name) ?? []
      list.push(listener)
      handlers.set(name, list)
      return () => {
        const current = handlers.get(name) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    async emit(name, ...args) {
      for (const listener of handlers.get(name) ?? []) await listener(...args)
    },
  }
}

const agentForSession = (world, sessionId) => world.agents.get(String(sessionId))

/**
 * Emit agent/pre-step for one session, mirroring the waterfall contract.
 * @param {object} ctx - fake context.
 * @param {object} agent - fake agent.
 * @returns {Promise<object>} the decision.
 */
async function runStep(ctx, agent) {
  let called = 0
  for (const listener of ctx.handlers.get('agent/pre-step') ?? []) {
    const result = await listener({ agent, messages: [], turn: 1, step: 1 }, () => {
      called += 1
      return Promise.resolve({ kind: 'continue' })
    })
    if (result !== undefined) return result
  }
  return { called }
}

const root = await mkdtemp(join(tmpdir(), 'session-folders-'))
const workspace = join(root, 'Space')
await mkdir(workspace, { recursive: true })

const attachmentSource = join(root, 'note.txt')
await writeFile(attachmentSource, 'hello upload\n', 'utf8')

const world = {
  warnings: [],
  cwdSets: [],
  defaultDirectory: workspace,
  workspaces: [{ workspaceId: 'ws-1', path: workspace, sessionIds: [] }],
  titles: new Map(),
  cwdBySession: new Map(),
  goneSessions: new Set(),
  agents: new Map(),
  attachmentPaths: new Map([['att-1', attachmentSource]]),
}

const ctx = makeCtx(world)
const dispose = apply(ctx, {})

// --- 1. A session gets a folder when it is created ---------------------------
const sessionA = { id: 'session-aaaa1111', header: { cwd: workspace, isSeeded: false } }
world.cwdBySession.set(sessionA.id, workspace)
world.agents.set(sessionA.id, { id: sessionA.id, session: sessionA })

await ctx.emit('session/created', sessionA)
await new Promise((done) => setTimeout(done, 60))

const entriesAfterCreate = await readdir(workspace)
const folderOnCreate = entriesAfterCreate.find((name) => name.startsWith('会话-'))
check('folder appears as soon as the session is created', folderOnCreate !== undefined,
  `entries=${entriesAfterCreate.join(',')}`)
check('the working directory is not moved at creation',
  world.cwdBySession.get(sessionA.id) === workspace,
  String(world.cwdBySession.get(sessionA.id)))

await runStep(ctx, world.agents.get(sessionA.id))

const entriesAfterA = await readdir(workspace)
const folderA = entriesAfterA.find((name) => name.startsWith('会话-'))
check('folder created for a new session', folderA !== undefined, `entries=${entriesAfterA.join(',')}`)
check('folder name falls back to the session id before a title exists',
  folderA === '会话-aaaa1111', `got ${folderA}`)

const markerA = JSON.parse(await readFile(join(workspace, folderA, '.dsh-session-folder.json'), 'utf8'))
check('marker records the owning session', markerA.sessionId === sessionA.id, JSON.stringify(markerA))
check('marker records the plugin', markerA.plugin === 'dsh-session-folders', JSON.stringify(markerA))

check('working directory switched into the folder',
  world.cwdBySession.get(sessionA.id) === join(workspace, folderA),
  String(world.cwdBySession.get(sessionA.id)))

// --- 2. A second step does not create a second folder ------------------------
await runStep(ctx, world.agents.get(sessionA.id))
const entriesAfterSecondStep = await readdir(workspace)
const sessionFolders = entriesAfterSecondStep.filter((name) => name.startsWith('会话-'))
check('a second step is idempotent', sessionFolders.length === 1, sessionFolders.join(','))

// --- 3. A title renames the folder ------------------------------------------
world.titles.set(sessionA.id, '季度复盘: 预算 / 排期')
await ctx.emit('session/event', sessionA, {
  type: 'session/title',
  data: { title: '季度复盘: 预算 / 排期', messageSeqs: [], source: { kind: 'user' } },
})
await new Promise((done) => setTimeout(done, 60))

const afterRename = await readdir(workspace)
const renamed = afterRename.find((name) => name.startsWith('会话-季度复盘'))
check('folder follows the title', renamed !== undefined, afterRename.join(','))
check('illegal characters are sanitized', renamed === '会话-季度复盘- 预算 - 排期', `got ${renamed}`)
check('working directory follows the rename',
  world.cwdBySession.get(sessionA.id) === join(workspace, renamed),
  String(world.cwdBySession.get(sessionA.id)))

// --- 4. Uploads are collected ------------------------------------------------
// `SessionEventMap['user/message']` is a UserMessage, so the blocks live on
// `data.content`. A real event carries id/role/source as well; the shape below
// is copied from one.
await ctx.emit('session/event', sessionA, {
  type: 'user/message',
  data: {
    id: 'msg-1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'file', attachment: { attachmentId: 'att-1', name: 'note.txt', bytes: 13 } }],
  },
})
await runStep(ctx, world.agents.get(sessionA.id))
await new Promise((done) => setTimeout(done, 60))

const uploadPath = join(workspace, renamed, '上传文件', 'note.txt')
check('attachment copied into 上传文件/', existsSync(uploadPath), uploadPath)
if (existsSync(uploadPath)) {
  check('attachment content preserved', (await readFile(uploadPath, 'utf8')) === 'hello upload\n', '')
}

// --- 5. A different session never reuses another session's folder -----------
const sessionB = { id: 'session-bbbb2222', header: { cwd: workspace } }
world.cwdBySession.set(sessionB.id, workspace)
world.agents.set(sessionB.id, { id: sessionB.id, session: sessionB })
await runStep(ctx, world.agents.get(sessionB.id))
const afterB = await readdir(workspace)
check('a second session gets its own folder',
  afterB.filter((name) => name.startsWith('会话-')).length === 2, afterB.join(','))

// --- 6. A user folder with a similar name is untouched ----------------------
await mkdir(join(workspace, '会话-手工创建'), { recursive: true })

// --- 6a. A session already sitting in its own named folder claims it ---------
// This is the pre-existing-folder case: a Session whose directory is already
// `会话-<title>` under its Workspace owns that folder even without a marker.
{
  const legacyFolder = join(workspace, '会话-旧插件建的文件夹')
  await mkdir(legacyFolder, { recursive: true })
  await writeFile(join(legacyFolder, 'kept.md'), 'existing work\n', 'utf8')
  const legacySession = { id: 'session-dddd4444', header: { cwd: workspace, isSeeded: false } }
  world.cwdBySession.set(legacySession.id, legacyFolder)
  world.agents.set(legacySession.id, { id: legacySession.id, session: legacySession })
  await runStep(ctx, world.agents.get(legacySession.id))
  await new Promise((done) => setTimeout(done, 60))

  const names = await readdir(workspace)
  check('an existing owned folder is claimed instead of duplicated',
    !names.some((name) => name.startsWith('会话-旧插件建的文件夹-')), names.join(','))
  const marker = await readMarkerOf(legacyFolder)
  check('claiming writes the ownership marker', marker === legacySession.id, String(marker))
  check('claiming keeps the folder contents',
    existsSync(join(legacyFolder, 'kept.md')), legacyFolder)
}

// --- 6b. A subagent session gets no folder and does not move ---------------
{
  const subagent = {
    id: 'session-cccc3333',
    header: { cwd: workspace, origin: 'subagent', delegationDepth: 1 },
  }
  world.cwdBySession.set(subagent.id, workspace)
  world.agents.set(subagent.id, { id: subagent.id, session: subagent })
  await runStep(ctx, world.agents.get(subagent.id))
  await new Promise((done) => setTimeout(done, 60))
  const names = await readdir(workspace)
  check('a subagent session gets no folder',
    !names.some((name) => name.includes('cccc3333')), names.join(','))
  check('a subagent session keeps its directory',
    world.cwdBySession.get(subagent.id) === workspace,
    String(world.cwdBySession.get(subagent.id)))
}

// --- 7. Archiving (removed from live registry, log still present) keeps files
await ctx.emit('api-session/removed', sessionB.id)
await new Promise((done) => setTimeout(done, 900))
check('a session that is only detached keeps its folder',
  existsSync(join(workspace, '会话-bbbb2222')), (await readdir(workspace)).join(','))

// --- 8. Permanent deletion removes the folder -------------------------------
world.goneSessions.add(sessionB.id)
await ctx.emit('api-session/removed', sessionB.id)
await new Promise((done) => setTimeout(done, 3200))
check('a permanently deleted session loses its folder',
  !existsSync(join(workspace, '会话-bbbb2222')), (await readdir(workspace)).join(','))

// --- 9. A folder whose marker names another session survives ----------------
await mkdir(join(workspace, '会话-foreign'), { recursive: true })
await writeFile(
  join(workspace, '会话-foreign', '.dsh-session-folder.json'),
  JSON.stringify({ plugin: 'dsh-session-folders', sessionId: 'session-someone-else' }),
  'utf8',
)
world.goneSessions.add(sessionA.id)
await ctx.emit('api-session/removed', sessionA.id)
await new Promise((done) => setTimeout(done, 3200))
check('a foreign marker blocks removal',
  existsSync(join(workspace, '会话-foreign')), (await readdir(workspace)).join(','))

// --- 10. Disposal removes listeners and timers ------------------------------
dispose()
check('disposal unregisters every listener',
  [...ctx.handlers.values()].every((list) => list.length === 0),
  String(ctx.handlers.size))

// --- 10b. A restart loses the in-memory map, so a leftover folder is kept ----
// The plugin cannot tell a deletion from a Workspace move once the reason is
// gone, so it keeps a folder it did not create in this process.
{
  const restartRoot = await mkdtemp(join(tmpdir(), 'session-folders-restart-'))
  const restartWs = join(restartRoot, 'Space')
  const restartFolder = join(restartWs, '会话-重启前的会话')
  await mkdir(restartFolder, { recursive: true })
  await writeFile(
    join(restartFolder, '.dsh-session-folder.json'),
    JSON.stringify({ plugin: 'dsh-session-folders', sessionId: 'session-restart99' }),
    'utf8',
  )
  await writeFile(join(restartFolder, 'kept.txt'), 'data\n', 'utf8')

  const restartWorld = {
    warnings: [],
    cwdSets: [],
    defaultDirectory: restartWs,
    workspaces: [{ workspaceId: 'ws-1', path: restartWs, sessionIds: [] }],
    titles: new Map(),
    cwdBySession: new Map(),
    goneSessions: new Set(),
    agents: new Map(),
    attachmentPaths: new Map(),
  }
  const restartCtx = makeCtx(restartWorld)
  const restartDispose = apply(restartCtx, {})

  // Still present in persistence: a move/restart, not a deletion.
  await restartCtx.emit('api-session/removed', 'session-restart99')
  await new Promise((done) => setTimeout(done, 1200))
  check('no folder is removed while the session log still exists',
    existsSync(restartFolder), (await readdir(restartWs)).join(','))

  // The log is gone, but this process never created the folder.
  restartWorld.goneSessions.add('session-restart99')
  await restartCtx.emit('api-session/removed', 'session-restart99')
  await new Promise((done) => setTimeout(done, 1200))
  check('a folder from an earlier process is kept rather than guessed at',
    existsSync(restartFolder), (await readdir(restartWs)).join(','))

  // Once the Session runs here, the plugin adopts the folder; deleting it then
  // removes the folder.
  const adoptedSession = { id: 'session-restart99', header: { cwd: restartWasRoot() } }
  function restartWasRoot() {
    return restartWs
  }
  restartWorld.cwdBySession.set('session-restart99', restartFolder)
  restartWorld.agents.set('session-restart99', { id: 'session-restart99', session: adoptedSession })
  await runStep(restartCtx, restartWorld.agents.get('session-restart99'))
  check('an existing folder is adopted at the next step',
    existsSync(join(restartFolder, '.dsh-session-folder.json')), restartFolder)

  await restartCtx.emit('api-session/removed', 'session-restart99')
  await new Promise((done) => setTimeout(done, 1200))
  check('an adopted folder is removed on deletion',
    !existsSync(restartFolder), (await readdir(restartWs)).join(','))

  restartDispose()
  await rm(restartRoot, { recursive: true, force: true })
}

// --- 11. enabled: false is inert --------------------------------------------
const inertWorld = { ...world, warnings: [], cwdSets: [], cwdBySession: new Map(), agents: new Map(), titles: new Map() }
inertWorld.goneSessions = new Set()
inertWorld.attachmentPaths = world.attachmentPaths
inertWorld.workspaces = [{ workspaceId: 'ws-1', path: workspace, sessionIds: [] }]
const inertCtx = makeCtx(inertWorld)
const inertDispose = apply(inertCtx, { enabled: false })
check('enabled:false registers nothing', inertCtx.handlers.size === 0, String(inertCtx.handlers.size))
inertDispose()

await rm(root, { recursive: true, force: true })

for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.ok ? '' : `  — ${result.detail}`}`)
}
console.log(`\n${results.length - failures}/${results.length} passed`)
process.exit(failures === 0 ? 0 : 1)
