/**
 * Containment test: a managed Session runs inside its own folder; tightening
 * its DSH sandbox policy is opt-in. Run: node test/containment.test.mjs
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'

let failures = 0
const results = []

/** Assert one condition and keep its failure detail. */
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  if (!ok) failures += 1
}

/** Build a fake Host context that exposes the sandbox and prompt services. */
function makeCtx(world) {
  const handlers = new Map()
  const ctx = {
    handlers,
    logger: { info: () => {}, warn: (message) => world.warnings.push(String(message)) },
    get(name) {
      if (name === 'workingDirectory') {
        return {
          defaultDirectory: world.workspace,
          get: (session) => world.cwd.get(String(session.id)) ?? session.header.cwd,
          set: async (agent, path) => {
            world.cwd.set(String(agent.id), path)
            world.cwdSets.push(path)
            return path
          },
        }
      }
      if (name === 'workspaceRegistry') {
        return { list: () => [{ workspaceId: 'ws-1', path: world.workspace, sessionIds: [] }] }
      }
      if (name === 'sessionTitle') return { get: () => undefined }
      if (name === 'sessionPersistence') return { stat: async () => ({ id: 'x' }) }
      if (name === 'sandboxPolicy') {
        return {
          resolve: ({ session }) => ({
            mode: world.modes.get(String(session.id)) ?? world.defaultMode,
          }),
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
  ctx.inject = (names, callback) => {
    if (names[0] !== 'systemPrompt') return
    world.injected = true
    const scope = {
      systemPrompt: {
        context(definition) {
          world.promptContext = definition
          return () => {
            world.promptContext = undefined
          }
        },
      },
      effect(factory) {
        const dispose = factory()
        world.promptDispose = dispose
        return dispose
      },
    }
    callback(scope)
  }
  return ctx
}

/** Build a fake Session whose append updates the model's sandbox projection. */
function makeSession(world, id, header) {
  return {
    id,
    header,
    append(type, data) {
      world.events.push({ id, type, data })
      if (type === 'sandbox/mode') world.modes.set(id, data.mode)
    },
  }
}

/** Drive the plugin's agent/pre-step waterfall for one agent. */
async function runStep(ctx, agent) {
  for (const listener of ctx.handlers.get('agent/pre-step') ?? []) {
    const result = await listener({ agent, messages: [], turn: 1, step: 1 }, () => Promise.resolve({ kind: 'continue' }))
    if (result !== undefined) return result
  }
  return undefined
}

/** Create an isolated workspace/world for one scenario. */
async function makeWorld() {
  const root = await mkdtemp(join(tmpdir(), 'session-folders-containment-'))
  const workspace = join(root, 'Space')
  const outside = join(root, 'Outside')
  await mkdir(workspace, { recursive: true })
  await mkdir(outside, { recursive: true })
  const world = {
    root,
    workspace,
    outside,
    warnings: [],
    cwd: new Map(),
    cwdSets: [],
    modes: new Map(),
    events: [],
    defaultMode: 'danger-full-access',
    injected: false,
    promptContext: undefined,
    promptDispose: undefined,
  }
  return world
}

// --- 1. A Session that started elsewhere is moved into its own folder -------
{
  const world = await makeWorld()
  const ctx = makeCtx(world)
  const dispose = apply(ctx, { enforceWorkspaceWrite: true })
  const session = makeSession(world, 'session-outside1', { cwd: world.workspace })
  const agent = { id: session.id, session }
  world.cwd.set(session.id, world.outside)
  world.modes.set(session.id, 'danger-full-access')

  await runStep(ctx, agent)
  const folder = join(world.workspace, '会话-outside1')
  check('a Session running outside its Workspace is moved into its folder',
    world.cwd.get(session.id) === folder, String(world.cwd.get(session.id)))
  check('the moved folder belongs to the Session', existsSync(folder), folder)
  check('danger-full-access is changed to workspace-write',
    world.modes.get(session.id) === 'workspace-write', String(world.modes.get(session.id)))
  check('the mode change is persisted as a sandbox/mode event',
    world.events.some((event) => event.id === session.id && event.type === 'sandbox/mode'
      && event.data.mode === 'workspace-write'), JSON.stringify(world.events))
  const marker = JSON.parse(await readFile(join(folder, '.dsh-session-folder.json'), 'utf8'))
  check('the folder carries the Session marker', marker.sessionId === session.id, JSON.stringify(marker))

  check('the prompt context was registered', world.promptContext !== undefined && world.injected)
  const prompt = world.promptContext?.text({ agent, session }) ?? ''
  check('the prompt names the Session folder', prompt.includes(folder), prompt)
  check('the prompt forbids using system temp directories',
    prompt.includes('TEMP') && prompt.includes('临时目录') && prompt.includes('不要使用系统临时目录'), prompt)
  check('the prompt forbids writing to Downloads and the desktop',
    prompt.includes('下载目录') && prompt.includes('桌面'), prompt)
  check('the prompt requires downloads, exports and temporary files to stay inside',
    prompt.includes('生成、下载、复制、导出、解压、转换') && prompt.includes('所有文件'), prompt)
  dispose()
  await rm(world.root, { recursive: true, force: true })
}

// --- 2. read-only Sessions are never loosened --------------------------------
{
  const world = await makeWorld()
  const ctx = makeCtx(world)
  const dispose = apply(ctx, { enforceWorkspaceWrite: true })
  const session = makeSession(world, 'session-readonly', { cwd: world.workspace })
  world.cwd.set(session.id, world.outside)
  world.modes.set(session.id, 'read-only')

  await runStep(ctx, { id: session.id, session })
  check('a read-only Session stays read-only',
    world.modes.get(session.id) === 'read-only', String(world.modes.get(session.id)))
  check('no sandbox/mode event is appended for a read-only Session',
    !world.events.some((event) => event.id === session.id && event.type === 'sandbox/mode'),
    JSON.stringify(world.events))
  check('a read-only Session is still moved into its folder',
    world.cwd.get(session.id) === join(world.workspace, '会话-readonly'),
    String(world.cwd.get(session.id)))
  dispose()
  await rm(world.root, { recursive: true, force: true })
}

// --- 3. An already workspace-write Session is left on the strict setting ----
{
  const world = await makeWorld()
  const ctx = makeCtx(world)
  const dispose = apply(ctx, { enforceWorkspaceWrite: true })
  const session = makeSession(world, 'session-wwwrite1', { cwd: world.workspace })
  world.cwd.set(session.id, world.workspace)
  world.modes.set(session.id, 'workspace-write')

  await runStep(ctx, { id: session.id, session })
  check('workspace-write is not re-appended',
    !world.events.some((event) => event.id === session.id && event.type === 'sandbox/mode'),
    JSON.stringify(world.events))
  check('workspace-write remains in effect', world.modes.get(session.id) === 'workspace-write')
  dispose()
  await rm(world.root, { recursive: true, force: true })
}

// --- 4. A Session already in its folder is not duplicated -------------------
{
  const world = await makeWorld()
  const ctx = makeCtx(world)
  const dispose = apply(ctx, { enforceWorkspaceWrite: true })
  const session = makeSession(world, 'session-inside1', { cwd: world.workspace })
  const own = join(world.workspace, '会话-inside1')
  await mkdir(own, { recursive: true })
  await writeFile(
    join(own, '.dsh-session-folder.json'),
    JSON.stringify({ plugin: 'dsh-session-folders', sessionId: session.id }),
    'utf8',
  )
  world.cwd.set(session.id, own)
  world.modes.set(session.id, 'danger-full-access')

  await runStep(ctx, { id: session.id, session })
  const names = await readdir(world.workspace)
  check('an already-contained Session keeps its folder',
    world.cwd.get(session.id) === own && names.filter((name) => name.startsWith('会话-')).length === 1,
    `${world.cwd.get(session.id)} / ${names.join(',')}`)
  check('an already-contained Session is still tightened to workspace-write',
    world.modes.get(session.id) === 'workspace-write', String(world.modes.get(session.id)))
  dispose()
  await rm(world.root, { recursive: true, force: true })
}

// --- 5. Subagents share the parent folder and are tightened too -------------
{
  const world = await makeWorld()
  const ctx = makeCtx(world)
  const dispose = apply(ctx, { enforceWorkspaceWrite: true })
  const parent = makeSession(world, 'session-parent1', { cwd: world.workspace })
  const parentAgent = { id: parent.id, session: parent }
  world.cwd.set(parent.id, world.workspace)
  await runStep(ctx, parentAgent)
  const parentFolder = world.cwd.get(parent.id)

  const child = makeSession(world, 'session-child1', {
    cwd: world.workspace,
    origin: 'subagent',
    delegationDepth: 1,
    parentSession: parent.id,
  })
  const childAgent = { id: child.id, session: child }
  world.cwd.set(child.id, parentFolder)
  world.modes.set(child.id, 'danger-full-access')

  await runStep(ctx, childAgent)
  const names = await readdir(world.workspace)
  check('a subagent gets no folder of its own',
    names.filter((name) => name.startsWith('会话-')).length === 1, names.join(','))
  check('a subagent stays in the parent folder',
    world.cwd.get(child.id) === parentFolder, String(world.cwd.get(child.id)))
  check('a subagent left at danger-full-access is tightened',
    world.modes.get(child.id) === 'workspace-write', String(world.modes.get(child.id)))
  const childPrompt = world.promptContext?.text({ agent: childAgent, session: child })
  check('a subagent prompt names the parent folder',
    typeof childPrompt === 'string' && childPrompt.includes(parentFolder), String(childPrompt))
  dispose()
  await rm(world.root, { recursive: true, force: true })
}

// --- 6. Opting out of the directory move also opts out of enforcement -------
{
  const world = await makeWorld()
  const ctx = makeCtx(world)
  const dispose = apply(ctx, { moveWorkingDirectory: false, enforceWorkspaceWrite: true })
  const session = makeSession(world, 'session-nomove1', { cwd: world.workspace })
  const agent = { id: session.id, session }
  world.cwd.set(session.id, world.workspace)
  world.modes.set(session.id, 'danger-full-access')

  await runStep(ctx, agent)
  check('moveWorkingDirectory:false keeps the directory unchanged',
    world.cwd.get(session.id) === world.workspace, String(world.cwd.get(session.id)))
  check('moveWorkingDirectory:false does not tighten the sandbox',
    world.modes.get(session.id) === 'danger-full-access', String(world.modes.get(session.id)))
  const prompt = world.promptContext?.text({ agent, session }) ?? ''
  check('moveWorkingDirectory:false contributes no containment prompt', prompt === '', prompt)
  dispose()
  await rm(world.root, { recursive: true, force: true })
}

// --- 7. enforceWorkspaceWrite:false moves but does not change the policy ----
{
  const world = await makeWorld()
  const ctx = makeCtx(world)
  const dispose = apply(ctx, { enforceWorkspaceWrite: false })
  const session = makeSession(world, 'session-sbx', { cwd: world.workspace })
  const agent = { id: session.id, session }
  world.cwd.set(session.id, world.outside)
  world.modes.set(session.id, 'danger-full-access')

  await runStep(ctx, agent)
  check('enforceWorkspaceWrite:false still moves the directory into the folder',
    world.cwd.get(session.id) === join(world.workspace, '会话-sbx'),
    String(world.cwd.get(session.id)))
  check('enforceWorkspaceWrite:false leaves danger-full-access alone',
    world.modes.get(session.id) === 'danger-full-access', String(world.modes.get(session.id)))
  const prompt = world.promptContext?.text({ agent, session }) ?? ''
  check('the containment prompt still applies with the sandbox opt-out',
    prompt.includes(join(world.workspace, '会话-sbx')), prompt)
  dispose()
  await rm(world.root, { recursive: true, force: true })
}

// --- 8. The default moves the directory but leaves the Session's policy ----
{
  const world = await makeWorld()
  const ctx = makeCtx(world)
  const dispose = apply(ctx, {})
  const session = makeSession(world, 'session-default', { cwd: world.workspace })
  const agent = { id: session.id, session }
  world.cwd.set(session.id, world.outside)
  world.modes.set(session.id, 'danger-full-access')

  await runStep(ctx, agent)
  check('the default still moves the directory into the folder',
    world.cwd.get(session.id) === join(world.workspace, '会话-default'),
    String(world.cwd.get(session.id)))
  check('the default leaves danger-full-access alone',
    world.modes.get(session.id) === 'danger-full-access', String(world.modes.get(session.id)))
  check('the default appends no sandbox/mode event',
    !world.events.some((event) => event.id === session.id && event.type === 'sandbox/mode'),
    JSON.stringify(world.events))
  const prompt = world.promptContext?.text({ agent, session }) ?? ''
  check('the default still applies the file-containment prompt',
    prompt.includes(join(world.workspace, '会话-default')), prompt)
  dispose()
  await rm(world.root, { recursive: true, force: true })
}

for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.ok ? '' : `  — ${result.detail}`}`)
}
console.log(`\n${results.length - failures}/${results.length} passed`)
process.exit(failures === 0 ? 0 : 1)
