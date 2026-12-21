// 版本信息：插件自身版本（package.json）+ 运行中的 DSH 版本（尽力探测）+ 适配范围。
// 设计动机（2026-11-06 用户要求）：状态行里能直接看到"插件版本 / 适配的 DSH 版本"，
// 排查问题时不用再去翻目录。探测失败不抛错，显示"未知"。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgPath = path.resolve(here, '..', 'package.json')

let pkg = {}
try {
  pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
} catch {
  pkg = {}
}

export const PLUGIN_VERSION = typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0'
export const DSH_COMPAT =
  (pkg.dsh && pkg.dsh.compatibility && pkg.dsh.compatibility.dshReleases) || ''

let cachedDshVersion
let probedOnce = false

/**
 * 尽力探测当前运行的 DSH 版本。
 * 顺序：DSH_VERSION 环境变量 → resources 目录下 app.asar/package.json → execPath 同级 resources。
 * 运行在 Electron（desktop / CLI 的 ELECTRON_RUN_AS_NODE）里时，fs 能直接读 asar 内文件。
 */
export function getDshVersion() {
  if (probedOnce) return cachedDshVersion
  probedOnce = true
  const fromEnv = process.env && process.env.DSH_VERSION
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    cachedDshVersion = fromEnv.trim()
    return cachedDshVersion
  }
  const candidates = []
  try {
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'app.asar', 'package.json'))
  } catch {}
  try {
    if (process.execPath) {
      candidates.push(path.join(path.dirname(process.execPath), 'resources', 'app.asar', 'package.json'))
    }
  } catch {}
  for (const p of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(p, 'utf8'))
      if (j && typeof j.version === 'string' && j.version) {
        cachedDshVersion = j.version
        return cachedDshVersion
      }
    } catch {}
  }
  cachedDshVersion = '未知'
  return cachedDshVersion
}

/** 单行版本信息：插件 vX · DSH Y（适配 Z）。 */
export function versionLine() {
  const compat = DSH_COMPAT ? `（适配 ${DSH_COMPAT}）` : ''
  return `插件 v${PLUGIN_VERSION} · DSH ${getDshVersion()}${compat}`
}

/** 结构化版本，供 /api/state 与面板使用。 */
export function versions() {
  return { plugin: PLUGIN_VERSION, dsh: getDshVersion(), compat: DSH_COMPAT }
}
