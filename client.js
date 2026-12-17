/**
 * Client half of dsh-session-folders: a Session context-menu entry that deletes
 * the Session together with the folder it owns, after one confirmation.
 *
 * The confirmation is rendered in `shell.overlay` and asks the Host for a
 * preview first, so the dialog names the exact folder and file count before
 * anything is removed.
 *
 * @module dsh-session-folders/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-folders',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PREVIEW_URL = '/api/dsh-session-folders/delete-preview'
    const DELETE_URL = '/api/dsh-session-folders/delete'

    /**
     * POST one JSON request to the Host half.
     * @param {string} url - endpoint path.
     * @param {object} body - request payload.
     * @returns {Promise<object>} the parsed response.
     */
    async function post(url, body) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        payload = { ok: false, error: `接口返回了非 JSON 响应（${response.status}）` }
      }
      if (!response.ok || payload?.ok === false) {
        throw new Error(payload?.error ?? `请求失败（${response.status}）`)
      }
      return payload
    }

    /** Shared dialog styling, expressed with host theme tokens only. */
    const styles = {
      backdrop: {
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.32)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        pointerEvents: 'auto',
        zIndex: 2147483000,
      },
      panel: {
        width: 'min(420px, calc(100vw - 32px))',
        maxHeight: 'calc(100vh - 64px)',
        overflow: 'auto',
        borderRadius: 12,
        padding: '20px 20px 16px',
        background: 'var(--dsw-alias-bg-primary, #ffffff)',
        color: 'var(--dsw-alias-label-primary, #1c1f24)',
        boxShadow: '0 16px 48px rgba(0, 0, 0, 0.28)',
        border: '1px solid var(--dsw-alias-border-secondary, rgba(0, 0, 0, 0.1))',
        fontSize: 14,
        lineHeight: 1.55,
      },
      title: { margin: '0 0 10px', fontSize: 16, fontWeight: 600 },
      label: {
        margin: '12px 0 4px',
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary, #5a6474)',
      },
      path: {
        margin: 0,
        padding: '6px 8px',
        borderRadius: 6,
        wordBreak: 'break-all',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12,
        background: 'var(--dsw-alias-bg-secondary, rgba(0, 0, 0, 0.04))',
      },
      warning: {
        margin: '12px 0 0',
        fontSize: 12,
        color: 'var(--dsw-alias-state-error-primary, #c0392b)',
      },
      error: {
        margin: '12px 0 0',
        padding: '8px 10px',
        borderRadius: 6,
        fontSize: 13,
        // Only real theme tokens are used here. An earlier version paired the
        // error colour with a token that does not exist in this theme, so the
        // message rendered dark-on-dark and was unreadable: a solid error fill
        // with the surface colour as text keeps it legible in both themes.
        color: 'var(--dsw-alias-bg-layer-1, #ffffff)',
        background: 'var(--dsw-alias-state-error-primary, #c0392b)',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      footer: {
        display: 'flex',
        justifyContent: 'flex-end',
        gap: 8,
        marginTop: 20,
      },
      button: {
        appearance: 'none',
        borderRadius: 8,
        padding: '7px 14px',
        fontSize: 13,
        cursor: 'pointer',
        border: '1px solid var(--dsw-alias-border-secondary, rgba(0, 0, 0, 0.16))',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary, #1c1f24)',
      },
      danger: {
        border: '1px solid transparent',
        background: 'var(--dsw-alias-state-error-primary, #c0392b)',
        color: '#ffffff',
      },
    }

    /**
     * Confirmation card for deleting one Session and its folder.
     * @param {object} props - `state` (the open target) and `close`.
     * @returns {object | null} the rendered element, or null when closed.
     */
    function DeleteDialog({ state, close }) {
      const target = state.target
      const [preview, setPreview] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const cancelRef = React.useRef(null)

      React.useEffect(() => {
        if (target === null) return undefined
        let live = true
        setPreview(null)
        setError(null)
        setBusy(false)
        post(PREVIEW_URL, { sessionId: target.sessionId })
          .then((payload) => {
            if (live) setPreview(payload.preview)
          })
          .catch((reason) => {
            if (live) setError(reason instanceof Error ? reason.message : String(reason))
          })
        return () => {
          live = false
        }
      }, [target])

      React.useEffect(() => {
        if (target === null) return undefined
        cancelRef.current?.focus()
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          event.stopPropagation()
          close()
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [target])

      if (target === null) return null

      const confirm = () => {
        if (busy || preview === null) return
        setBusy(true)
        setError(null)
        post(DELETE_URL, { sessionId: target.sessionId })
          .then(() => {
            close()
          })
          .catch((reason) => {
            setBusy(false)
            setError(reason instanceof Error ? reason.message : String(reason))
          })
      }

      const title = target.title || target.sessionId
      const folder = preview?.folder ?? null
      const files = preview?.files ?? 0
      const logMissing = preview !== null && preview.logExists === false

      return h('div', {
        style: styles.backdrop,
        onMouseDown: (event) => {
          if (event.target === event.currentTarget && !busy) close()
        },
      }, h('div', {
        style: styles.panel,
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'dsh-session-folders-dialog-title',
      },
        h('h2', { id: 'dsh-session-folders-dialog-title', style: styles.title }, '删除会话与文件夹'),
        h('div', null, '即将永久删除会话 ', h('strong', null, title), '，以及它对应的文件夹。此操作无法撤销。'),
        folder === null
          ? h('p', { style: styles.label }, preview === null
            ? '正在检查该会话的文件夹…'
            : '该会话没有由本插件管理的文件夹，只会删除会话本身。')
          : h('div', null,
            h('p', { style: styles.label }, '将被删除的文件夹'),
            h('p', { style: styles.path }, folder),
            h('p', { style: styles.label }, `其中包含 ${files} 个文件${files >= 10000 ? '（已达统计上限）' : ''}`)),
        logMissing
          ? h('p', { style: styles.warning },
            '该会话的日志文件已不存在，确认后只会清理残留的列表记录和由本插件管理的文件夹。')
          : null,
        h('p', { style: styles.warning }, '会话日志与文件夹都将从磁盘移除，恢复只能依靠你自己的备份。'),
        error === null ? null : h('p', { style: styles.error, role: 'alert' }, error),
        h('div', { style: styles.footer },
          h('button', {
            type: 'button',
            style: styles.button,
            ref: cancelRef,
            disabled: busy,
            onClick: () => close(),
          }, '取消'),
          h('button', {
            type: 'button',
            style: { ...styles.button, ...styles.danger },
            disabled: busy || preview === null,
            onClick: confirm,
          }, busy ? '正在删除…' : '永久删除'))))
    }

    /**
     * Register the menu entry and its dialog.
     * @param {object} ctx - the Client plugin context.
     * @returns {void}
     */
    function apply(ctx) {
      // `state.target` is the Session chosen in the menu; `snapshot` is the
      // immutable value React reads, swapped by `publish` so the open dialog
      // re-renders. Only one dialog is ever open.
      let target = null
      const listeners = new Set()
      let snapshot = { target: null }

      const setTarget = (next) => {
        target = next
        snapshot = { target }
        for (const listener of listeners) listener()
      }

      ctx.effect(() => {
        const menus = ctx.get('contextMenus')
        if (menus === undefined || typeof menus.register !== 'function') return () => {}
        const slots = ctx.get('slots')
        if (slots === undefined || typeof slots.register !== 'function') return () => {}

        const disposeMenu = menus.register({
          id: 'session-folders.delete-session',
          target: 'session',
          order: 10000,
          observe: () => [],
          resolve: ({ sessionId, displayTitle }) => [{
            id: 'delete-session-and-folder',
            label: '删除会话与文件夹…',
            icon: { key: 'workspace.delete' },
            danger: true,
            afterContent: true,
            run: () => setTarget({ sessionId, title: displayTitle || sessionId }),
          }],
        })

        const disposeOverlay = slots.inject('shell.overlay', () => slots.register({
          name: 'shell.overlay',
          id: 'session-folders.delete-dialog',
          inject: () => ({
            useDialogState: () => React.useSyncExternalStore(
              (notify) => {
                listeners.add(notify)
                return () => listeners.delete(notify)
              },
              () => snapshot,
            ),
            closeDialog: () => setTarget(null),
          }),
        }, function DialogHost({ useDialogState, closeDialog }) {
          const state = useDialogState()
          return h(DeleteDialog, { state, close: closeDialog })
        }))

        return () => {
          listeners.clear()
          try {
            disposeMenu()
          } catch {
            // A missing disposer must not block the overlay teardown.
          }
          try {
            disposeOverlay()
          } catch {
            // Same, in the other direction.
          }
        }
      }, 'session-folders: delete dialog')
    }

    return { inject: ['contextMenus', 'slots'], apply }
  },
})
