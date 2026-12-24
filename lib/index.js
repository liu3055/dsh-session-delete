/**
 * dsh-session-delete — Cordis host half.
 *
 * POST /dsh-session-delete/api
 *   { action: 'list' }
 *     → { ok: true, sessions: [{ id, title, cwd, workspaceId, workspaceTitle,
 *                                sharedCwdCount, folderExists, folderBlockedReason,
 *                                createdAt, updatedAt }], dshHome }
 *   { action: 'delete', sessionIds: [..], deleteWorkingFolders?: boolean }
 *     → { ok: true, deleted, removedFolders, skippedFolders }
 *   { action: 'delete', sessionId: '...', deleteWorkingFolders?: boolean }
 *     → same shape (single)
 *
 * Delete is irreversible:
 *   1. Stops running activity owned by the session through the workspace registry.
 *   2. Removes the id from archived / pinned sets and detaches it from every
 *      workspace record.
 *   3. Deletes <DSH_HOME>/sessions/<cwd-folder>/<sessionId>/ and its projection
 *      cache from disk (no trash copy).
 *   4. Optionally (deleteWorkingFolders) deletes each session's cwd folder and
 *      everything inside it — ONLY when that folder is no longer used by any
 *      remaining session or registered workspace. Shared folders are skipped
 *      and reported in skippedFolders. Drive roots, home, DSH_HOME and their
 *      ancestors are always refused.
 *
 * Same-origin only, rides the already authenticated web GUI session.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

export const ROUTE = '/dsh-session-delete/api'
const MAX_BODY = 512 * 1024
const MAX_BATCH = 500
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

export function dshHome() {
  return process.env.DSH_HOME ? path.resolve(process.env.DSH_HOME) : path.join(os.homedir(), '.dsh')
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = ''
    let size = 0
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      size += Buffer.byteLength(chunk)
      if (size > MAX_BODY) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      raw += chunk
    })
    req.on('end', () => {
      if (!raw.trim()) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

/** Resolve symlinks / junctions so the same physical folder has one identity. */
function canonPath(p) {
  if (!p) return ''
  const resolved = path.resolve(p)
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved)
  } catch {
    return resolved
  }
}

function normKey(p) {
  if (!p) return ''
  let v = canonPath(p)
  if (process.platform === 'win32') v = v.toLowerCase()
  return v.replace(/[\\/]+$/, '')
}

/* ── session log helpers ─────────────────────────────────────────────── */

function readHeaderFast(logPath) {
  let fd
  try {
    fd = fs.openSync(logPath, 'r')
    const buf = Buffer.alloc(64 * 1024)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    if (n <= 0) return null
    const view = buf.subarray(0, n)
    const second = view.indexOf(ZSTD_MAGIC, 4)
    const first = second === -1 ? view : view.subarray(0, second)
    const text = zlib.zstdDecompressSync(first).toString('utf8')
    const line = text.split(/\r?\n/).find((l) => l.trim() !== '')
    return JSON.parse(line)
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

function readTitleFromLog(logPath) {
  try {
    const buf = fs.readFileSync(logPath)
    let offs = []
    let i = buf.indexOf(ZSTD_MAGIC)
    while (i !== -1) {
      offs.push(i)
      i = buf.indexOf(ZSTD_MAGIC, i + 1)
    }
    let title = null
    for (let k = 0; k < offs.length; k++) {
      let text
      try {
        text = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1] ?? buf.length)).toString('utf8')
      } catch {
        continue
      }
      for (const line of text.split(/\r?\n/)) {
        if (line.indexOf('"session/title"') === -1 && line.indexOf('"title"') === -1) continue
        try {
          const ev = JSON.parse(line)
          if (ev.type === 'session/title' && ev.data && typeof ev.data.title === 'string') title = ev.data.title
          else if (ev.type === 'session/title' && typeof ev.title === 'string') title = ev.title
        } catch {
          /* ignore */
        }
      }
    }
    return title
  } catch {
    return null
  }
}

/** True when the log contains a real user message (not time/model synthetic notes). */
export function sessionHasUserMessage(logPath) {
  let buf
  try {
    buf = fs.readFileSync(logPath)
  } catch {
    return false
  }
  let offs = []
  let i = buf.indexOf(ZSTD_MAGIC)
  while (i !== -1) {
    offs.push(i)
    i = buf.indexOf(ZSTD_MAGIC, i + 1)
  }
  for (let k = 0; k < offs.length; k++) {
    let text
    try {
      text = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1] ?? buf.length)).toString('utf8')
    } catch {
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      if (line.indexOf('"user/message"') === -1) continue
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      if (ev.type !== 'user/message') continue
      const content = ev.data?.content
      if (!Array.isArray(content)) continue
      for (const part of content) {
        if (!part || typeof part !== 'object') continue
        if (part.type !== 'text') return true
        const txt = typeof part.text === 'string' ? part.text : ''
        if (!txt.trim()) continue
        if (txt.startsWith('Time sampled while preparing')) continue
        if (txt.includes('<system-reminder>')) continue
        if (txt.startsWith('[model changed')) continue
        return true
      }
    }
  }
  return false
}

/** Enumerate every stored session under <DSH_HOME>/sessions. */
export function scanSessions(home) {
  const root = path.join(home, 'sessions')
  const out = []
  if (!fs.existsSync(root)) return out
  for (const folder of fs.readdirSync(root)) {
    const folderPath = path.join(root, folder)
    let stat
    try {
      stat = fs.statSync(folderPath)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    let ids
    try {
      ids = fs.readdirSync(folderPath)
    } catch {
      continue
    }
    for (const id of ids) {
      const sessionDir = path.join(folderPath, id)
      let sstat
      try {
        sstat = fs.statSync(sessionDir)
      } catch {
        continue
      }
      if (!sstat.isDirectory()) continue
      const logPath = path.join(sessionDir, 'session.v4.jsonl.zstd')
      const hasLog = fs.existsSync(logPath)
      if (!hasLog && !fs.existsSync(path.join(sessionDir, 'session.jsonl.zstd'))) continue
      const header = hasLog ? readHeaderFast(logPath) : null
      out.push({
        id,
        dir: sessionDir,
        folder,
        logPath: hasLog ? logPath : null,
        headerId: header && typeof header.id === 'string' ? header.id : null,
        cwd: header && typeof header.cwd === 'string' ? header.cwd : null,
        createdAt: header && typeof header.createdAt === 'number' ? header.createdAt : Math.round(sstat.mtimeMs),
        updatedAt: Math.round(sstat.mtimeMs),
      })
    }
  }
  return out
}

/* ── attachment / cache cleanup ────────────────────────────────────── */

function collectAttachmentRefsFromBuffer(buf, out = new Set()) {
  if (!buf || buf.length === 0) return out
  const magic = ZSTD_MAGIC
  let offs = []
  let i = buf.indexOf(magic)
  while (i !== -1) {
    offs.push(i)
    i = buf.indexOf(magic, i + 1)
  }
  if (offs.length === 0) offs = [0]
  for (let k = 0; k < offs.length; k++) {
    let text
    try {
      text = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1] ?? buf.length)).toString('utf8')
    } catch {
      continue
    }
    const re = /sha256:([0-9a-f]{64})/g
    let m
    while ((m = re.exec(text)) !== null) out.add(m[1])
  }
  return out
}

function collectSelectedAttachmentData(logPath, refsOut, metaMap) {
  let buf
  try {
    buf = fs.readFileSync(logPath)
  } catch {
    return
  }
  const magic = ZSTD_MAGIC
  let offs = []
  let i = buf.indexOf(magic)
  while (i !== -1) {
    offs.push(i)
    i = buf.indexOf(magic, i + 1)
  }
  if (offs.length === 0) return
  function walk(v) {
    if (!v || typeof v !== 'object') return
    if (Array.isArray(v)) {
      for (const item of v) walk(item)
      return
    }
    if (typeof v.attachmentId === 'string') {
      const m = /^sha256:([0-9a-f]{64})$/.exec(v.attachmentId)
      if (m) {
        const hash = m[1]
        const cur = metaMap.get(hash) || {}
        for (const field of ['name', 'mediaType', 'width', 'height', 'bytes']) {
          if (v[field] !== undefined && v[field] !== null) cur[field] = v[field]
        }
        metaMap.set(hash, cur)
      }
    }
    for (const key of Object.keys(v)) {
      const child = v[key]
      if (child && typeof child === 'object') walk(child)
    }
  }
  for (let k = 0; k < offs.length; k++) {
    let text
    try {
      text = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1] ?? buf.length)).toString('utf8')
    } catch {
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      if (line.indexOf('sha256:') === -1) continue
      const re = /sha256:([0-9a-f]{64})/g
      let m
      while ((m = re.exec(line)) !== null) refsOut.add(m[1])
      if (line.indexOf('attachmentId') === -1) continue
      let ev
      try {
        ev = JSON.parse(line)
      } catch {
        continue
      }
      walk(ev)
    }
  }
}

function collectAttachmentRefsFromFile(filePath, out = new Set()) {
  try {
    return collectAttachmentRefsFromBuffer(fs.readFileSync(filePath), out)
  } catch {
    return out
  }
}

function attachmentObjectPath(home, hash) {
  return path.join(home, 'attachments', 'v1', 'objects', hash.slice(0, 2), hash)
}

/**
 * Remove attachment blobs that were referenced by deleted sessions and are no
 * longer referenced by any remaining session log / projection cache. Also
 * drops the regenerable request-image cache (safe: variants are rebuilt on
 * demand from durable attachments).
 */
function cleanupOrphanAttachments(ctx, home, candidateHashes) {
  const result = { objects: 0, bytes: 0, clearedRequestImageCache: false }
  if (!candidateHashes || candidateHashes.size === 0) return result

  const stillReferenced = new Set()
  // 1. Remaining session logs.
  const sessionsRoot = path.join(home, 'sessions')
  if (fs.existsSync(sessionsRoot)) {
    for (const folder of fs.readdirSync(sessionsRoot)) {
      const folderPath = path.join(sessionsRoot, folder)
      let stat
      try {
        stat = fs.statSync(folderPath)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      let ids
      try {
        ids = fs.readdirSync(folderPath)
      } catch {
        continue
      }
      for (const id of ids) {
        const logPath = path.join(folderPath, id, 'session.v4.jsonl.zstd')
        if (fs.existsSync(logPath)) collectAttachmentRefsFromFile(logPath, stillReferenced)
      }
    }
  }
  // 2. Remaining projection caches (may hold draft / inbox references).
  const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  if (fs.existsSync(pcDir)) {
    for (const file of fs.readdirSync(pcDir)) {
      if (!file.endsWith('.json')) continue
      try {
        const text = fs.readFileSync(path.join(pcDir, file), 'utf8')
        const re = /sha256:([0-9a-f]{64})/g
        let m
        while ((m = re.exec(text)) !== null) stillReferenced.add(m[1])
      } catch {
        /* ignore */
      }
    }
  }

  for (const hash of candidateHashes) {
    if (stillReferenced.has(hash)) continue
    const obj = attachmentObjectPath(home, hash)
    try {
      if (!fs.existsSync(obj)) continue
      const size = fs.statSync(obj).size
      fs.rmSync(obj, { force: true })
      result.objects += 1
      result.bytes += size
      try {
        const dir = path.dirname(obj)
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
      } catch {
        /* ignore */
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-delete: attachment cleanup failed: ${String(error)}`)
    }
  }

  // 3. Derived request-image cache variants: safe to clear entirely.
  const reqCache = path.join(home, 'cache', 'attachments', 'request-images')
  if (fs.existsSync(reqCache)) {
    try {
      fs.rmSync(reqCache, { recursive: true, force: true })
      result.clearedRequestImageCache = true
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-delete: request-image cache cleanup failed: ${String(error)}`)
    }
  }
  return result
}

/* ── folder safety ───────────────────────────────────────────────────── */

function protectedReason(cwd, home) {
  if (!cwd) return '会话没有记录工作目录'
  if (!path.isAbsolute(cwd)) return '工作目录不是绝对路径'
  const key = normKey(cwd)
  if (key.length <= 3) return '是磁盘根目录'
  const forbidden = [home, path.resolve(os.homedir()), process.env.SystemRoot || 'C:\\Windows', process.env.ProgramFiles || 'C:\\Program Files']
    .filter(Boolean)
    .map(normKey)
  if (forbidden.includes(key)) return '是受保护的系统/用户目录'
  // Never delete an ancestor of DSH_HOME / user home / this plugin's own dir.
  const guarded = [home, path.resolve(os.homedir()), path.dirname(process.execPath || '')].filter(Boolean).map(normKey)
  for (const g of guarded) {
    if (g.startsWith(key + path.sep)) return '是受保护的上级目录'
  }
  let real
  try {
    real = fs.realpathSync(cwd)
  } catch {
    return '目录不存在'
  }
  let st
  try {
    st = fs.statSync(real)
  } catch {
    return '目录不存在'
  }
  if (!st.isDirectory()) return '不是目录'
  // Refuse file-system root or shallow protected directory such as F:\deepseek-harness.
  if (real.length <= 3) return '是磁盘根目录'
  return null
}

/* ── actions ─────────────────────────────────────────────────────────── */

export function listSessions(ctx, home = dshHome()) {
  const sessions = scanSessions(home)
  const registry = ctx.workspaceRegistry
  const membership = new Map()
  const workspaces = []
  let defaultWorkspaceId = null
  const orderMap = new Map()
  try {
    const regFile = JSON.parse(fs.readFileSync(path.join(home, 'storages', 'workspace.json'), 'utf8'))
    defaultWorkspaceId = regFile?.global?.defaultWorkspaceId ?? null
    const ids = regFile?.global?.workspaceIds || []
    ids.forEach((id, index) => orderMap.set(id, index))
  } catch {
    /* ignore unreadable registry */
  }
  if (registry && typeof registry.list === 'function') {
    let fallbackOrder = 0
    for (const entity of registry.list()) {
      let wsSessions = []
      try {
        wsSessions = entity.sessionIds || []
      } catch {
        wsSessions = []
      }
      const order = orderMap.has(entity.id) ? orderMap.get(entity.id) : fallbackOrder
      fallbackOrder += 1
      workspaces.push({ id: entity.id, path: entity.path, title: entity.title, sessionIds: wsSessions, order })
      for (const sid of wsSessions) {
        if (!membership.has(sid)) {
          membership.set(sid, {
            workspaceId: entity.id,
            workspaceTitle: entity.title,
            workspacePath: entity.path,
            workspaceOrder: order,
            isDefaultWorkspace: entity.id === defaultWorkspaceId,
          })
        }
      }
    }
  }
  const cwdCounts = new Map()
  for (const s of sessions) {
    if (!s.cwd) continue
    const k = normKey(s.cwd)
    cwdCounts.set(k, (cwdCounts.get(k) || 0) + 1)
  }
  const projDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  const items = sessions.map((s) => {
    let title = null
    const pc = path.join(projDir, `${s.id}.json`)
    if (fs.existsSync(pc)) {
      try {
        const rec = JSON.parse(fs.readFileSync(pc, 'utf8'))
        const val = rec?.record?.rows?.title?.val
        if (typeof val === 'string' && val.trim() !== '') title = val
        else if (val && typeof val === 'object' && typeof val.title === 'string') title = val.title
        if (!s.cwd && rec?.record?.identity?.cwd) s.cwd = rec.record.identity.cwd
      } catch {
        /* ignore cache */
      }
    }
    if (!title && s.logPath) title = readTitleFromLog(s.logPath)
    const legacy = !/^session-/.test(s.id)
    let hasUser = !!title
    if (!hasUser && s.logPath) hasUser = sessionHasUserMessage(s.logPath)
    const blank = !hasUser
    const sidebarVisible = !blank && !legacy
    const sharedCwdCount = s.cwd ? cwdCounts.get(normKey(s.cwd)) || 1 : 0
    const folderExists = !!s.cwd && fs.existsSync(s.cwd)
    const blocked = protectedReason(s.cwd, home)
    const ws = membership.get(s.id) || null
    return {
      id: s.id,
      title: title || '未命名会话',
      cwd: s.cwd,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      workspaceId: ws ? ws.workspaceId : null,
      workspaceTitle: ws ? ws.workspaceTitle : null,
      workspacePath: ws ? ws.workspacePath : null,
      workspaceOrder: ws ? ws.workspaceOrder : null,
      isDefaultWorkspace: ws ? !!ws.isDefaultWorkspace : false,
      blank,
      legacy,
      sidebarVisible,
      sharedCwdCount,
      folderExists,
      folderBlockedReason: blocked || (sharedCwdCount > 1 ? `与其他 ${sharedCwdCount - 1} 个会话共享此目录` : null),
    }
  })
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return { sessions: items }
}

/**
 * Permanently delete one session's record + cache (no backup).
 * Returns the cwd that was recorded before deletion.
 */
async function deleteOneSession(ctx, sessionId, home) {
  const registry = ctx.workspaceRegistry

  // 1. Stop running work only (membership is untouched until files are gone).
  if (registry) {
    try {
      if (typeof registry.stopSessionActivity === 'function') await registry.stopSessionActivity(sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-delete: stop activity failed: ${String(error)}`)
    }
  }

  // 2. Locate + validate every on-disk directory for this session ID first.
  const removed = []
  let cwd = null
  const attachmentRefs = new Set()
  const sessionsRoot = path.join(home, 'sessions')
  const targets = []
  if (fs.existsSync(sessionsRoot)) {
    for (const folder of fs.readdirSync(sessionsRoot)) {
      const folderPath = path.join(sessionsRoot, folder)
      let stat
      try {
        stat = fs.statSync(folderPath)
      } catch {
        continue
      }
      if (!stat.isDirectory()) continue
      const sessionDir = path.join(folderPath, sessionId)
      if (!fs.existsSync(sessionDir)) continue
      if (path.basename(sessionDir) !== sessionId) {
        throw new Error(`会话 ID 校验失败：目录名 ${path.basename(sessionDir)} 与目标 ${sessionId} 不一致，已跳过未删除`)
      }
      const logPath = path.join(sessionDir, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(logPath)) {
        throw new Error(`会话 ID 校验失败：${sessionId} 目录缺少 session.v4.jsonl.zstd，已跳过未删除`)
      }
      const h = readHeaderFast(logPath)
      if (!h || h.id !== sessionId) {
        throw new Error(
          `会话 ID 校验失败：${sessionId} 的会话头 id=${JSON.stringify(h && h.id !== undefined ? h.id : null)} 与目标不一致，已跳过未删除`,
        )
      }
      targets.push({ sessionDir, logPath, cwd: typeof h.cwd === 'string' ? h.cwd : null })
    }
  }

  // 3. Delete the session directory(s) BEFORE touching workspace membership.
  //    If removal fails (e.g. the session is currently open and its log is
  //    locked), throw here so the session stays in its workspace instead of
  //    drifting into 未分组.
  for (const target of targets) {
    if (target.cwd) cwd = target.cwd
    collectAttachmentRefsFromFile(target.logPath, attachmentRefs)
    try {
      fs.rmSync(target.sessionDir, { recursive: true, force: true })
    } catch (error) {
      throw new Error(
        `删除会话文件失败（${target.sessionDir} 可能被占用，请切换到其他会话后重试）：${error?.message ?? String(error)}`,
      )
    }
    removed.push(target.sessionDir)
  }

  // 4. Projection cache.
  const pc = path.join(home, 'storages', 'session_projcache', 'sessions', `${sessionId}.json`)
  if (fs.existsSync(pc)) {
    if (!cwd) {
      try {
        const rec = JSON.parse(fs.readFileSync(pc, 'utf8'))
        if (rec?.record?.identity?.cwd) cwd = rec.record.identity.cwd
      } catch {
        /* ignore */
      }
    }
    try {
      fs.rmSync(pc, { force: true })
    } catch (error) {
      throw new Error(`删除会话缓存失败（${pc}）：${error?.message ?? String(error)}`)
    }
    removed.push(pc)
  }

  if (removed.length === 0) throw new Error(`未找到会话 ${sessionId} 的本地记录`)

  // 5. Only after files are gone: drop registry archive / pin / workspace
  //    membership so the deleted session never remains visible under 未分组.
  if (registry) {
    try {
      if (typeof registry.unarchiveSession === 'function') await registry.unarchiveSession(sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-delete: unarchive failed: ${String(error)}`)
    }
    try {
      if (typeof registry.unpinSession === 'function') await registry.unpinSession(sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`dsh-session-delete: unpin failed: ${String(error)}`)
    }
    if (typeof registry.list === 'function') {
      for (const entity of registry.list()) {
        try {
          if (entity.sessionIds.includes(sessionId)) await entity.detachSession(sessionId)
        } catch (error) {
          ctx.logger?.warn?.(`dsh-session-delete: detach from ${entity.id} failed: ${String(error)}`)
        }
      }
    }
  }

  return { removed, cwd, attachmentRefs }
}

function dirStats(dir) {
  let files = 0
  let bytes = 0
  try {
    const stack = [dir]
    while (stack.length) {
      const cur = stack.pop()
      let entries
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true })
      } catch {
        continue
      }
      for (const ent of entries) {
        const p = path.join(cur, ent.name)
        if (ent.isDirectory()) stack.push(p)
        else {
          files += 1
          try {
            bytes += fs.statSync(p).size
          } catch {
            /* ignore */
          }
        }
      }
    }
  } catch {
    /* ignore */
  }
  return { files, bytes }
}

/**
 * Dry-run: list exactly which sessions, attachments and folders a delete would
 * remove / keep, without touching anything. Used by the client confirm modal.
 */
export function previewSessions(ctx, opts, home = dshHome()) {
  const rawIds = Array.isArray(opts?.sessionIds) ? opts.sessionIds : opts?.sessionId ? [opts.sessionId] : []
  const sessionIds = [...new Set(rawIds)]
  if (sessionIds.length === 0) throw new Error('没有指定要删除的会话')
  if (sessionIds.length > MAX_BATCH) throw new Error(`一次最多删除 ${MAX_BATCH} 个会话`)
  for (const id of sessionIds) {
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) throw new Error(`invalid sessionId: ${String(id)}`)
  }
  const deleteWorkingFolders = opts?.deleteWorkingFolders === true
  const selectedSet = new Set(sessionIds)
  const registry = ctx.workspaceRegistry

  const all = scanSessions(home)
  const byId = new Map(all.map((s) => [s.id, s]))
  const listing = listSessions(ctx, home).sessions
  const infoById = new Map(listing.map((i) => [i.id, i]))

  const sessions = sessionIds.map((id) => {
    const info = infoById.get(id)
    const saved = byId.get(id)
    const verified = !!saved && saved.headerId === id
    let verifyError = null
    if (!saved) verifyError = '未找到本地会话目录'
    else if (!verified) verifyError = `会话头 id=${JSON.stringify(saved.headerId)} 与目标不一致`
    if (info) return { ...info, found: true, verified, verifyError }
    return {
      id,
      title: saved ? readTitleFromLog(saved.logPath || '') || '未命名会话' : '未找到该会话记录',
      cwd: saved && saved.cwd ? saved.cwd : null,
      workspaceTitle: null,
      sharedCwdCount: 0,
      found: !!saved,
      verified,
      verifyError,
    }
  })

  // Attachment references + display metadata of the sessions to delete
  // (only ID-verified logs).
  const selectedRefs = new Set()
  const selectedMeta = new Map()
  for (const id of sessionIds) {
    const saved = byId.get(id)
    if (saved && saved.headerId === id && saved.logPath) {
      collectSelectedAttachmentData(saved.logPath, selectedRefs, selectedMeta)
    }
  }

  // References that survive in remaining session logs / projection caches.
  const remainingRefs = new Set()
  for (const s of all) {
    if (selectedSet.has(s.id)) continue
    if (s.logPath) collectAttachmentRefsFromFile(s.logPath, remainingRefs)
  }
  const pcDir = path.join(home, 'storages', 'session_projcache', 'sessions')
  if (fs.existsSync(pcDir)) {
    for (const file of fs.readdirSync(pcDir)) {
      if (!file.endsWith('.json')) continue
      if (selectedSet.has(file.replace(/\.json$/, ''))) continue
      try {
        const text = fs.readFileSync(path.join(pcDir, file), 'utf8')
        const re = /sha256:([0-9a-f]{64})/g
        let m
        while ((m = re.exec(text)) !== null) remainingRefs.add(m[1])
      } catch {
        /* ignore */
      }
    }
  }

  const toDelete = []
  let sharedCount = 0
  let sharedBytes = 0
  let missingCount = 0
  for (const hash of selectedRefs) {
    const obj = attachmentObjectPath(home, hash)
    let size = 0
    let exists = false
    try {
      if (fs.existsSync(obj)) {
        size = fs.statSync(obj).size
        exists = true
      }
    } catch {
      exists = false
    }
    if (remainingRefs.has(hash)) {
      sharedCount += 1
      sharedBytes += size
    } else if (exists) {
      const meta = selectedMeta.get(hash) || {}
      toDelete.push({
        hash,
        size,
        name: typeof meta.name === 'string' ? meta.name : null,
        mediaType: typeof meta.mediaType === 'string' ? meta.mediaType : null,
        width: typeof meta.width === 'number' ? meta.width : null,
        height: typeof meta.height === 'number' ? meta.height : null,
      })
    } else {
      missingCount += 1
    }
  }
  toDelete.sort((a, b) => b.size - a.size)

  // Working-folder plan.
  const folderWillDelete = []
  const folderSkipped = []
  if (deleteWorkingFolders) {
    const cwdMap = new Map()
    for (const s of sessions) {
      if (!s.cwd) continue
      const key = normKey(s.cwd)
      if (!cwdMap.has(key)) cwdMap.set(key, { raw: s.cwd, target: canonPath(s.cwd), sessionIds: [] })
      cwdMap.get(key).sessionIds.push(s.id)
    }
    const remainingCwds = new Set(
      all
        .filter((s) => !selectedSet.has(s.id) && s.cwd)
        .map((s) => normKey(s.cwd)),
    )
    for (const [key, cand] of cwdMap) {
      const target = cand.target
      const reason = protectedReason(target, home)
      if (reason) {
        folderSkipped.push({ path: target, reason })
        continue
      }
      if (remainingCwds.has(key)) {
        folderSkipped.push({ path: target, reason: '仍有其他会话使用此目录，将保留' })
        continue
      }
      let blocking = null
      if (registry && typeof registry.list === 'function') {
        for (const entity of registry.list()) {
          if (normKey(entity.path) !== key) continue
          let remainingIds = []
          try {
            remainingIds = (entity.sessionIds || []).filter((id) => !selectedSet.has(id))
          } catch {
            remainingIds = []
          }
          if (remainingIds.length > 0) {
            blocking = entity
            break
          }
        }
      }
      if (blocking) {
        folderSkipped.push({ path: target, reason: `工作区「${blocking.title || blocking.path}」仍有其他会话，将保留` })
        continue
      }
      folderWillDelete.push({ path: target, sessionIds: cand.sessionIds })
    }
  }

  const reqCache = path.join(home, 'cache', 'attachments', 'request-images')
  const reqStats = dirStats(reqCache)
  const reqExists = fs.existsSync(reqCache)

  return {
    sessionIds,
    sessions,
    verifiedCount: sessions.filter((s) => s.verified).length,
    failedVerifyCount: sessions.filter((s) => !s.verified).length,
    attachments: {
      toDelete,
      toDeleteCount: toDelete.length,
      toDeleteBytes: toDelete.reduce((sum, item) => sum + item.size, 0),
      sharedCount,
      sharedBytes,
      missingCount,
    },
    folders: { willDelete: folderWillDelete, skipped: folderSkipped },
    requestImageCache: { path: reqCache, exists: reqExists, files: reqStats.files, bytes: reqStats.bytes, willClear: reqExists },
    deleteWorkingFolders,
  }
}

export async function deleteSessions(ctx, opts, home = dshHome()) {  const rawIds = Array.isArray(opts?.sessionIds) ? opts.sessionIds : opts?.sessionId ? [opts.sessionId] : []
  const sessionIds = [...new Set(rawIds)]
  if (sessionIds.length === 0) throw new Error('没有指定要删除的会话')
  if (sessionIds.length > MAX_BATCH) throw new Error(`一次最多删除 ${MAX_BATCH} 个会话`)
  for (const id of sessionIds) {
    if (typeof id !== 'string' || !SESSION_ID_RE.test(id)) throw new Error(`invalid sessionId: ${String(id)}`)
  }
  const deleteWorkingFolders = opts?.deleteWorkingFolders === true

  const deleted = []
  const failed = []
  const allAttachmentRefs = new Set()
  const cwdCandidates = new Map() // normKey -> { raw, sessionIds: [] }
  for (const id of sessionIds) {
    try {
      const r = await deleteOneSession(ctx, id, home)
      deleted.push(id)
      for (const hash of r.attachmentRefs || []) allAttachmentRefs.add(hash)
      if (r.cwd) {
        const k = normKey(r.cwd)
        if (!cwdCandidates.has(k)) cwdCandidates.set(k, { raw: r.cwd, target: canonPath(r.cwd), sessionIds: [] })
        cwdCandidates.get(k).sessionIds.push(id)
      }
    } catch (error) {
      failed.push({ sessionId: id, error: error?.message ?? String(error) })
    }
  }

  const removedFolders = []
  const skippedFolders = []
  if (deleteWorkingFolders && cwdCandidates.size > 0) {
    const remaining = scanSessions(home)
    const remainingCwds = new Set(remaining.map((s) => (s.cwd ? normKey(s.cwd) : '')).filter(Boolean))
    const registry = ctx.workspaceRegistry
    for (const [key, cand] of cwdCandidates) {
      const target = cand.target || canonPath(cand.raw)
      const reason = protectedReason(target, home)
      if (reason) {
        skippedFolders.push({ path: target, reason })
        continue
      }
      if (remainingCwds.has(key)) {
        skippedFolders.push({ path: target, reason: '仍有其他会话使用此目录，未删除' })
        continue
      }
      // Registered workspaces that point at the same folder and still own sessions.
      let blockingWorkspace = null
      let removableWorkspaces = []
      if (registry && typeof registry.list === 'function') {
        for (const entity of registry.list()) {
          if (normKey(entity.path) !== key) continue
          let ids = []
          try {
            ids = entity.sessionIds || []
          } catch {
            ids = []
          }
          if (ids.length > 0) blockingWorkspace = entity
          else removableWorkspaces.push(entity)
        }
      }
      if (blockingWorkspace) {
        skippedFolders.push({ path: target, reason: `工作区「${blockingWorkspace.title || blockingWorkspace.path}」仍有其他会话，未删除` })
        continue
      }
      try {
        fs.rmSync(target, { recursive: true, force: true })
        removedFolders.push(target)
        for (const ws of removableWorkspaces) {
          try {
            if (registry && typeof registry.delete === 'function') await registry.delete(ws.id)
          } catch (error) {
            ctx.logger?.warn?.(`dsh-session-delete: workspace delete failed: ${String(error)}`)
          }
        }
      } catch (error) {
        skippedFolders.push({ path: target, reason: `删除目录失败：${error?.message ?? String(error)}` })
      }
    }
  }

  const attachmentCleanup = cleanupOrphanAttachments(ctx, home, allAttachmentRefs)

  return {
    deleted,
    failed,
    removedFolders,
    skippedFolders,
    removedAttachments: attachmentCleanup.objects,
    removedAttachmentBytes: attachmentCleanup.bytes,
    clearedRequestImageCache: attachmentCleanup.clearedRequestImageCache,
  }
}

export default {
  name: 'dsh-session-delete',
  inject: [],
  apply(ctx) {
    ctx.inject(['webServer', 'workspaceRegistry'], (child) => {
      child.effect(
        () =>
          child.webServer.register({
            kind: 'exact',
            path: ROUTE,
            handler: async (req, res) => {
              const send = (status, payload) => {
                res.writeHead(status, {
                  'Content-Type': 'application/json; charset=utf-8',
                  'Cache-Control': 'no-store',
                })
                res.end(JSON.stringify(payload))
              }
              const origin = req.headers?.origin
              if (typeof origin === 'string' && origin !== '') {
                let sameOrigin = false
                try {
                  sameOrigin = new URL(origin).host === req.headers.host
                } catch {
                  sameOrigin = false
                }
                if (!sameOrigin) {
                  send(403, { ok: false, error: 'cross-origin request refused' })
                  return
                }
              }
              if (req.method === 'GET') {
                send(200, { ok: true, service: 'dsh-session-delete', route: ROUTE })
                return
              }
              if (req.method !== 'POST') {
                send(405, { ok: false, error: 'method not allowed' })
                return
              }
              let body
              try {
                body = await readBody(req)
              } catch (error) {
                send(400, { ok: false, error: error?.message ?? String(error) })
                return
              }
              const action = body?.action || 'delete'
              try {
                if (action === 'list') {
                  const home = dshHome()
                  send(200, { ok: true, ...listSessions(child, home), dshHome: home })
                  return
                }
                if (action === 'preview') {
                  const result = previewSessions(child, body, dshHome())
                  send(200, { ok: true, ...result })
                  return
                }
                if (action === 'delete') {
                  const result = await deleteSessions(child, body, dshHome())
                  send(200, { ok: true, ...result })
                  return
                }
                send(400, { ok: false, error: `unknown action: ${String(action)}` })
              } catch (error) {
                send(200, { ok: false, error: error?.message ?? String(error) })
              }
            },
          }),
        'dsh-session-delete: http api',
      )
    })
  },
}
