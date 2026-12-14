import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { startApi } from '@prism/api'

export async function startDev(apiPort = 8790, webPort = 5174) {
  const api = await startApi(process.env, apiPort)
  try {
    const web = await createServer({
      root: fileURLToPath(new URL('.', import.meta.url)),
      envDir: false,
      server: {
        host: '127.0.0.1', port: webPort, strictPort: true,
        proxy: { '/api': api.origin },
      },
    })
    try {
      await web.listen()
      const address = web.httpServer?.address()
      if (!address || typeof address === 'string') throw new Error('Web 端口不可用')
      return {
        origin: `http://127.0.0.1:${address.port}`,
        async close() {
          await Promise.all([web.close(), api.close()])
        },
      }
    } catch (error) {
      await web.close()
      throw error
    }
  } catch (error) {
    await api.close()
    throw error
  }
}

if (import.meta.main) {
  const dev = await startDev()
  console.log(`PrismAgent 开发入口 ${dev.origin}`)
  await Promise.race([once(process, 'SIGTERM'), once(process, 'SIGINT')])
  await dev.close()
}
