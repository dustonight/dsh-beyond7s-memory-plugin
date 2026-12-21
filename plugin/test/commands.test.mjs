// /memory 控制命令的单元测试：状态展示、开关读写、持久化、未知参数。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../lib/store.js'
import { SettingsStore } from '../lib/settings.js'
import { MEMORY_COMMAND, runMemoryCommand } from '../lib/commands.js'

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-memory-cmd-'))
  const store = new MemoryStore({ root })
  const settings = new SettingsStore({ root })
  await Promise.all([store.init(), settings.load()])
  return { root, store, settings }
}

test('/memory 无参数返回状态与默认开关', async () => {
  const { root, store, settings } = await setup()
  const { text } = await runMemoryCommand('', { store, settings })
  assert.match(text, /总开关 开/)
  assert.match(text, /读 开/)
  assert.match(text, /写 开/)
  assert.match(text, /已存 0 条/)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory off 关闭总开关并持久化', async () => {
  const { root, store, settings } = await setup()
  const { text } = await runMemoryCommand('off', { store, settings })
  assert.match(text, /总开关已关闭/)
  assert.equal(settings.get().enabled, false)
  const onDisk = JSON.parse(await fs.readFile(path.join(root, 'settings.json'), 'utf8'))
  assert.equal(onDisk.enabled, false)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory read off 只关读，写保持不变', async () => {
  const { root, store, settings } = await setup()
  await runMemoryCommand('read off', { store, settings })
  assert.equal(settings.get().readEnabled, false)
  assert.equal(settings.get().writeEnabled, true)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory write off 只关写', async () => {
  const { root, store, settings } = await setup()
  await runMemoryCommand('write off', { store, settings })
  assert.equal(settings.get().writeEnabled, false)
  assert.equal(settings.get().readEnabled, true)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory subagents on 打开子代理纳入', async () => {
  const { root, store, settings } = await setup()
  await runMemoryCommand('subagents on', { store, settings })
  assert.equal(settings.get().includeSubagents, true)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory effort thorough 切换检索档', async () => {
  const { root, store, settings } = await setup()
  const { text } = await runMemoryCommand('effort thorough', { store, settings })
  assert.match(text, /检索档已设为 thorough/)
  assert.equal(settings.get().retrievalEffort, 'thorough')
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory 未知参数返回帮助', async () => {
  const { root, store, settings } = await setup()
  const { text } = await runMemoryCommand('whatever', { store, settings })
  assert.match(text, /无法识别/)
  assert.match(text, /\/memory on \| off/)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory read 不带值显示当前状态', async () => {
  const { root, store, settings } = await setup()
  const { text } = await runMemoryCommand('read', { store, settings })
  assert.match(text, /只读开关当前 开/)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory observe off 关闭隐式观察', async () => {
  const { root, store, settings } = await setup()
  const { text } = await runMemoryCommand('observe off', { store, settings })
  assert.match(text, /观察/)
  assert.equal(settings.get().observeEnabled, false)
  assert.equal(JSON.parse(await fs.readFile(path.join(root, 'settings.json'), 'utf8')).observeEnabled, false)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory 状态行包含插件版本与 DSH 适配信息', async () => {
  const { root, store, settings } = await setup()
  const { text } = await runMemoryCommand('', { store, settings })
  assert.match(text, /插件 v\d+\.\d+\.\d+/)
  assert.match(text, /DSH /)
  assert.match(text, /适配 >=0\.2\./)
  await fs.rm(root, { recursive: true, force: true })
})

test('/memory 命令声明 input（否则 Web GUI 带参数会退回成提示词）', () => {
  assert.equal(MEMORY_COMMAND.name, 'memory')
  assert.ok(MEMORY_COMMAND.input, '必须声明 input')
  assert.equal(typeof MEMORY_COMMAND.input.hint, 'string')
})
