import { createServer } from 'node:http'
import { once } from 'node:events'
import { healthy } from '@prism/contracts/health'
import { checkSchema, connect } from '@prism/db'
import { assertFakeOnly, dbHelp } from './config.ts'

export async function startApi(env = process.env, port = 8790) {
  assertFakeOnly(env)
  const db = connect(env)
  try {
    await checkSchema(db)
  } catch {
    await db.destroy()
    throw new Error(dbHelp)
  }
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/api/health') {
      res.writeHead(404).end()
      return
    }
    const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
    try {
      await checkSchema(db)
      res.writeHead(200, headers).end(JSON.stringify(healthy))
    } catch {
      res.writeHead(503, headers).end(JSON.stringify({ status: 'unavailable' }))
    }
  })
  try {
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('API 端口不可用')
    return {
      origin: `http://127.0.0.1:${address.port}`, db,
      async close() {
        await new Promise<void>((resolve) => server.close(() => resolve()))
        await db.destroy()
      },
    }
  } catch (error) {
    await db.destroy()
    throw error
  }
}
