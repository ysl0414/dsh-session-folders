# dsh-session-folders

Every Session gets its own folder inside its Workspace; the Session works inside it and is told to keep every file it produces — downloads, exports and temporary files included — there; deleting the Session permanently removes the folder with it.

A DeepSeek Harness (DSH) plugin. 为每个会话在工作区内建立独立文件夹，把它的工作目录、文件策略与产出都收进这个文件夹（包括下载、导出和临时文件），并在删除会话时一并删除。

## Install

```bash
# from a release tarball
dsh plugin --profile <profile> add ./dsh-session-folders-1.0.6.tgz

# or straight from this repository
dsh plugin --profile <profile> add github:zbw/dsh-session-folders
```

Or in the app: **Settings → Plugins → Add plugin**, and pick this folder.

**Restart DSH after installing.** The Host and Client halves both load at process start; DSH uses native ESM `import()`, so a module cache survives disable/enable and even reinstall — only a restart picks up new code.

Requirements: DSH `>= 0.2.2-rc.1`, including 0.3.x. No other plugin is needed. Windows, macOS and Linux all work; the code uses only Node built-ins.

See [INSTALL.md](INSTALL.md) for the long form, configuration and troubleshooting.

## What it does

| When | What happens |
|---|---|
| A Session is created | `会话-<title>` appears under its Workspace with an ownership marker `.dsh-session-folder.json` (an 8-character id stands in until a title exists) |
| The Session's first model step | The working directory moves into that folder (from anywhere, including another directory or an outside directory); a standing system-prompt rule tells the model to keep generated, downloaded, exported and temporary files inside; files uploaded before the step are copied to `上传文件/`. DSH's own permission choice is kept. Setting `enforceWorkspaceWrite: true` additionally tightens `danger-full-access` to `workspace-write` (a `read-only` Session stays read-only) |
| You attach an image or file | A copy is stored under `上传文件/` |
| The Session gains a new title | The folder follows the rename (bounded by `maxRenames`) |
| The Session already sits in a `会话-…` folder under its Workspace | That folder is claimed (marker written) instead of creating a `-2` sibling — so folders made by an earlier tool are reused rather than duplicated |
| The title contains illegal characters | Sanitized into a legal directory name, avoiding Windows reserved names (`CON`, `NUL`, …) |

## Why the directory moves at the first step, not at creation

The folder is created eagerly, but the directory move waits for the first step. The sidebar reuses one blank placeholder Session per Workspace, and `createInWorkspace` only reuses it while `summary.cwd === workspace.path`; moving the directory at creation would retire that placeholder and leave one empty Session behind for every click on "new session". Creating the folder early satisfies "a folder per session" without that cost.

## Keeping every file inside the Session folder

The plugin uses a standing prompt rule, plus an optional DSH sandbox policy, because a working-directory switch alone is only advisory:

1. **Directory and (optional) DSH file policy.** At the first step the working directory moves into the Session's folder. By default the Session's permission is left exactly as DSH recorded it — this plugin never changes it behind your back. If you opt in with `enforceWorkspaceWrite: true`, the effective sandbox mode is read and a `danger-full-access` Session is tightened to `workspace-write` after confirming the directory is inside the folder; `workspace-write` is left as it is, and `read-only` is never loosened. Subagents normally inherit the parent's directory and override; the plugin re-checks them at their first step.
2. **A standing prompt rule.** A dynamic system-prompt context names the exact folder and instructs the model to keep generated, downloaded, copied, exported, extracted, converted and intermediate files there, including temporary files and directories (by pointing `TEMP`/`TMP`/`TMPDIR` at a temporary subfolder inside the Session folder). When a task needs an existing file from outside, the rule asks the user to copy it in rather than writing around the restriction.

The prompt rule works on its own; enabling the sandbox policy makes it a hard DSH restriction, not an absolute OS jail. DSH's `workspace-write` may still allow platform temporary areas, and a program that ignores its working directory and writes a fixed external path cannot be absolutely blocked by the plugin. That is why the prompt rule also covers temporary files. `enforceWorkspaceWrite` defaults to `false`, so the directory move and prompt rule work without changing the Session's permission; setting `moveWorkingDirectory: false` turns off the directory move, the policy tightening and the file-containment prompt together. Turning `enforceWorkspaceWrite` off later does not widen Sessions that were already tightened.

## Deleting from the sidebar

Right-click any Session in the sidebar and choose **删除会话与文件夹…**. A confirmation card shows the Session title, the exact folder path that will be removed, and how many files it holds — then deletes the Session log and the folder together.

Order matters: the Session artifact is removed first, then the folder. If the artifact cannot be removed the call fails and the folder stays, so a half-deleted state cannot occur. A Session that is currently running a turn is refused; an idle Session that merely has an Agent object is not.

The Session-deletion half needs no other plugin. DSH itself has no public "delete a Session" API — `sessionPersistence` exposes only `create`/`open`/`stat`/`list`, and the Workspace registry only deletes Workspace registrations — so the plugin locates the JSONL artifact itself: a directory named after the Session id whose contents include a `session*.jsonl` log, under the persistence root. When a plugin that does provide `workspaceRegistry.deleteSession` is installed, that path is used instead, since it also clears projection caches and publishes the removal notice.

## Deletion semantics

Only permanent deletion triggers removal. Archiving just puts the Session away and can be undone, so its folder is kept.

Before removing anything, every one of these must hold, otherwise the plugin skips the folder and logs a warning:

1. the folder carries the marker file this plugin wrote;
2. the marker names the exact Session being deleted;
3. the folder is a direct child of a registered Workspace root (not deeper, not a symlink to somewhere else);
4. the Session log is no longer in persistence.

So a same-named folder you created yourself is never touched, and nothing outside your Workspaces is ever removed.

### An important boundary: folders left over from an earlier run are kept

"Session left the live registry" cannot distinguish three cases on its own: the Session was deleted, it was moved to another Workspace, or the Harness is shutting down. A move and a shutdown keep the Session log, and check 4 rejects both. But when the log is gone, the plugin still cannot prove the deletion happened **in this run** rather than before an earlier restart.

So the plugin is deliberately conservative: **it only removes a folder it created or adopted in this process.** A folder left over from a previous run stays until you remove it yourself — or until that Session runs once here, at which point the plugin adopts the folder at its first step and deletion then cascades normally.

The trade is intentional: extra disk is recoverable, deleting a project directory that is still in use is not.

## Checking that it works

The plugin is background-only and adds no buttons to the UI. The simplest check is the filesystem: open the Workspace in Explorer and look for `会话-<title>` folders, each with a `.dsh-session-folder.json` marker inside.

There is also a read-only status route at `/api/dsh-session-folders/status`. It answers only requests that already pass the Harness connection gate — on a desktop build that means the authenticated browser, not a bare `curl` from a shell (which gets `401`, the same as the app's own root path). On DSH 0.3 the routes declare `auth: 'required'` and admit only an owner Peer. Use it from the page context if you need the machine-readable view; otherwise rely on the folder itself.

## Configuration

Edit `config` on the plugin's row in `cordis.patch.yml`:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Turns the whole plugin off, deletion cascade included |
| `folderPrefix` | string | `会话-` | Prefix of generated folder names |
| `moveWorkingDirectory` | boolean | `true` | Switch the Session's working directory into its folder |
| `collectUploads` | boolean | `true` | Copy uploaded images and files into `上传文件/` |
| `deleteFolderWithSession` | boolean | `true` | Remove the folder when the Session is permanently deleted |
| `maxRenames` | number | `20` | Cap on title-driven folder renames per Session |
| `enforceWorkspaceWrite` | boolean | `false` | Opt in to tightening a Session's `danger-full-access` file policy to `workspace-write` after its directory moves into the folder; never loosens `read-only` |

With `moveWorkingDirectory: false` the plugin only creates folders and collects uploads; the Session keeps running at its current directory, and neither the file-policy tightening nor the file-containment prompt is applied.

## Limitations

- **Existing Sessions are picked up at their next step.** A Session that existed before the plugin was enabled gets its folder at its next first step, including one whose directory is elsewhere; `moveWorkingDirectory: false` leaves it where it is.
- **The containment is policy plus instructions, not an OS jail.** See "Keeping every file inside the Session folder" for what `workspace-write` and the prompt rule can and cannot stop.
- **A deletion only cascades within the same run.** See "folders left over from an earlier run".
- **Upload copies cover image and file attachments in `user/message`.** Tool output and image offload are not copied — those files already land in the current working directory.
- **The deletion cascade does not require any other plugin.** The sidebar's own delete entry, when some plugin provides one, goes through `workspaceRegistry.deleteSession`; the plugin uses that path when it exists and otherwise removes the located artifact itself and emits `api-session/removed`.
- **The background cascade used to depend on that method and no longer does.** It now keys off the Session log disappearing from persistence, which is what a real deletion leaves behind; a move or a restart keeps the log and is therefore ignored.
- **Renames are not atomic.** If the folder is held open (Explorer, a shell process inside it), the rename fails and is logged; the folder keeps its old name.
- **Subagent Sessions get no folder.** They share their parent's directory, and a separate folder would cut their output off from the parent and clutter the Workspace with directories nobody reads. Their output stays in the parent's folder.

## Troubleshooting

| Symptom | Check |
|---|---|
| No folder appears | Is the Workspace registered (`workspaceRegistry.list()`)? Is the Session a subagent? Is the plugin row `enabled`? |
| Folder exists but the working directory did not move | Is `moveWorkingDirectory` true? Was the `workingDirectory` service available? Did the move fail (check the plugin log — the prompt rule is suppressed until the directory is confirmed inside the folder) |
| A file still lands outside the Session folder | A Session already running under the old plugin version needs a DSH restart and its next step to pick up the move and prompt rule. The prompt rule is always advisory; for a hard DSH restriction set `enforceWorkspaceWrite: true` (a `read-only` Session is never loosened). DSH's `workspace-write` still has platform temporary areas and some executable tools can write fixed external paths — the prompt rule covers all of these only as model instructions |
| Uploads are not in `上传文件/` | Did that message carry attachment blocks? Is the `attachments` service available (`fileHostPath`/`imageHostPath`)? |
| The folder survives a deletion | It was archived, not deleted; the Harness restarted before that Session got its folder (see "folders left over from an earlier run"); or the marker was removed or altered — the plugin then skips removal by design and logs it |
| Delete reports a non-JSON `404` after a DSH upgrade | Fixed in 1.0.3. The routes were read once from `webServer` at activation, so when the service was not ready yet they were never mounted and `/api` answered `not found`; on DSH 0.3 the handlers also still called the removed `connection.requestRejection`. 1.0.3 waits for `webServer` and uses `auth: 'required'` + owner Peer. Restart DSH after installing 1.0.3. |
| Delete reports `找不到该会话的日志文件` | Fixed in 1.0.4. On DSH 0.3 a just-created Session can be pending in memory (no on-disk log yet), and a Session deleted earlier can remain as a stale Workspace row. The plugin now flushes a pending Session before locating its log, and when persistence confirms the log is already gone it detaches the row from its Workspace and removes the plugin-owned folder instead of failing. |
| A new Session's permission changes itself from full access to `workspace-write` | Fixed in 1.0.6. 1.0.5 tightened the sandbox on every step by default; 1.0.6 turns `enforceWorkspaceWrite` off by default, restores no historical events by itself, and only tightens when you explicitly enable it. Restart DSH after upgrading; a Session already tightened keeps its recorded policy until you change it back in DSH. |
