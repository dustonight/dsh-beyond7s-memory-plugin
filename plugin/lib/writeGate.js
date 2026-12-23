// 记忆写入的统一闸门。
// 总开关（enabled）、写入开关（writeEnabled）、会话开关（sessionFlags）任一关闭时，
// 自动写入路径都不能落盘；手动建卡/改设置仍由各自入口单独处理。
export function isWriteAllowed(state, sessionId = null, sessionFlags = null) {
  if (!state || state.enabled === false || state.writeEnabled === false) return false
  if (sessionId !== null && sessionId !== undefined && sessionFlags && typeof sessionFlags.isEnabled === 'function') {
    return sessionFlags.isEnabled(sessionId)
  }
  return true
}
