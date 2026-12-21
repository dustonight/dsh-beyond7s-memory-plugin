// 独立面板 HTTP 服务（M1 面板的应用内访问通道）。
//
// 为什么需要它：DSH 桌面端右侧栏的嵌入浏览器在 Electron 主进程里有一道拦截
// （main.js 的 DesktopBrowserGuests.isApplicationHost）：
//   url.port === host.port && hostname ∈ {hostname, localhost, 127.0.0.1, [::1]}
// 命中就 cancel 请求（表现为白屏）。所以面板如果继续复用 DSH webServer 的端口，
// 无论用 127.0.0.1 还是 localhost 都打不开；换一个独立端口即可绕开。
//
// v0.3.10（P79/P91）：Host/Origin/Content-Type 校验在 handler（http.handle）里统一做；
// 这里只负责监听、端口重试与错误收敛——listen 成功后不再把 error 当作重试信号。

import http from 'node:http'

/**
 * 启动面板服务。端口优先用 preferredPort；被占用时依次 +1 重试。
 * @param {{ handler: (req: any, res: any) => any, preferredPort?: number, host?: string, maxTries?: number }} options
 * @returns {Promise<{ url: string, port: number, close: () => Promise<void> }>}
 */
export function startPanelServer({ handler, preferredPort = 0, host = '127.0.0.1', maxTries = 12, basePath = '/dsh-memory' } = {}) {
  return new Promise((resolve, reject) => {
    let attempt = 0
    let settled = false
    const tryListen = () => {
      const server = http.createServer((req, res) => {
        const fail = (err) => {
          try {
            res.statusCode = 500
            res.end(`panel error: ${String(err && err.message ? err.message : err)}`)
          } catch {
            /* response 可能已关闭 */
          }
        }
        try {
          Promise.resolve(handler(req, res)).catch(fail)
        } catch (err) {
          fail(err)
        }
      })
      const port = preferredPort > 0 ? preferredPort + attempt : 0
      let listening = false
      server.on('error', (err) => {
        if (settled && listening) {
          // 监听成功后的运行期错误：记录即可，不再重试（避免双开/端口错乱）。
          try {
            console.error(`[dsh-memory] panel server error: ${String(err && err.message ? err.message : err)}`)
          } catch {
            /* ignore */
          }
          return
        }
        if (err && err.code === 'EADDRINUSE' && attempt < maxTries - 1) {
          attempt += 1
          tryListen()
          return
        }
        settled = true
        reject(err)
      })
      server.listen(port, host, () => {
        listening = true
        settled = true
        const address = server.address()
        const actual = address && typeof address === 'object' ? address.port : port
        const base = String(basePath || '').replace(/\/+$/, '')
        resolve({
          url: `http://${host}:${actual}${base}/`,
          port: actual,
          close: () =>
            new Promise((done) => {
              try {
                server.close(() => done())
              } catch {
                done()
              }
            }),
        })
      })
    }
    tryListen()
  })
}
