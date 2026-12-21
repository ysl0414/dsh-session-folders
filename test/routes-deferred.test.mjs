/**
 * Regression test for the DSH 0.3 route-registration failure.
 *
 * On DSH 0.3 a plugin that only injects `connection` can be activated before
 * `webServer` is provided. Reading `ctx.get('webServer')` once at activation
 * returned undefined, so the three HTTP routes were never registered and the
 * browser received a plain-text 404 from the `/api` fallback — which the
 * Client showed as "接口返回了非 JSON 响应（404）".
 *
 * The plugin now waits for `webServer` through a nested `ctx.inject`. This
 * test drives that path with a fake Host context that provides `webServer`
 * only after `apply` has returned.
 *
 * Run: node test/routes-deferred.test.mjs
 */

import { apply } from '../index.js'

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

const routes = new Map()
const deferred = []
let injectDispose = () => {}

const ctx = {
  logger: { info: () => {}, warn: () => {} },
  get(name) {
    if (name === 'webServer') return undefined // not provided yet
    if (name === 'connection') return {}
    if (name === 'workspaceRegistry') return { list: () => [] }
    if (name === 'sessionPersistence') return { stat: async () => undefined }
    if (name === 'workingDirectory') return { defaultDirectory: process.cwd() }
    if (name === 'sessionTitle') return { get: () => undefined }
    return undefined
  },
  on() {
    return () => {}
  },
  effect(callback) {
    return callback()
  },
  inject(deps, callback) {
    // This suite exercises the webServer injection. The prompt service is
    // covered separately in test/containment.test.mjs.
    if (!deps.includes('webServer')) return () => {}
    check('the plugin waits for webServer', deps.includes('webServer'), JSON.stringify(deps))
    deferred.push(callback)
    // Like a real Cordis child fiber: the effects its callback registers are
    // disposed with the inject scope.
    const effects = []
    injectDispose = () => {
      for (const effectDispose of effects.splice(0)) effectDispose()
    }
    callback.effects = effects
    return injectDispose
  },
}

const dispose = apply(ctx, {})

check('no route is registered before webServer exists', routes.size === 0, [...routes.keys()].join(','))
check('the plugin requested webServer through ctx.inject', deferred.length === 1, String(deferred.length))

// Now the Host provides webServer and runs the deferred callback.
const webServer = {
  register(route) {
    check('route declares required authentication', route.auth === 'required', JSON.stringify(route.auth))
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  },
}

deferred[0]({
  webServer,
  get(name) {
    if (name === 'webServer') return webServer
    return ctx.get(name)
  },
  effect(callback) {
    const effectDispose = callback()
    if (typeof effectDispose === 'function') deferred[0].effects.push(effectDispose)
    return effectDispose
  },
})

check('status route is registered once webServer exists', routes.has('/api/dsh-session-folders/status'), [...routes.keys()].join(','))
check('preview route is registered once webServer exists', routes.has('/api/dsh-session-folders/delete-preview'), [...routes.keys()].join(','))
check('delete route is registered once webServer exists', routes.has('/api/dsh-session-folders/delete'), [...routes.keys()].join(','))

injectDispose()
dispose()

check('disposal removes every route', routes.size === 0, [...routes.keys()].join(','))

for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.ok ? '' : `  — ${result.detail}`}`)
}
console.log(`\n${results.length - failures}/${results.length} passed`)
process.exit(failures === 0 ? 0 : 1)
