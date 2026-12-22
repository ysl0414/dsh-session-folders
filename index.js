/**
 * Session folders — one folder per Session, inside that Session's Workspace.
 *
 * What the user sees, in order:
 *
 * 1. The first time a Session is about to run (its first model step), the plugin
 *    creates `<workspace>/会话-<title>` and switches that Session's working
 *    directory into it — even if it was running somewhere else, and the
 *    model is told to keep temporary and downloaded files there too. When
 *    `enforceWorkspaceWrite` is enabled explicitly, the Session is also
 *    confined to workspace-write with that folder as the workspace root;
 *    that policy override is off by default so DSH's own per-Session
 *    permission choice is respected.
 * 2. Files the user attaches to that Session are copied into the folder's
 *    `上传文件/` subdirectory.
 * 3. When the Session is permanently deleted the folder goes with it; a folder
 *    whose marker names a different Session is never touched, and archiving a
 *    Session leaves its folder alone.
 *
 * The folder is created at the first step rather than at Session creation on
 * purpose: the sidebar reuses one blank placeholder Session per Workspace, and
 * moving a placeholder's directory would defeat that reuse and leave a trail of
 * empty folders.
 *
 * Safety model — a folder is removed only when all of these hold: it carries the
 * marker file this plugin wrote, the marker names the exact Session being
 * deleted, it resolves to a direct child of a registered Workspace root, and the
 * Session log is gone from persistence. A Session that merely left the live
 * registry keeps its folder.
 *
 * @module dsh-session-folders
 */

import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

/**
 * Load the schema library the Loader validates `Config` with. It ships with the
 * Harness, so it resolves at runtime; when it does not resolve (a bare unit
 * test outside a profile), the plugin still works through `resolveConfig` and
 * simply offers no Settings page.
 * @returns {object | undefined} schemastery's namespace, when available.
 */
async function loadSchemaLib() {
  try {
    const loaded = await import('@deepseek-ai/schemastery')
    return loaded.default ?? loaded
  } catch {
    return undefined
  }
}

/** Marker file that proves a folder belongs to this plugin. */
const MARKER = '.dsh-session-folder.json'

/** Subdirectory that receives attachments the user sent into the Session. */
const UPLOAD_DIR = '上传文件'

/** Windows reserved device names, which can never be a real directory name. */
const RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
])

/** Default settings; the row's `config` overrides them. */
const DEFAULTS = {
  enabled: true,
  folderPrefix: '会话-',
  moveWorkingDirectory: true,
  collectUploads: true,
  deleteFolderWithSession: true,
  maxRenames: 20,
  enforceWorkspaceWrite: false,
}

/**
 * Declared config schema, so the Settings page renders these fields and the
 * Loader validates them. Absent when the schema library is unavailable; the
 * plugin then falls back to {@link resolveConfig}.
 */
const schemaLib = await loadSchemaLib()

export const Config = schemaLib === undefined ? undefined : schemaLib.object({
  enabled: schemaLib.boolean().default(DEFAULTS.enabled).description('为每个会话创建文件夹（关闭后插件整体不做事）。'),
  folderPrefix: schemaLib.string().default(DEFAULTS.folderPrefix).description('生成文件夹名的前缀。'),
  moveWorkingDirectory: schemaLib.boolean().default(DEFAULTS.moveWorkingDirectory).description('把会话的工作目录切进它的文件夹。'),
  collectUploads: schemaLib.boolean().default(DEFAULTS.collectUploads).description('把会话中上传的图片与文件复制进 上传文件/。'),
  deleteFolderWithSession: schemaLib.boolean().default(DEFAULTS.deleteFolderWithSession).description('永久删除会话时一并删除它的文件夹。'),
  maxRenames: schemaLib.number().step(1).min(0).default(DEFAULTS.maxRenames).description('单个会话因标题变化重命名文件夹的次数上限。'),
  enforceWorkspaceWrite: schemaLib.boolean().default(DEFAULTS.enforceWorkspaceWrite).description('（默认关闭）开启后把处于 danger-full-access 的会话限制为 workspace-write，只允许在该会话文件夹内写入（保留更严格的 read-only）。'),
})

/**
 * Resolve the row's config over defaults, ignoring wrongly typed fields so a
 * typo cannot silently change plugin behavior.
 * @param {unknown} raw - the row's `config` value.
 * @returns {typeof DEFAULTS} resolved settings.
 */
function resolveConfig(raw) {
  const config = { ...DEFAULTS }
  if (raw === null || typeof raw !== 'object') return config
  for (const key of Object.keys(DEFAULTS)) {
    const value = Reflect.get(raw, key)
    if (value === undefined) continue
    if (typeof value === typeof DEFAULTS[key]) config[key] = value
  }
  return config
}

/**
 * Turn arbitrary text into one safe path segment.
 * @param {string} text - source text, such as a Session title.
 * @param {number} maxBytes - byte budget for the result.
 * @returns {string} a segment usable as a Windows directory name.
 */
function toSegment(text, maxBytes = 80) {
  const flattened = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
  let out = ''
  let bytes = 0
  for (const char of flattened) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) break
    out += char
    bytes += size
  }
  out = out.trim()
  if (out === '') return ''
  if (RESERVED.has(out.toLowerCase())) out = `${out}_`
  return out
}

/**
 * Compact stand-in for a Session id before a title exists.
 * @param {string} sessionId - the Session id.
 * @returns {string} a short stable token.
 */
function shortId(sessionId) {
  const bare = String(sessionId).replace(/^session-/, '').replace(/[^0-9a-zA-Z]/g, '')
  return (bare.slice(-8) || 'unknown').toLowerCase()
}

/**
 * Whether a value is a usable plain id (no path syntax).
 * @param {unknown} value - candidate.
 * @returns {boolean} true when safe to compare and use in a marker file.
 */
function isSafeId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
    && !value.includes('/') && !value.includes('\\') && !value.includes('..')
    && !value.includes('\u0000')
}

/**
 * Read a folder's marker file.
 * @param {string} folder - absolute folder path.
 * @returns {Promise<{sessionId: string} | null>} the marker, or null when absent/foreign.
 */
async function readMarker(folder) {
  try {
    const parsed = JSON.parse(await readFile(join(folder, MARKER), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    if (parsed.plugin !== 'dsh-session-folders' || !isSafeId(parsed.sessionId)) return null
    return { sessionId: parsed.sessionId }
  } catch {
    return null
  }
}

/**
 * Whether a path exists at all.
 * @param {string} path - absolute path.
 * @returns {Promise<boolean>} existence.
 */
async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Whether `child` equals `parent` or lies beneath it (case-insensitive).
 * @param {string} parent - absolute directory.
 * @param {string} child - absolute candidate.
 * @returns {boolean} containment result.
 */
function isInside(parent, child) {
  const left = resolve(parent).toLowerCase().replace(/[\\/]+$/, '')
  const right = resolve(child).toLowerCase().replace(/[\\/]+$/, '')
  return right === left || right.startsWith(`${left}\\`) || right.startsWith(`${left}/`)
}

/**
 * Whether `child` sits directly inside `parent` (case-insensitive).
 * @param {string} parent - absolute directory.
 * @param {string} child - absolute candidate.
 * @returns {boolean} direct-child result.
 */
function isDirectChild(parent, child) {
  return resolve(dirname(child)).toLowerCase() === resolve(parent).toLowerCase()
}

/**
 * Whether a Session belongs to a subagent, which must not get its own folder:
 * it shares its parent's directory, and a separate folder would cut its output
 * off from the parent that commissioned it.
 * @param {object} session - the Session.
 * @returns {boolean} true for subagent Sessions.
 */
function isSubagentSession(session) {
  const header = session?.header
  if (header === undefined || header === null) return false
  return header.origin === 'subagent' || (Number(header.delegationDepth) || 0) > 0
}

/**
 * Install the folder lifecycle for this profile.
 * @param {object} ctx - the plugin context.
 * @param {unknown} rawConfig - the row's `config`.
 * @returns {() => void} the disposer.
 */
/** The trust fence that must guard the mutation routes. */
export const inject = ['connection']

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return () => {}

  /** @type {Map<string, {folder: string, root: string, renames: number}>} */
  const folders = new Map()
  /** @type {Map<string, Array<{blocks: unknown[]}>>} user messages awaiting a folder. */
  const pendingUploads = new Map()
  /** @type {Set<string>} sessions whose folder removal is already running. */
  const removing = new Set()
  /** @type {Set<string>} tracked timers. */
  const timers = new Set()
  /** @type {Array<{time: string, sessionId: string, message: string}>} recent problems, newest last. */
  const problems = []

  const warn = (message, sessionId = '') => {
    ctx.logger?.warn?.(`[dsh-session-folders] ${message}`)
    problems.push({ time: new Date().toISOString(), sessionId: String(sessionId), message })
    if (problems.length > 50) problems.shift()
  }

  /**
   * Run work after a delay, tracking the timer so unload clears it.
   * @param {number} delay - milliseconds.
   * @param {() => unknown} run - the work.
   * @returns {void}
   */
  function later(delay, run) {
    const cancel = () => {
      clearTimeout(timer)
      timers.delete(cancel)
    }
    const timer = setTimeout(() => {
      timers.delete(cancel)
      void Promise.resolve().then(run).catch((error) => warn(String(error?.message ?? error)))
    }, delay)
    timers.add(cancel)
  }

  /**
   * Registered Workspace roots.
   * @returns {Array<{id: string, path: string, sessionIds: string[]}>} workspaces.
   */
  function workspaces() {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return []
    try {
      return registry.list()
        .filter((item) => typeof item?.path === 'string' && isAbsolute(item.path))
        .map((item) => ({
          id: String(item.id ?? item.workspaceId ?? ''),
          path: resolve(item.path),
          sessionIds: Array.isArray(item.sessionIds) ? item.sessionIds.map(String) : [],
        }))
    } catch {
      return []
    }
  }

  /**
   * Pick the Workspace a Session belongs to.
   * @param {object} session - the Session.
   * @returns {{root: string, workspaceId: string} | undefined} its anchor.
   */
  function workspaceOf(session) {
    const sessionId = String(session?.id ?? '')
    const cwd = typeof session?.header?.cwd === 'string' && isAbsolute(session.header.cwd)
      ? resolve(session.header.cwd)
      : undefined
    const all = workspaces()
    const accounted = sessionId === '' ? undefined : all.find((item) => item.sessionIds.includes(sessionId))

    if (cwd !== undefined) {
      const byPath = all.find((item) => item.path.toLowerCase() === cwd.toLowerCase())
      if (byPath !== undefined) return { root: byPath.path, workspaceId: byPath.id }
      if (accounted !== undefined && isInside(accounted.path, cwd)) {
        return { root: accounted.path, workspaceId: accounted.id }
      }
      if (accounted === undefined) return { root: cwd, workspaceId: '' }
    }
    if (accounted !== undefined) return { root: accounted.path, workspaceId: accounted.id }
    if (cwd !== undefined) return { root: cwd, workspaceId: '' }
    const fallback = ctx.get('workingDirectory')?.defaultDirectory
    return typeof fallback === 'string' && isAbsolute(fallback)
      ? { root: resolve(fallback), workspaceId: '' }
      : undefined
  }

  /**
   * Create or re-adopt the folder that belongs to one Session.
   * @param {object} session - the Session.
   * @returns {Promise<{folder: string, root: string, renames: number} | undefined>} the entry.
   */
  async function ensureFolder(session) {
    const sessionId = String(session?.id ?? '')
    if (sessionId === '') return undefined
    const known = folders.get(sessionId)
    if (known !== undefined) return known

    // A resumed Session may already sit inside the folder it owns; adopt that
    // folder instead of creating a second one beside it.
    const current = currentDirectory(session)
    if (current !== undefined) {
      const marker = await readMarker(current)
      if (marker !== null && marker.sessionId === sessionId) {
        const entry = { folder: current, root: dirname(current), renames: 0 }
        folders.set(sessionId, entry)
        return entry
      }
    }

    // A Session whose directory is already a folder under its Workspace owns
    // that folder even without a marker — for example one created before this
    // plugin existed. Claim it rather than making a `-2` sibling, which would
    // split one Session's work across two folders.
    const anchorForClaim = workspaceOf(session)
    if (current !== undefined && anchorForClaim !== undefined) {
      const parent = dirname(current)
      const parentRegistered = parent.toLowerCase() === anchorForClaim.root.toLowerCase()
      const looksLikeOwnFolder = parentRegistered
        && current.toLowerCase() !== anchorForClaim.root.toLowerCase()
        && basename(current).startsWith(config.folderPrefix)
      if (looksLikeOwnFolder) {
        try {
          await writeFile(join(current, MARKER), `${JSON.stringify({
            plugin: 'dsh-session-folders',
            sessionId,
            createdAt: new Date().toISOString(),
          }, null, 2)}\n`, 'utf8')
        } catch (error) {
          warn(`无法认领已有文件夹 ${current}: ${String(error?.message ?? error)}`, sessionId)
          return undefined
        }
        const entry = { folder: current, root: anchorForClaim.root, renames: 0 }
        folders.set(sessionId, entry)
        return entry
      }
    }

    const anchor = workspaceOf(session)
    if (anchor === undefined) {
      warn(`会话 ${sessionId} 没有可用的工作区，跳过文件夹创建。`)
      return undefined
    }

    let title
    try {
      title = ctx.get('sessionTitle')?.get?.(session)?.title
    } catch {
      title = undefined
    }
    const slug = toSegment(typeof title === 'string' ? title : '', 80)
    const base = `${config.folderPrefix}${slug === '' ? shortId(sessionId) : slug}`

    for (let attempt = 0; attempt < 60; attempt += 1) {
      const candidate = join(anchor.root, attempt === 0 ? base : `${base}-${attempt + 1}`)
      const marker = await readMarker(candidate)
      if (marker !== null) {
        if (marker.sessionId !== sessionId) continue
        const entry = { folder: candidate, root: anchor.root, renames: 0 }
        folders.set(sessionId, entry)
        return entry
      }
      if (await pathExists(candidate)) continue
      try {
        await mkdir(candidate, { recursive: true })
        await writeFile(join(candidate, MARKER), `${JSON.stringify({
          plugin: 'dsh-session-folders',
          sessionId,
          createdAt: new Date().toISOString(),
        }, null, 2)}\n`, 'utf8')
      } catch (error) {
        warn(`无法创建会话文件夹 ${candidate}: ${String(error?.message ?? error)}`)
        return undefined
      }
      const entry = { folder: candidate, root: anchor.root, renames: 0 }
      folders.set(sessionId, entry)
      return entry
    }
    warn(`会话 ${sessionId} 的文件夹名冲突过多，已跳过创建。`)
    return undefined
  }

  /**
   * The Session's current working directory, when the service can report it.
   * @param {object} session - the Session.
   * @returns {string | undefined} an absolute directory.
   */
  function currentDirectory(session) {
    try {
      const cwd = ctx.get('workingDirectory')?.get?.(session)
      return typeof cwd === 'string' && isAbsolute(cwd) ? resolve(cwd) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Put the Session's working directory in its own folder. This also moves a
   * Session that started elsewhere in the Workspace (or outside it): the folder
   * is the Session's home, not merely an extra directory beside its work.
   * @param {object} session - the Session.
   * @param {object} agent - the live Agent performing the step.
   * @param {{folder: string, root: string}} entry - the Session's folder.
   * @returns {Promise<void>} resolves after the attempt.
   */
  async function adoptWorkingDirectory(session, agent, entry) {
    if (!config.moveWorkingDirectory) return
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory === undefined || typeof workingDirectory.set !== 'function') return

    const current = currentDirectory(session)
    if (current !== undefined && isInside(entry.folder, current)) return

    try {
      await workingDirectory.set(agent, entry.folder)
      if (current !== undefined) {
        ctx.logger?.info?.(
          `[dsh-session-folders] 已将会话 ${String(session.id)} 的目录从 ${current} 切换到 ${entry.folder}`,
        )
      }
    } catch (error) {
      warn(`会话 ${String(session.id)} 的工作目录切换失败: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Keep the Session's DSH file policy at workspace-write or stricter. Moving
   * the working directory alone is advisory: a Session left at
   * danger-full-access can still write to the desktop, Downloads, or another
   * Session's folder. workspace-write uses the Session's working directory as
   * its root, so the policy is only changed once that directory is confirmed
   * to be inside the Session's own folder.
   * @param {object} session - the Session.
   * @param {{folder: string}} entry - the Session's folder.
   * @returns {void}
   */
  function enforceFolderSandbox(session, entry) {
    if (!config.moveWorkingDirectory) return
    if (!config.enforceWorkspaceWrite) return
    const policy = ctx.get('sandboxPolicy')
    if (policy === undefined || policy === null) return

    let effective
    try {
      effective = policy.resolve?.({ session })?.mode
    } catch (error) {
      warn(`会话 ${String(session.id)} 的文件策略读取失败: ${String(error?.message ?? error)}`)
      return
    }
    // read-only and workspace-write are already at least as strict as the
    // setting this plugin asks for; never loosen an explicit read-only Session.
    if (effective !== 'danger-full-access') return

    const current = currentDirectory(session)
    if (current === undefined || !isInside(entry.folder, current)) {
      warn(
        `会话 ${String(session.id)} 的目录 ${current ?? '(未知)'} 不在其文件夹 ${entry.folder} 内，`
        + '未收紧文件策略；请检查工作目录切换是否失败。',
        String(session.id),
      )
      return
    }
    try {
      session.append('sandbox/mode', { mode: 'workspace-write' })
    } catch (error) {
      warn(`会话 ${String(session.id)} 的文件策略收紧失败: ${String(error?.message ?? error)}`)
    }
  }

  /**
   * Find the folder a Session's prompt context should name. A subagent has no
   * folder of its own; it uses the folder of its parent, or the known folder
   * that currently contains its working directory.
   * @param {object} session - the Session.
   * @returns {string | undefined} an absolute folder path.
   */
  function folderForPrompt(session) {
    if (!config.moveWorkingDirectory) return undefined
    const known = folders.get(String(session?.id ?? ''))
    if (known !== undefined) return known.folder
    const parent = folders.get(String(session?.header?.parentSession ?? ''))
    if (parent !== undefined) return parent.folder
    const current = currentDirectory(session)
    if (current === undefined) return undefined
    for (const entry of folders.values()) {
      if (isInside(entry.folder, current)) return entry.folder
    }
    return undefined
  }

  /**
   * Tell the model, in the same prompt as the working-directory and sandbox
   * facts, where every file it creates or downloads must go. The DSH sandbox
   * enforces writes it controls; this context also covers temporary files and
   * external programs whose own default directories are outside the sandbox.
   * @param {object} systemPrompt - the systemPrompt service.
   * @returns {() => void} the context disposer.
   */
  function registerPrompt(systemPrompt) {
    if (systemPrompt === undefined || typeof systemPrompt.context !== 'function') {
      return () => {}
    }
    const dispose = systemPrompt.context({
      name: 'session-folders:containment',
      order: 111,
      interpolate: false,
      text: (context) => {
        const session = context?.agent?.session ?? context?.session
        if (session === undefined || session === null) return ''
        const folder = folderForPrompt(session)
        if (folder === undefined) return ''
        return [
          '## 会话文件夹规则',
          `本会话的专属文件夹是：${folder}`,
          '- 本会话生成、下载、复制、导出、解压、转换以及处理过程中产生的所有文件，都必须保存在这个文件夹内（可在其中建立子目录）。',
          '- 需要临时文件或临时目录时，在本会话文件夹内创建并使用，例如在 PowerShell 中把 TEMP、TMP、TMPDIR 指向该文件夹下的临时子目录；不要使用系统临时目录、下载目录、桌面或其它会话的文件夹。',
          '- 保存 PPT、Word、Excel、图片、脚本、日志等产物时，路径必须位于上述文件夹内；不要把文件只写到工作区根目录。',
          '- 如果任务需要修改该文件夹之外的现有文件，先说明当前会话只能在该文件夹内写入，请用户把文件复制进来或调整插件的目录限制设置；不要尝试绕过限制。',
          '- 如果用户要求把新文件保存到该文件夹之外，先说明当前会话的文件规则，将文件保存到本会话文件夹内，并告知用户实际路径。',
        ].join('\n')
      },
    })
    return typeof dispose === 'function' ? dispose : () => {}
  }

  /**
   * Copy one stored attachment into the Session folder.
   * @param {string} folder - the Session folder.
   * @param {string} source - host path of the stored attachment.
   * @param {string} name - preferred file name.
   * @returns {Promise<void>} resolves after the attempt.
   */
  async function copyAttachment(folder, source, name) {
    const targetDir = join(folder, UPLOAD_DIR)
    const rawName = toSegment(name, 120) || toSegment(basename(source), 120) || 'attachment'
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const target = join(targetDir, attempt === 0 ? rawName : `${attempt + 1}-${rawName}`)
      if (await pathExists(target)) continue
      await mkdir(targetDir, { recursive: true })
      await copyFile(source, target)
      return
    }
    throw new Error(`上传文件收纳失败：${targetDir} 下同名文件过多（${rawName}）`)
  }

  /**
   * Copy every attachment carried by buffered user messages into the folder.
   * @param {string} folder - the Session folder.
   * @param {Array<{blocks: unknown[]}>} messages - buffered user messages.
   * @returns {Promise<void>} resolves after the attempt.
   */
  async function collectUploads(folder, messages) {
    if (!config.collectUploads || messages.length === 0) return
    const attachments = ctx.get('attachments')
    if (attachments === undefined) return

    for (const message of messages) {
      for (const block of message.blocks) {
        if (block === null || typeof block !== 'object') continue
        if (block.type !== 'image' && block.type !== 'file') continue
        const ref = block.attachment
        if (ref === null || typeof ref !== 'object') continue
        let source
        try {
          source = block.type === 'image'
            ? attachments.imageHostPath?.(ref)
            : attachments.fileHostPath?.(ref)
        } catch {
          source = undefined
        }
        if (typeof source !== 'string' || source === '') continue
        const name = typeof ref.name === 'string' && ref.name !== ''
          ? ref.name
          : `${block.type}-${String(ref.attachmentId ?? 'file')}`
        try {
          await copyAttachment(folder, source, name)
        } catch (error) {
          warn(`上传文件收纳失败 ${source}: ${String(error?.message ?? error)}`)
        }
      }
    }
  }

  /**
   * Rename a Session's folder to follow its title.
   * @param {object} session - the Session.
   * @param {string} title - the new title.
   * @returns {Promise<void>} resolves after the attempt.
   */
  async function followTitle(session, title) {
    const sessionId = String(session?.id ?? '')
    const entry = folders.get(sessionId)
    if (entry === undefined || entry.renames >= config.maxRenames) return
    const slug = toSegment(title, 80)
    if (slug === '') return
    const desiredBase = `${config.folderPrefix}${slug}`
    if (basename(entry.folder) === desiredBase) return

    const parent = dirname(entry.folder)
    let target
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const candidate = join(parent, attempt === 0 ? desiredBase : `${desiredBase}-${attempt + 1}`)
      if (candidate.toLowerCase() === entry.folder.toLowerCase()) break
      const marker = await readMarker(candidate)
      if (marker !== null) {
        if (marker.sessionId === sessionId) {
          target = candidate
          break
        }
        continue
      }
      if (await pathExists(candidate)) continue
      target = candidate
      break
    }
    if (target === undefined) return

    const workingDirectory = ctx.get('workingDirectory')
    const agent = ctx.get('agents')?.get?.(sessionId)
    const cwd = currentDirectory(session)
    const movedWithFolder = cwd !== undefined && isInside(entry.folder, cwd)

    try {
      await rename(entry.folder, target)
    } catch (error) {
      warn(`会话文件夹重命名失败 ${entry.folder} → ${target}: ${String(error?.message ?? error)}`)
      return
    }
    entry.folder = target
    entry.renames += 1

    if (movedWithFolder && typeof workingDirectory?.set === 'function' && agent !== undefined && agent !== null) {
      try {
        await workingDirectory.set(agent, target)
      } catch (error) {
        warn(`会话 ${sessionId} 跟随重命名切换目录失败: ${String(error?.message ?? error)}`)
      }
    }
  }

  /**
   * Locate every folder in the Workspaces that carries this Session's marker.
   * @param {string} sessionId - the Session.
   * @returns {Promise<string[]>} absolute folder paths.
   */
  async function findFoldersOf(sessionId) {
    const roots = new Set(workspaces().map((item) => item.path))
    const entry = folders.get(sessionId)
    if (entry !== undefined) roots.add(entry.root)
    const found = []
    for (const root of roots) {
      let dirents
      try {
        dirents = await readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const dirent of dirents) {
        if (!dirent.isDirectory()) continue
        const candidate = join(root, dirent.name)
        const marker = await readMarker(candidate)
        if (marker !== null && marker.sessionId === sessionId) found.push(candidate)
      }
    }
    return found
  }

  /**
   * Remove the folder(s) owned by one permanently deleted Session.
   * @param {string} sessionId - the deleted Session.
   * @returns {Promise<void>} resolves after the attempt.
   */
  async function removeFoldersOf(sessionId) {
    if (!config.deleteFolderWithSession) return
    if (!isSafeId(sessionId) || removing.has(sessionId)) return
    removing.add(sessionId)
    try {
      const roots = new Set(workspaces().map((item) => item.path))
      const entry = folders.get(sessionId)
      if (entry !== undefined) roots.add(entry.root)

      for (const folder of await findFoldersOf(sessionId)) {
        const root = dirname(folder)
        const registered = [...roots].some((item) => item.toLowerCase() === root.toLowerCase())
        if (!registered || !isDirectChild(root, folder)) {
          warn(`拒绝删除不在已登记工作区根目录下的文件夹 ${folder}`)
          continue
        }
        const marker = await readMarker(folder)
        if (marker === null || marker.sessionId !== sessionId) {
          warn(`文件夹归属标记不匹配，已跳过 ${folder}`)
          continue
        }
        try {
          await rm(folder, { recursive: true, force: true, maxRetries: 2 })
        } catch (error) {
          warn(`删除文件夹失败 ${folder}: ${String(error?.message ?? error)}`)
        }
      }
      folders.delete(sessionId)
      pendingUploads.delete(sessionId)
    } finally {
      removing.delete(sessionId)
    }
  }

  /**
   * Remove one Session from every Workspace's durable membership list.
   *
   * `api-session/removed` only updates connected clients. The Workspace
   * registry keeps its own `sessionIds`, and DSH 0.3 can keep a just-deleted
   * live Session alive in memory, so a successful deletion otherwise leaves a
   * ghost row that reappears and cannot be deleted a second time (its log is
   * already gone). DSH's Workspace entities expose `detachSession`; call it on
   * each one, where present, and ignore registries that do not offer it.
   * @param {string} sessionId - the Session id to detach.
   * @returns {Promise<void>} resolves after every attempt.
   */
  async function detachFromWorkspaces(sessionId) {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return
    let items
    try {
      items = registry.list()
    } catch {
      return
    }
    for (const workspace of items) {
      if (workspace === null || typeof workspace !== 'object') continue
      if (typeof workspace.detachSession !== 'function') continue
      try {
        await workspace.detachSession(sessionId)
      } catch (error) {
        warn(`无法从工作区记录中移除会话 ${sessionId}: ${String(error?.message ?? error)}`, sessionId)
      }
    }
  }

  /**
   * Whether a Session is still referenced by a live Agent, the Session store,
   * or a Workspace membership list.
   * @param {string} sessionId - the Session id to check.
   * @param {object | undefined} agent - the live Agent already looked up.
   * @returns {boolean} true when some in-memory reference still exists.
   */
  function sessionIsReferenced(sessionId, agent) {
    if (agent !== undefined && agent !== null) return true
    try {
      if (ctx.get('sessions')?.get?.(sessionId) !== undefined) return true
    } catch {
      // Fall through to the other references.
    }
    try {
      const registry = ctx.get('workspaceRegistry')
      if (registry !== undefined && typeof registry.list === 'function') {
        for (const workspace of registry.list()) {
          if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) return true
          if (Array.isArray(workspace?.record?.sessionIds) && workspace.record.sessionIds.includes(sessionId)) return true
        }
      }
    } catch {
      // Fall through.
    }
    return false
  }

  /**
   * Drop a Session's cached projection row and tell clients it is gone.
   * @param {string} sessionId - the Session id to forget.
   * @returns {Promise<void>} resolves after the best-effort cleanup.
   */
  async function forgetSession(sessionId) {
    const projCache = ctx.get('sessionProjectionCache')
    if (projCache !== undefined && typeof projCache.requireTable === 'function') {
      try {
        await projCache.requireTable().delete(sessionId)
      } catch {
        // A cache miss must not turn a completed deletion into a failure.
      }
    }
    try {
      ctx.emit('api-session/removed', sessionId)
    } catch {
      // A notification failure is logged, not fatal.
    }
  }

  /**
   * Decide whether a removed Session was deleted rather than merely detached.
   * @param {string} sessionId - the Session that left the live registry.
   * @returns {Promise<boolean>} true when its log is gone from storage.
   */
  async function isSessionGone(sessionId) {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined || typeof persistence.stat !== 'function') return false
    for (const delay of [0, 250, 750, 2000]) {
      if (delay > 0) await new Promise((done) => setTimeout(done, delay))
      try {
        const snapshot = await persistence.stat(sessionId)
        if (snapshot === undefined || snapshot === null) return true
      } catch {
        return false
      }
    }
    return false
  }

  const disposers = []

  disposers.push(ctx.on('session/event', (session, event) => {
    const sessionId = String(session?.id ?? '')
    if (sessionId === '') return
    if (isSubagentSession(session)) return
    if (event?.type === 'session/title') {
      const title = event.data?.title
      if (typeof title === 'string' && title !== '') {
        later(0, () => followTitle(session, title))
      }
      return
    }
    if (event?.type !== 'user/message') return
    if (!config.collectUploads) return
    // `SessionEventMap['user/message']` is a `UserMessage` itself, so the blocks
    // sit on `event.data.content` — there is no `{ message }` wrapper.
    const blocks = event.data?.content
    if (!Array.isArray(blocks)) return
    if (!blocks.some((block) => block?.type === 'image' || block?.type === 'file')) return
    const queue = pendingUploads.get(sessionId) ?? []
    queue.push({ blocks })
    pendingUploads.set(sessionId, queue)
  }))

  // The folder appears as soon as a Session is created, which is what the user
  // asked for and what makes it visible beside the new row.
  //
  // The working directory is NOT switched here: the sidebar reuses one blank
  // placeholder Session per Workspace, and `createInWorkspace` only reuses it
  // while `summary.cwd === workspace.path`. Moving the directory at creation
  // would retire that placeholder and leave one empty Session behind for every
  // click on "new session". So folder creation is eager and the directory move
  // is deferred to the first real step, below.
  disposers.push(ctx.on('session/created', (session) => {
    if (session === undefined || session === null) return
    if (isSubagentSession(session)) return
    const sessionId = String(session.id ?? '')
    if (sessionId === '' || folders.has(sessionId)) return
    // A seeded or restored Session already carries its own history; its folder
    // is adopted at its first step instead, so a resumed Session is not handed
    // a second folder beside the one it already has.
    const header = session.header
    if (header?.isSeeded === true || header?.parentSession !== undefined) return
    const work = ensureFolder(session)
    void work.catch((error) => {
      warn(`会话文件夹创建失败: ${String(error?.message ?? error)}`, sessionId)
    })
  }))

  disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const session = payload?.agent?.session
      const agent = payload?.agent
      if (session !== undefined && agent !== undefined && session !== null) {
        const sessionId = String(session.id ?? '')
        if (sessionId !== '') {
          if (!isSubagentSession(session)) {
            let entry = folders.get(sessionId)
            if (entry === undefined) entry = await ensureFolder(session)
            if (entry !== undefined) {
              await adoptWorkingDirectory(session, agent, entry)
              // Moving the directory is only half the rule; a Session still at
              // danger-full-access could write anywhere. Tighten it after the
              // move so workspace-write is rooted at the Session's own folder.
              enforceFolderSandbox(session, entry)
              // Uploads are copied before the step that carries them runs, so the
              // files are on disk by the time the model can refer to them.
              const queue = pendingUploads.get(sessionId) ?? []
              pendingUploads.delete(sessionId)
              await collectUploads(entry.folder, queue)
            }
          } else {
            // Subagents normally inherit their parent's working directory and
            // sandbox override. Re-check anyway so a child cannot keep
            // danger-full-access because of a composition that missed the
            // delegation override.
            const current = currentDirectory(session)
            if (current !== undefined) {
              for (const entry of folders.values()) {
                if (!isInside(entry.folder, current)) continue
                enforceFolderSandbox(session, entry)
                break
              }
            }
          }
        }
      }
    } catch (error) {
      warn(`会话文件夹准备失败: ${String(error?.message ?? error)}`)
    }
    return next()
  }))

  /**
   * Report what a confirmed deletion of one Session would remove, and which
   * folder belongs to it. Read-only: the confirmation dialog uses this so the
   * user sees the exact path before anything is deleted.
   * @param {string} sessionId - the Session to describe.
   * @returns {Promise<{sessionId: string, folder: string | null, folderExists: boolean, files: number, archived: boolean, logExists: boolean}>} the preview.
   */
  async function describeDeletion(sessionId) {
    const id = String(sessionId)
    if (!isSafeId(id)) throw new Error('会话 ID 不合法。')
    const entry = folders.get(id)
    let folder = entry?.folder ?? null
    if (folder === null) {
      const found = await findFoldersOf(id)
      if (found.length > 0) folder = found[0]
    }
    let files = 0
    if (folder !== null) {
      try {
        files = await countFiles(folder)
      } catch {
        files = 0
      }
    }
    let archived = false
    try {
      const state = ctx.get('workspaceRegistry')?.list?.() ?? []
      archived = state.some((item) => Array.isArray(item.archivedSessionIds)
        && item.archivedSessionIds.includes(id))
    } catch {
      archived = false
    }
    let logExists = false
    try {
      const persistence = ctx.get('sessionPersistence')
      if (persistence !== undefined && typeof persistence.stat === 'function') {
        const snapshot = await persistence.stat(id)
        logExists = snapshot !== undefined && snapshot !== null
      }
    } catch {
      logExists = false
    }
    if (!logExists) logExists = await locateSessionArtifact(id) !== null
    return {
      sessionId: id,
      folder,
      folderExists: folder !== null,
      files,
      archived,
      logExists,
    }
  }

  /**
   * Count the files inside a folder, bounded so a huge tree cannot stall the
   * dialog.
   * @param {string} folder - absolute folder path.
   * @returns {Promise<number>} the file count, at most 10000.
   */
  async function countFiles(folder) {
    let total = 0
    const pending = [folder]
    while (pending.length > 0 && total < 10000) {
      const current = pending.pop()
      let dirents
      try {
        dirents = await readdir(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const dirent of dirents) {
        if (dirent.isDirectory()) pending.push(join(current, dirent.name))
        else total += 1
      }
    }
    return total
  }

  /**
   * Locate the on-disk artifact of one stored Session.
   *
   * The framework has no public "delete a Session" API: `sessionPersistence`
   * exposes `create`/`open`/`stat`/`list` and a private `locate`, and the
   * Workspace registry only deletes Workspace registrations. Session deletion
   * has always belonged to a separate community plugin, so this one must find
   * the artifact itself rather than call a method that may not exist.
   *
   * Two strategies, most authoritative first:
   *
   * 1. `stat()` returns a snapshot whose `location` is the backend's own answer
   *    (`{kind, path}`). That is the contract, and it works for any backend that
   *    reports one — no guessing about directory layout.
   * 2. Only when a backend reports no location does this fall back to the JSONL
   *    layout: `<root>/<project>/<sessionId>/session*.jsonl[.zstd]`, looking
   *    exclusively for a directory named after the Session id that holds a
   *    session log. Anything else is left alone.
   * @param {string} sessionId - the Session to locate.
   * @returns {Promise<string | null>} the artifact directory, or null.
   */
  async function locateSessionArtifact(sessionId) {
    if (!isSafeId(sessionId)) return null
    const persistence = ctx.get('sessionPersistence')

    // 1. Ask the backend. `location.path` is the file; its directory is the
    //    artifact this plugin removes.
    if (persistence !== undefined && typeof persistence.stat === 'function') {
      try {
        const snapshot = await persistence.stat(sessionId)
        const reported = snapshot?.location?.path
        if (typeof reported === 'string' && isAbsolute(reported)) {
          const directory = dirname(reported)
          const inside = await readdir(directory).catch(() => null)
          if (inside !== null) return directory
        }
      } catch {
        // Fall through to layout discovery.
      }
    }

    // 2. Fall back to the documented JSONL layout.
    let roots = []
    const hinted = persistence?.root ?? persistence?.config?.root
    if (typeof hinted === 'string' && isAbsolute(hinted)) roots.push(hinted)
    if (roots.length === 0) {
      const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME !== ''
        ? process.env.DSH_HOME
        : join(homedir(), '.dsh')
      roots.push(join(home, 'sessions'))
    }

    for (const root of roots) {
      let projects
      try {
        projects = await readdir(root, { withFileTypes: true })
      } catch {
        continue
      }
      for (const project of projects) {
        if (!project.isDirectory()) continue
        const candidate = join(root, project.name, sessionId)
        try {
          const inside = await readdir(candidate)
          if (inside.some((name) => /^session(\.v\d+)?\.jsonl(\.zstd)?$/.test(name))) return candidate
        } catch {
          continue
        }
      }
    }
    return null
  }

  /**
   * Permanently delete one Session and the folder it owns, after the user
   * confirmed in the sidebar dialog.
   *
   * Order matters: the Session artifact goes first, because removing the folder
   * of a Session that still exists would leave a live Session pointing at a
   * directory that is gone. If the artifact cannot be removed the whole call
   * fails and the folder stays, so nothing is left half-deleted.
   * @param {string} sessionId - the Session to delete.
   * @returns {Promise<{deleted: boolean, alreadyGone: boolean, folderRemoved: boolean, folder: string | null, message: string}>} the outcome.
   */
  async function deleteSessionAndFolder(sessionId) {
    const id = String(sessionId)
    if (!isSafeId(id)) throw new Error('会话 ID 不合法。')

    const entry = folders.get(id)
    let folder = entry?.folder ?? null
    if (folder === null) {
      const found = await findFoldersOf(id)
      if (found.length > 0) folder = found[0]
    }

    // Refuse only while the Session is actually running a turn. Merely having a
    // live Agent object is not running: DSH keeps an Agent around for every
    // Session that has been opened, so checking existence would block almost
    // every deletion. `agent/status` defines the real state as
    // `'idle' | 'running'`.
    const agent = ctx.get('agents')?.get?.(id)
    const running = agent !== undefined && agent !== null && agent.status === 'running'
    if (running) {
      throw new Error('该会话正在执行中，请等它完成（或点停止）后再删除。')
    }

    const persistence = ctx.get('sessionPersistence')
    let statFailed = false
    let snapshot
    if (persistence !== undefined && typeof persistence.stat === 'function') {
      try {
        snapshot = await persistence.stat(id)
      } catch {
        statFailed = true
      }
    } else {
      statFailed = true
    }

    let artifact = await locateSessionArtifact(id)
    if (artifact === null && snapshot !== undefined && snapshot !== null
      && typeof persistence?.flush === 'function') {
      // DSH 0.3's JSONL backend can defer materialization: a live session
      // exists in persistence but has no on-disk location yet. Flush once so
      // its artifact appears, then locate it the normal way.
      try {
        await persistence.flush()
        artifact = await locateSessionArtifact(id)
      } catch (error) {
        warn(`会话 ${id} 写入后未能定位日志: ${String(error?.message ?? error)}`, id)
      }
    }

    // A missing artifact is only a stale row when the persistence backend
    // confirms it knows nothing about the Session. If stat failed, or still
    // reports the Session, its log exists somewhere this plugin cannot reach:
    // refuse rather than silently detaching a live row.
    const alreadyGone = artifact === null && !statFailed
      && (snapshot === undefined || snapshot === null)
    if (artifact === null && !alreadyGone) {
      throw new Error(
        '找不到该会话的日志文件，未做任何删除。'
        + '会话日志可能位于其它位置，或该会话已不存在。',
      )
    }
    // An id that no live Session/Agent, Workspace membership, or owned folder
    // refers to is a typo/unknown id — keep refusing it instead of turning
    // every arbitrary id into an idempotent removal.
    if (alreadyGone && folder === null && !sessionIsReferenced(id, agent)) {
      throw new Error(
        '找不到该会话的日志文件，未做任何删除。'
        + '会话日志可能位于其它位置，或该会话已不存在。',
      )
    }

    // The registry's own delete path is used when a plugin provides it (the
    // archive manager does), because it also clears projection caches and
    // publishes the removal notice. Otherwise the artifact is removed here and
    // the removal is announced through the same Host event.
    const registry = ctx.get('workspaceRegistry')
    let deletedByRegistry = false
    if (!alreadyGone && typeof registry?.deleteSession === 'function') {
      try {
        await registry.deleteSession(id)
        deletedByRegistry = true
      } catch (error) {
        throw new Error(`会话删除失败：${String(error?.message ?? error)}`)
      }
    }

    if (alreadyGone) {
      // The log is already gone; only the client list/Workspace membership
      // and the plugin-owned folder can remain. Clear those below.
    } else if (!deletedByRegistry) {
      try {
        await rm(artifact, { recursive: true, force: true, maxRetries: 2 })
      } catch (error) {
        throw new Error(`会话日志删除失败：${String(error?.message ?? error)}`)
      }
    }
    if (alreadyGone || !deletedByRegistry) await forgetSession(id)
    // A live Session can outlive its log and keep its Workspace membership, so
    // detach on every successful path to stop the row from reappearing.
    await detachFromWorkspaces(id)

    let folderRemoved = false
    if (folder !== null && config.deleteFolderWithSession) {
      folders.set(id, { folder, root: dirname(folder), renames: entry?.renames ?? 0 })
      await removeFoldersOf(id)
      folderRemoved = !await pathExists(folder)
    } else {
      folders.delete(id)
    }

    if (folderRemoved) {
      return {
        deleted: !alreadyGone,
        alreadyGone,
        folderRemoved: true,
        folder,
        message: alreadyGone
          ? '该会话的日志已不存在；已清理工作区中的残留记录，并删除其文件夹。'
          : '会话与文件夹均已删除。',
      }
    }
    if (folder === null) {
      return {
        deleted: !alreadyGone,
        alreadyGone,
        folderRemoved: false,
        folder: null,
        message: alreadyGone
          ? '该会话的日志已不存在；已清理工作区中的残留记录。'
          : '会话已删除；该会话没有由本插件管理的文件夹。',
      }
    }
    return {
      deleted: !alreadyGone,
      alreadyGone,
      folderRemoved: false,
      folder,
      message: alreadyGone
        ? '该会话的日志已不存在；已清理工作区中的残留记录，但文件夹未删除（已关闭该选项或校验未通过）。'
        : '会话已删除；文件夹未删除（已关闭该选项或校验未通过）。',
    }
  }

  disposers.push(ctx.on('api-session/removed', (sessionId) => {
    const id = String(sessionId ?? '')
    if (!isSafeId(id)) return
    // `api-session/removed` follows `session/disposed`, which also fires for
    // every Session at Host shutdown and when a Session moves between
    // Workspaces. `session/disposed` carries no reason, so it cannot tell a
    // deletion from either of those. The plugin therefore only removes a folder
    // for a Session it gave a folder in THIS process: then the Session is gone
    // from persistence, and the marker file still authorizes the removal.
    //
    // A folder left over from an earlier process is deliberately kept — the
    // plugin cannot prove that Session was deleted rather than moved, and
    // keeping a folder costs disk space, while deleting a live project's data
    // does not. Remove such a folder yourself, or let the Session run once so
    // this process adopts it (the marker is re-read at its first step).
    if (!folders.has(id)) return
    later(400, async () => {
      if (!await isSessionGone(id)) return
      await removeFoldersOf(id)
    })
  }))

  // Read-only status route, so "is it working?" has an answer without reading
  // the Host log. It accepts GET only and never mutates anything.
  //
  // Registration is guarded because the Web server rejects a second exact route
  // on the same path with a hard error. A reload can leave the previous Web
  // registration alive for a moment longer than this module instance, so a
  // failed registration must never prevent the plugin itself from activating:
  // the route is a diagnostic aid, not the feature.
  const ROOT_STATUS_PATH = '/api/dsh-session-folders/status'
  const PREVIEW_PATH = '/api/dsh-session-folders/delete-preview'
  const DELETE_PATH = '/api/dsh-session-folders/delete'
  /**
   * Register the three HTTP routes once the Web server is available.
   *
   * DSH 0.3 can activate this plugin before `webServer` is provided, because
   * the plugin only injects `connection`. A one-time `ctx.get('webServer')`
   * therefore returned undefined and the routes were silently never
   * registered — which is why the browser got a 404 from the `/api` fallback.
   * A nested `ctx.inject` waits for the service instead; the direct read stays
   * for unit tests and hosts whose context has no `inject`.
   * @param {object | undefined} webServer - the Web server service.
   * @returns {(() => void) | undefined} the disposer releasing all three routes.
   */
  function registerRoutes(webServer) {
    if (webServer === undefined || typeof webServer.register !== 'function') return undefined
    const routeDisposers = []

    /**
     * Refuse a caller that is not an admitted owner.
     *
     * DSH 0.3 moved route admission onto the Web server: a route declares
     * `auth: 'required'` and receives the admitted Peer as the handler's third
     * argument, replacing the removed `connection.requestRejection`. The older
     * API had no Peer, so it is still consulted when no Peer is passed, and a
     * caller that neither API can admit is refused. Origin and JSON content type
     * are checked on top for mutations, so a same-site form post cannot drive a
     * deletion even if the browser cookie would authenticate it.
     * @param {object} request - the incoming request.
     * @param {object | undefined} peer - the admitted Peer on DSH 0.3+.
     * @param {boolean} requireJson - whether the body must be JSON.
     * @returns {401 | 403 | undefined} the rejection status, or undefined when admitted.
     */
    function rejectionOf(request, peer, requireJson) {
      if (peer !== undefined) {
        if (peer?.principal?.kind !== 'owner') return 403
      } else {
        const connection = Reflect.get(ctx, 'connection') ?? ctx.get('connection')
        if (connection === undefined || typeof connection.requestRejection !== 'function') return 401
        let rejection
        try {
          rejection = connection.requestRejection({ headers: request.headers })
        } catch {
          return 401
        }
        if (rejection !== undefined) return rejection
      }
      if (requireJson) {
        const type = String(request.headers?.['content-type'] ?? '')
        if (!type.toLowerCase().startsWith('application/json')) return 403
        const site = request.headers?.['sec-fetch-site']
        if (site !== undefined && site !== 'same-origin') return 403
        const host = request.headers?.host
        const origin = request.headers?.origin
        if (typeof host !== 'string' || host === '') return 403
        if (origin !== undefined) {
          try {
            if (new URL(origin).host !== host) return 403
          } catch {
            return 403
          }
        }
      }
      return undefined
    }

    /**
     * Read a small JSON object body.
     * @param {object} request - the incoming request.
     * @returns {Promise<object | null>} the parsed body, or null.
     */
    function readJsonBody(request) {
      return new Promise((resolveBody) => {
        const chunks = []
        let bytes = 0
        request.on('data', (chunk) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          bytes += buffer.length
          if (bytes > 16 * 1024) return
          chunks.push(buffer)
        })
        request.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            resolveBody(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null)
          } catch {
            resolveBody(null)
          }
        })
        request.on('error', () => resolveBody(null))
      })
    }

    /**
     * Send a JSON response.
     * @param {object} response - the outgoing response.
     * @param {number} status - HTTP status.
     * @param {unknown} value - JSON body.
     * @returns {void}
     */
    function sendJson(response, status, value) {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      response.end(JSON.stringify(value))
    }

    /**
     * Register one route, taking the path over if a previous load of this plugin
     * left a handler there.
     *
     * The Web server throws on a duplicate `(kind, path)`, which is right for two
     * different features fighting over one URL. But a plugin reload is the same
     * feature: DSH keeps modules in the ESM cache, so a reloaded generation can
     * start while the previous generation's disposers are gone for good, leaving
     * a stale handler that answers every request. Swallowing that error silently
     * (as an earlier version did) meant the routes kept serving code nobody could
     * update — which is exactly how a broken handler stayed live.
     *
     * So: release any handler already parked on this path, then register. The
     * release reaches into the server's own route tables, which is the only way
     * to displace a registration whose disposer was lost.
     * @param {object} server - the Web server service.
     * @param {string} path - exact route path.
     * @param {(request: object, response: object, peer?: object) => unknown} handler - the handler.
     * @returns {(() => void) | null} the disposer, or null when registration failed.
     */
    function claimRoute(server, path, handler) {
      const release = () => {
        // The service is a Cordis proxy; its own route tables live on the target.
        let raw = server
        try {
          const original = Reflect.get(server, Symbol.for('cordis.original'))
          if (original !== null && typeof original === 'object') raw = original
        } catch {
          raw = server
        }
        for (const key of ['exact', 'prefixes']) {
          try {
            const table = Reflect.get(raw, key)
            if (table instanceof Map && table.has(path)) table.delete(path)
          } catch {
            // A server whose tables are shaped differently is not ours to touch.
          }
        }
      }

      release()
      try {
        // `auth: 'required'` is the DSH 0.3+ route policy; older servers ignore
        // the field, and the handler's own fallback still gates them.
        return server.register({ kind: 'exact', path, auth: 'required', handler })
      } catch (error) {
        warn(`路由 ${path} 注册失败：${String(error?.message ?? error)}`)
        return null
      }
    }

      const disposeStatus = claimRoute(webServer, ROOT_STATUS_PATH, (request, response, peer) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          response.writeHead(405, { allow: 'GET, HEAD' })
          response.end()
          return
        }
        const rejected = rejectionOf(request, peer, false)
        if (rejected !== undefined) {
          sendJson(response, rejected, { ok: false, error: '未通过鉴权。' })
          return
        }
        const body = {
          ok: true,
          config,
          trackedSessions: [...folders.entries()].map(([sessionId, entry]) => ({
            sessionId,
            folder: entry.folder,
            root: entry.root,
            renames: entry.renames,
          })),
          problems,
        }
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        })
        response.end(JSON.stringify(body, null, 2))
      })
      if (disposeStatus !== null) routeDisposers.push(disposeStatus)

      const disposePreview = claimRoute(webServer, PREVIEW_PATH, async (request, response, peer) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        const rejected = rejectionOf(request, peer, true)
        if (rejected !== undefined) {
          sendJson(response, rejected, { ok: false, error: '未通过鉴权或非同源请求。' })
          return
        }
        const body = await readJsonBody(request)
        if (typeof body?.sessionId !== 'string') {
          sendJson(response, 400, { ok: false, error: '缺少 sessionId。' })
          return
        }
        try {
          sendJson(response, 200, { ok: true, preview: await describeDeletion(body.sessionId) })
        } catch (error) {
          sendJson(response, 400, { ok: false, error: String(error?.message ?? error) })
        }
      })
      if (disposePreview !== null) routeDisposers.push(disposePreview)

      const disposeDelete = claimRoute(webServer, DELETE_PATH, async (request, response, peer) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST' })
          response.end()
          return
        }
        const rejected = rejectionOf(request, peer, true)
        if (rejected !== undefined) {
          sendJson(response, rejected, { ok: false, error: '未通过鉴权或非同源请求。' })
          return
        }
        const body = await readJsonBody(request)
        if (typeof body?.sessionId !== 'string') {
          sendJson(response, 400, { ok: false, error: '缺少 sessionId。' })
          return
        }
        // An unusable id is a bad request, not a server fault: reject it here so
        // the caller can tell "you sent nonsense" from "deletion failed".
        if (!isSafeId(body.sessionId)) {
          sendJson(response, 400, { ok: false, error: '会话 ID 不合法。' })
          return
        }
        try {
          sendJson(response, 200, { ok: true, result: await deleteSessionAndFolder(body.sessionId) })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: String(error?.message ?? error) })
        }
      })
      if (disposeDelete !== null) routeDisposers.push(disposeDelete)
      return () => {
        for (const dispose of routeDisposers.splice(0)) {
          try {
            dispose()
          } catch {
            // A disposal failure must not block the remaining teardown.
          }
        }
      }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      webCtx.effect(() => registerRoutes(webCtx.webServer), 'session-folders: routes')
    })
    ctx.inject(['systemPrompt'], (promptCtx) => {
      promptCtx.effect(() => registerPrompt(promptCtx.systemPrompt), 'session-folders: prompt')
    })
  } else {
    const disposeRoutes = registerRoutes(ctx.get('webServer'))
    if (disposeRoutes !== undefined) disposers.push(disposeRoutes)
  }

  return () => {
    for (const cancel of [...timers]) cancel()
    timers.clear()
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // A disposal failure must not block the remaining teardown.
      }
    }
    folders.clear()
    pendingUploads.clear()
  }
}
