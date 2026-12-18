// 浏览器验收只在环回地址运行。复用正式 Pages 文件，/api/p1 原样交给同机 Node 服务。
import { createReadStream } from 'node:fs'
import { request } from 'node:http'

const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', webp: 'image/webp',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', woff2: 'font/woff2', ttf: 'font/ttf', bin: 'application/octet-stream' }
export function pagesHandler({ port, proxyHeaders = () => ({}) }) {
  return (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1')
    if (pathname.startsWith('/api/p1/')) {
      const upstream = request({ hostname: '127.0.0.1', port, method: req.method, path: req.url,
        headers: { ...req.headers, ...proxyHeaders(req) } }, stream => {
        res.writeHead(stream.statusCode, stream.headers)
        res.flushHeaders()
        stream.pipe(res)
        stream.on('error', () => res.destroy())
      })
      res.once('close', () => upstream.destroy())
      upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end())
      req.pipe(upstream)
      return
    }
    const file = pathname === '/' ? '/index.html' : pathname
    const type = mime[file.split('.').at(-1)]
    if (req.method !== 'GET' || !type || file !== '/index.html' && !/^\/v21\/[a-f0-9]{20}\.[a-z0-9]+$/.test(file)) {
      return res.writeHead(404).end()
    }
    res.setHeader('Content-Type', type)
    createReadStream(new URL('../../pages/dist' + file, import.meta.url)).on('error', () => res.writeHead(404).end()).pipe(res)
  }
}
