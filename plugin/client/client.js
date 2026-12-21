// v0.5.9（D174）：会话头「记忆」开关。
// 这是静态 dsh.client 半边：只注册一个会话级槽位，状态读写走 Host 的 Connection RPC。
// 一个按钮同时控制该会话的记忆捕获与注入；默认开，关闭不会删除已有记忆。
window.__ModuleLoader__.load({
  id: 'dsh-beyond7s-memory-plugin',
  factory: (require) => {
    const React = require('react')
    const CHANNEL = '/dsh-memory'
    const ENDPOINT = 'api/session-memory'

    function callHost(ctx, payload) {
      const connection = ctx.get('connection')
      const rpc = connection && connection.rpc
      if (!rpc || typeof rpc.call !== 'function') {
        return Promise.reject(new Error('当前宿主没有 Connection 服务'))
      }
      return rpc.call(CHANNEL, ENDPOINT, payload)
    }

    function MemoryToggle(props) {
      const ctx = props.ctx
      const sessionId = props.sessionId
      const [enabled, setEnabled] = React.useState(true)
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        if (!sessionId) return undefined
        callHost(ctx, { sessionId }).then((result) => {
          if (!alive) return
          if (result && result.ok && result.value) setEnabled(result.value.enabled !== false)
          else setFailed(true)
        }).catch(() => {
          if (alive) setFailed(true)
        })
        return () => { alive = false }
      }, [ctx, sessionId])

      const toggle = async () => {
        if (!sessionId || busy) return
        setBusy(true)
        setFailed(false)
        try {
          const result = await callHost(ctx, { sessionId, enabled: !enabled })
          if (result && result.ok && result.value) setEnabled(result.value.enabled !== false)
          else setFailed(true)
        } catch {
          setFailed(true)
        } finally {
          setBusy(false)
        }
      }

      const text = busy ? '记忆…' : (failed ? '记忆 ?' : (enabled ? '记忆 开' : '记忆 关'))
      const title = failed
        ? '记忆开关状态读取失败，点击重试'
        : (enabled
          ? '本会话正在捕获并注入记忆。点击只关闭本会话'
          : '本会话已关闭记忆捕获与注入。已有记忆保留，点击恢复')
      return React.createElement('button', {
        type: 'button',
        title,
        'aria-label': title,
        onClick: toggle,
        disabled: busy,
        style: {
          font: 'inherit',
          fontSize: '12px',
          lineHeight: '1.4',
          padding: '2px 8px',
          borderRadius: '999px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: enabled ? 'var(--dsw-alias-bg-layer-2)' : 'var(--dsw-alias-bg-subtle)',
          color: failed ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
          cursor: busy ? 'default' : 'pointer',
          opacity: busy ? 0.6 : 1,
          whiteSpace: 'nowrap',
        },
      }, text)
    }

    const inject = ['slots']

    function apply(ctx) {
      ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
        name: 'conversation.session.header.actions',
        id: 'dsh-memory-session-toggle',
        order: 5,
        label: '记忆',
      }, (props) => React.createElement(MemoryToggle, { ctx, sessionId: props && props.sessionId })))
    }

    return { inject, apply }
  },
})
