/**
 * Reproduce the status route's unauthenticated path in isolation, to see the
 * exception the live server turns into a bare 400.
 *
 * Run: node test/status-route.test.mjs
 */

import { apply } from '../index.js'

const routes = new Map()
const ctx = {
  logger: { info: () => {}, warn: () => {} },
  get(name) {
    if (name === 'webServer') {
      return {
        register: (route) => {
          routes.set(route.path, route.handler)
          return () => routes.delete(route.path)
        },
      }
    }
    if (name === 'connection') {
      return { requestRejection: () => 401 }
    }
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
 * Call one route handler with a fake request and capture the response.
 * @param {string} path - route path.
 * @param {string} method - HTTP method.
 * @returns {Promise<{status: number, body: string, threw: string | null}>} the outcome.
 */
async function call(path, method) {
  const handler = routes.get(path)
  let status = 0
  let body = ''
  let threw = null
  const request = {
    method,
    headers: { 'content-type': 'application/json', host: '127.0.0.1:49155' },
    socket: { remoteAddress: '127.0.0.1' },
    on() {
      return request
    },
  }
  const response = {
    writeHead(next) {
      status = next
      return response
    },
    setHeader() {},
    end(chunk) {
      body = chunk === undefined ? '' : String(chunk)
    },
  }
  try {
    await handler(request, response)
  } catch (error) {
    threw = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  }
  return { status, body, threw }
}

const status = await call('/api/dsh-session-folders/status', 'GET')
console.log('status route ->', JSON.stringify(status))
console.log('expected 401 with an auth message')

dispose()
process.exit(status.status === 401 && status.threw === null ? 0 : 1)
