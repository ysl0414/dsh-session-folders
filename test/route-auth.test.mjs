/**
 * Regression test for the DSH 0.3 route admission change.
 *
 * DSH 0.3 removed `connection.requestRejection` and moved admission to the Web
 * server: a route declares `auth: 'required'` and its handler receives the
 * admitted Peer. These routes used to call the removed method, so on 0.3 they
 * could only ever answer 401. This test covers both sides of the migration:
 * a Peer-bearing handler admits an owner, refuses a non-owner, and still
 * refuses a caller that arrives without a Peer and without the old API.
 *
 * Run: node test/route-auth.test.mjs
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
const ctx = {
  logger: { info: () => {}, warn: () => {} },
  get(name) {
    if (name === 'webServer') {
      return {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      }
    }
    if (name === 'connection') return {} // DSH 0.3: no requestRejection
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
}

const dispose = apply(ctx, {})

/**
 * Call the status route with an optional Peer and return its outcome.
 * @param {object | undefined} peer - the admitted Peer, if any.
 * @returns {Promise<{status: number, body: string, threw: string | null}>} the outcome.
 */
async function callStatus(peer) {
  const route = routes.get('/api/dsh-session-folders/status')
  let status = 0
  let body = ''
  let threw = null
  const request = { method: 'GET', headers: { host: '127.0.0.1:49155' }, on() { return request } }
  const response = {
    writeHead(next) {
      status = next
      return response
    },
    end(chunk) {
      body = chunk === undefined ? '' : String(chunk)
    },
  }
  try {
    await route.handler(request, response, peer)
  } catch (error) {
    threw = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  }
  return { status, body, threw }
}

check('routes declare required authentication', [...routes.values()].every((route) => route.auth === 'required'),
  JSON.stringify([...routes.values()].map((route) => route.auth)))

const anonymous = await callStatus(undefined)
check('a caller without a Peer is refused', anonymous.status === 401 && anonymous.threw === null, JSON.stringify(anonymous))

const stranger = await callStatus({ principal: { kind: 'remote' } })
check('a non-owner Peer is forbidden', stranger.status === 403 && stranger.threw === null, JSON.stringify(stranger))

const owner = await callStatus({ principal: { kind: 'owner' } })
check('an owner Peer is admitted', owner.status === 200 && owner.threw === null, JSON.stringify(owner).slice(0, 200))
check('an admitted owner gets the status JSON', JSON.parse(owner.body).ok === true, owner.body.slice(0, 200))

dispose()

for (const result of results) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.ok ? '' : `  — ${result.detail}`}`)
}
console.log(`\n${results.length - failures}/${results.length} passed`)
process.exit(failures === 0 ? 0 : 1)
