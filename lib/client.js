/**
 * dsh-session-delete — Web client half (module-loader bundle).
 *
 * Adds to the Session context menu:
 *   1. 批量删除会话…  → a modal with checkbox multi-select (search / select all),
 *      optional "also delete working folders" switch and a two-step confirm.
 *   2. 永久删除会话   → single-session irreversible delete.
 *
 * Host API: POST /dsh-session-delete/api
 *   { action: 'list' }
 *   { action: 'delete', sessionIds, deleteWorkingFolders }
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory(require) {
    var API = '/dsh-session-delete/api'
    var OVERLAY_ID = 'dsd-batch-overlay'

    function post(body) {
      return fetch(API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then(function (response) {
        return response
          .json()
          .catch(function () {
            return null
          })
          .then(function (data) {
            if (!response.ok || !data || data.ok !== true) {
              throw new Error((data && data.error) || 'HTTP ' + response.status)
            }
            return data
          })
      })
    }

    function el(tag, style, text) {
      var node = document.createElement(tag)
      if (style) node.style.cssText = style
      if (text !== undefined) node.textContent = text
      return node
    }

    function fmtTime(ms) {
      if (!ms) return ''
      try {
        var d = new Date(ms)
        var pad = function (n) {
          return n < 10 ? '0' + n : '' + n
        }
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
      } catch (e) {
        return ''
      }
    }

    function fmtBytes(n) {
      var v = Number(n) || 0
      if (v < 1024) return v + ' B'
      if (v < 1048576) return (Math.round((v / 1024) * 10) / 10) + ' KB'
      return (Math.round((v / 1048576) * 100) / 100) + ' MB'
    }

    function listClientLocalKeys(ids) {
      var out = []
      try {
        if (!ids || ids.length === 0) return out
        for (var i = 0; i < localStorage.length; i++) {
          var key = localStorage.key(i)
          if (!key) continue
          for (var j = 0; j < ids.length; j++) {
            if (key.indexOf(ids[j]) !== -1) {
              out.push(key)
              break
            }
          }
        }
      } catch (error) {
        /* ignore */
      }
      return out
    }

    /**
     * Full pre-delete confirmation: lists every session, attachment blob, work
     * folder and cache that will be removed (plus what is kept and why).
     */
    function showPreviewModal(loader, sessionIds) {
      return new Promise(function (resolve) {
        var existing = document.getElementById('dsd-preview-overlay')
        if (existing) existing.remove()

        var overlay = el(
          'div',
          'position:fixed;inset:0;z-index:2147483100;display:flex;align-items:center;justify-content:center;' +
            'background:rgba(0,0,0,.48);font-family:inherit',
        )
        overlay.id = 'dsd-preview-overlay'
        overlay.setAttribute('role', 'dialog')
        overlay.setAttribute('aria-modal', 'true')

        var card = el(
          'div',
          'width:min(680px,calc(100vw - 32px));max-height:88vh;display:flex;flex-direction:column;border-radius:14px;' +
            'padding:20px 20px 16px;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1,#fff);' +
            'color:var(--dsw-alias-label-primary,#1f2328);box-shadow:0 18px 60px rgba(0,0,0,.35)',
        )
        var heading = el('div', 'font-size:16px;font-weight:600;margin-bottom:4px', '确认永久删除会话')
        var sub = el(
          'div',
          'font-size:12.5px;line-height:1.55;margin-bottom:10px;color:var(--dsw-alias-label-secondary,#6b7280)',
          '正在读取将删除的会话与文件清单（此步骤不会删除任何内容）…',
        )
        var body = el(
          'div',
          'flex:1;min-height:150px;max-height:60vh;overflow:auto;font-size:12.5px;line-height:1.65;' +
            'border:1px solid var(--dsw-alias-border-l2,#e3e6ea);border-radius:10px;padding:10px 12px;word-break:break-word',
        )
        body.appendChild(
          el('div', 'padding:36px 0;text-align:center;color:var(--dsw-alias-label-secondary,#8a919c)', '正在读取清单…'),
        )
        card.appendChild(heading)
        card.appendChild(sub)
        card.appendChild(body)

        var actions = el('div', 'display:flex;justify-content:flex-end;gap:8px;margin-top:14px')
        var cancel = el(
          'button',
          'height:32px;padding:0 14px;border-radius:8px;font-size:13px;cursor:pointer;' +
            'border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:transparent;color:inherit',
          '取消，返回修改',
        )
        cancel.type = 'button'
        var ok = el(
          'button',
          'height:32px;padding:0 16px;border-radius:8px;font-size:13px;font-weight:600;cursor:not-allowed;' +
            'border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:transparent;color:var(--dsw-alias-label-secondary,#9aa1ab)',
          '确认永久删除',
        )
        ok.type = 'button'
        ok.disabled = true
        actions.appendChild(cancel)
        actions.appendChild(ok)
        card.appendChild(actions)
        overlay.appendChild(card)

        var settled = false
        function finish(value) {
          if (settled) return
          settled = true
          document.removeEventListener('keydown', onKey, true)
          overlay.remove()
          resolve(value)
        }
        function onKey(event) {
          if (event.key === 'Escape') {
            event.preventDefault()
            finish(false)
          }
        }
        cancel.addEventListener('click', function () {
          finish(false)
        })
        ok.addEventListener('click', function () {
          if (ok.disabled) return
          finish(true)
        })
        overlay.addEventListener('click', function (event) {
          if (event.target === overlay) finish(false)
        })
        document.addEventListener('keydown', onKey, true)
        document.body.appendChild(overlay)
        cancel.focus()

        var attToDelete = []
        var attInfo = {}
        var localKeys = listClientLocalKeys(sessionIds || [])

        function renderPlan(plan) {
          if (settled) return
          var sessions = plan.sessions || []
          var att = plan.attachments || {}
          attToDelete = att.toDelete || []
          attInfo = att
          var folders = plan.folders || { willDelete: [], skipped: [] }
          var willDel = folders.willDelete || []
          var skipped = folders.skipped || []
          var cache = plan.requestImageCache || {}

          heading.textContent = '确认永久删除以下内容（共 ' + sessions.length + ' 个会话）'
          sub.textContent = '以下内容将从磁盘永久删除，不保留备份、不可恢复。展开各项可查看明细：'

          body.innerHTML = ''

          var overview = el(
            'div',
            'font-size:12.5px;line-height:1.6;padding:8px 10px;border-radius:8px;margin-bottom:8px;' +
              'background:rgba(217,45,32,.06);border:1px solid rgba(217,45,32,.2);color:var(--dsw-alias-label-primary,#1f2328)',
          )
          overview.textContent =
            '将删除：会话 ' + sessions.length + ' 个（ID 校验通过 ' + (plan.verifiedCount === undefined ? sessions.length : plan.verifiedCount) + ' 个）' +
            ' · 附件 ' + attToDelete.length + ' 个（' + fmtBytes(att.toDeleteBytes || 0) + '）' +
            ' · 工作文件夹 ' + willDel.length + ' 个' +
            ((att.sharedCount || 0) > 0 ? '；保留共享附件 ' + att.sharedCount + ' 个（' + fmtBytes(att.sharedBytes || 0) + '）' : '') +
            ((plan.failedVerifyCount || 0) > 0 ? '；⚠ 有 ' + plan.failedVerifyCount + ' 个会话 ID 校验异常，删除时将跳过' : '')
          body.appendChild(overview)

          var tools = el('div', 'display:flex;justify-content:flex-end;gap:10px;margin-bottom:2px')
          var expandAll = el('button', 'border:none;background:none;padding:0;font-size:11.5px;color:#2563eb;cursor:pointer', '全部展开')
          var collapseAll = el('button', 'border:none;background:none;padding:0;font-size:11.5px;color:#2563eb;cursor:pointer', '全部收起')
          expandAll.type = 'button'
          collapseAll.type = 'button'
          tools.appendChild(expandAll)
          tools.appendChild(collapseAll)
          body.appendChild(tools)

          var detailsNodes = []
          function addSection(titleText, countText, contentBuilder, openByDefault) {
            var details = document.createElement('details')
            details.style.cssText = 'border-bottom:1px solid var(--dsw-alias-border-l2,#eef0f2);padding:6px 0'
            if (openByDefault) details.open = true
            var summary = document.createElement('summary')
            summary.style.cssText =
              'cursor:pointer;font-weight:600;font-size:13px;outline:none;user-select:none;color:var(--dsw-alias-label-primary,#1f2328)'
            summary.textContent = titleText + (countText ? '（' + countText + '）' : '')
            details.appendChild(summary)
            var content = el('div', 'padding:6px 0 2px 4px;font-size:12.5px;line-height:1.65')
            contentBuilder(content)
            details.appendChild(content)
            body.appendChild(details)
            detailsNodes.push(details)
          }
          function line(container, text, muted) {
            container.appendChild(el('div', muted ? 'color:var(--dsw-alias-label-secondary,#7a828c)' : '', text))
          }

          // ① sessions
          addSection('① 将删除的会话记录', sessions.length + ' 个', function (box) {
            sessions.forEach(function (s) {
              line(box, '· ' + (s.title || '未命名会话') + (s.found === false ? '（未找到本地会话记录）' : ''))
              var idRow = el('div', 'margin:2px 0 2px 12px;display:flex;align-items:flex-start;gap:4px;flex-wrap:wrap')
              idRow.appendChild(el('span', 'font-size:11.5px;color:var(--dsw-alias-label-secondary,#7a828c)', '会话ID：'))
              idRow.appendChild(
                el(
                  'span',
                  'font-size:11px;padding:1px 6px;border-radius:5px;line-height:1.45;word-break:break-all;' +
                    'font-family:ui-monospace,Consolas,monospace;background:rgba(109,40,217,.10);color:#6d28d9',
                  s.id,
                ),
              )
              box.appendChild(idRow)
              if (s.verified === false) {
                line(box, '    ⚠ 校验未通过：' + (s.verifyError || '会话头 ID 与目标不一致') + '（删除时跳过，不会删除）', false)
              } else {
                line(box, '    ✓ 校验通过：目录名与 session.v4.jsonl.zstd 会话头 id 一致', true)
              }
              var hiddenNotes = []
              if (s.blank) hiddenNotes.push('空会话（无消息）')
              if (s.legacy) hiddenNotes.push('旧版 UUID 会话')
              if (hiddenNotes.length > 0) {
                line(box, '    提示：' + hiddenNotes.join(' / ') + ' — 侧栏不显示，删除插件可一并清理', true)
              }
              if (s.cwd) {
                line(
                  box,
                  '    工作目录：' + s.cwd +
                    (s.workspaceTitle ? ' ｜工作区：' + s.workspaceTitle : ' ｜未分组') +
                    (s.sharedCwdCount > 1 ? ' ｜共享目录' : ''),
                  true,
                )
              }
            })
          }, false)

          // ② attachments
          addSection(
            '② 将删除的附件对象',
            attToDelete.length + ' 个，' + fmtBytes(att.toDeleteBytes || 0),
            function (box) {
              if (attToDelete.length === 0) line(box, '无（这些会话没有独占附件）', true)
              attToDelete.forEach(function (a) {
                var name = a.name || '未命名附件'
                var parts = []
                if (a.mediaType) parts.push(a.mediaType)
                if (a.width && a.height) parts.push(a.width + '×' + a.height)
                parts.push(fmtBytes(a.size))
                var shortHash = a.hash.length > 24 ? a.hash.slice(0, 16) + '…' + a.hash.slice(-6) : a.hash
                line(box, '· ' + name + ' ｜ ' + parts.join(' ｜ ') + ' ｜ sha256:' + shortHash, true)
              })
              if ((att.sharedCount || 0) > 0) {
                line(
                  box,
                  '保留：另有 ' + att.sharedCount + ' 个附件（' + fmtBytes(att.sharedBytes || 0) + '）仍被其他会话或缓存引用，不会删除。',
                  true,
                )
              }
              if ((att.missingCount || 0) > 0) line(box, '注：有 ' + att.missingCount + ' 个引用对应的附件对象已不存在。', true)
            },
            false,
          )

          // ③ folders
          addSection(
            '③ 工作文件夹',
            '将删除 ' + willDel.length + ' 个，保留 ' + skipped.length + ' 个',
            function (box) {
              if (!plan.deleteWorkingFolders) {
                line(box, '未勾选「同时删除工作文件夹」：只删除会话记录、附件与缓存，工作文件夹保留。', true)
              } else {
                if (willDel.length === 0) line(box, '无（没有可独占删除的目录）', true)
                willDel.forEach(function (f) {
                  line(box, '将删除：' + f.path + '（含其中全部文件与子目录）', false)
                })
                skipped.forEach(function (f) {
                  line(box, '将保留：' + f.path + '  —— ' + f.reason, true)
                })
              }
            },
            false,
          )

          // ④ derived cache
          addSection(
            '④ 派生图片缓存',
            cache.exists ? '将清空 ' + (cache.files || 0) + ' 个文件，' + fmtBytes(cache.bytes || 0) : '无',
            function (box) {
              if (cache.exists) {
                line(box, '将清空：' + cache.path + '（之后按需重新生成）', true)
              } else {
                line(box, '无', true)
              }
            },
            false,
          )

          // ⑤ client local storage
          addSection('⑤ 前端本地缓存键', localKeys.length + ' 个', function (box) {
            if (localKeys.length === 0) line(box, '无', true)
            else line(box, localKeys.join('、'), true)
          }, false)

          expandAll.addEventListener('click', function () {
            detailsNodes.forEach(function (d) {
              d.open = true
            })
          })
          collapseAll.addEventListener('click', function () {
            detailsNodes.forEach(function (d) {
              d.open = false
            })
          })

          ok.disabled = false
          ok.style.cssText =
            'height:32px;padding:0 16px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;' +
            'border:1px solid #b42318;background:#b42318;color:#fff'
          ok.focus()
        }

        Promise.resolve()
          .then(function () {
            return loader()
          })
          .then(function (plan) {
            renderPlan(plan)
          })
          .catch(function (error) {
            if (settled) return
            body.innerHTML = ''
            body.appendChild(
              el(
                'div',
                'padding:24px 0;text-align:center;color:#d92d20;font-size:13px',
                '读取删除清单失败：' + (error && error.message ? error.message : String(error)),
              ),
            )
            sub.textContent = '读取失败，未执行任何删除。'
          })
      })
    }

    /** Drop browser-local per-session UI state (drafts, sidebar-right, etc.). */
    function purgeClientLocalState(ids) {
      try {
        if (!ids || ids.length === 0) return
        var doomed = []
        for (var i = 0; i < localStorage.length; i++) {
          var key = localStorage.key(i)
          if (!key) continue
          for (var j = 0; j < ids.length; j++) {
            if (key.indexOf(ids[j]) !== -1) {
              doomed.push(key)
              break
            }
          }
        }
        doomed.forEach(function (key) {
          try {
            localStorage.removeItem(key)
          } catch (error) {
            /* ignore */
          }
        })
      } catch (error) {
        /* ignore */
      }
    }

    function closeOverlay() {
      var old = document.getElementById(OVERLAY_ID)
      if (old) old.remove()
    }

    /* ── shared modal shell ─────────────────────────────────────────── */

    function makeShell(titleText, subtitleText) {
      closeOverlay()
      var overlay = el(
        'div',
        'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;' +
          'background:rgba(0,0,0,.42);font-family:inherit',
      )
      overlay.id = OVERLAY_ID
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')

      var card = el(
        'div',
        'width:min(760px,calc(100vw - 32px));max-height:84vh;display:flex;flex-direction:column;border-radius:14px;' +
          'padding:20px 20px 16px;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1,#fff);' +
          'color:var(--dsw-alias-label-primary,#1f2328);box-shadow:0 18px 60px rgba(0,0,0,.3)',
      )
      var heading = el('div', 'font-size:16px;font-weight:600;margin:0 0 6px', titleText)
      var sub = el(
        'div',
        'font-size:13px;line-height:1.6;margin-bottom:12px;color:var(--dsw-alias-label-secondary,#5c6370)',
        subtitleText,
      )
      card.appendChild(heading)
      card.appendChild(sub)
      overlay.appendChild(card)
      overlay.addEventListener('click', function (event) {
        if (event.target === overlay) closeOverlay()
      })
      document.body.appendChild(overlay)
      return { overlay: overlay, card: card, heading: heading, sub: sub }
    }

    /* ── single delete ─────────────────────────────────────────────── */

    function showSingleConfirm(title, cwd, sharedCount) {
      return new Promise(function (resolve) {
        var shell = makeShell(
          '永久删除会话？',
          '“' +
            (title || '未命名会话') +
            '”将从工作区与列表中移除，会话日志与缓存会从磁盘彻底删除，不保留备份，删除后无法恢复。',
        )
        var card = shell.card
        var extra = el(
          'div',
          'font-size:12.5px;line-height:1.65;padding:10px 12px;border-radius:9px;margin-bottom:4px;' +
            'background:rgba(217,45,32,.07);border:1px solid rgba(217,45,32,.25);color:var(--dsw-alias-label-primary,#1f2328);word-break:break-all',
        )
        var folderNote = '对应工作文件夹：' + (cwd || '（无）') + '\n'
        if (!cwd) {
          folderNote += '该会话没有可删除的工作文件夹。'
        } else if (sharedCount > 1) {
          folderNote += '该目录同时被其他 ' + (sharedCount - 1) + ' 个会话使用，删除会话时会保留工作文件夹。'
        } else {
          folderNote += '若该目录不再被任何其他会话或工作区使用，将连同目录及其中内容一并删除。'
        }
        extra.textContent = folderNote
        extra.style.whiteSpace = 'pre-wrap'
        card.appendChild(extra)

        var actions = el('div', 'display:flex;justify-content:flex-end;gap:8px;margin-top:18px')
        var cancel = el(
          'button',
          'height:32px;padding:0 14px;border-radius:8px;font-size:13px;cursor:pointer;' +
            'border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:transparent;color:inherit',
          '取消',
        )
        cancel.type = 'button'
        var ok = el(
          'button',
          'height:32px;padding:0 14px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;' +
            'border:1px solid #d92d20;background:#d92d20;color:#fff',
          '永久删除',
        )
        ok.type = 'button'
        actions.appendChild(cancel)
        actions.appendChild(ok)
        card.appendChild(actions)

        function onKey(event) {
          if (event.key === 'Escape') {
            event.preventDefault()
            finish(false)
          }
        }
        function finish(value) {
          document.removeEventListener('keydown', onKey, true)
          closeOverlay()
          resolve(value)
        }
        cancel.addEventListener('click', function () {
          finish(false)
        })
        ok.addEventListener('click', function () {
          finish(true)
        })
        document.addEventListener('keydown', onKey, true)
        ok.focus()
      })
    }

    async function deleteSingle(target, ctx) {
      var accepted = await showPreviewModal(
        function () {
          return post({ action: 'preview', sessionIds: [target.sessionId], deleteWorkingFolders: true })
        },
        [target.sessionId],
      )
      if (!accepted) return
      await post({ action: 'delete', sessionIds: [target.sessionId], deleteWorkingFolders: true })
      purgeClientLocalState([target.sessionId])
      setTimeout(function () {
        try {
          location.reload()
        } catch (error) {
          /* ignore */
        }
      }, 200)
    }

    /* ── batch delete modal ────────────────────────────────────────── */

    function looksLikeLocalPath(s) {
      return /^[A-Za-z]:[\\/]/.test(s || '')
    }

    function openBatchModal(ctx) {
      var shell = makeShell('批量删除会话', '正在读取会话列表…')
      var card = shell.card
      var state = {
        sessions: [],
        selected: new Set(),
        query: '',
        deleteFolders: false,
        onlyVisible: false,
        armed: false,
        busy: false,
        loaded: false,
        error: null,
      }
      var listWrap = el('div', 'flex:1;min-height:120px;overflow:auto;border:1px solid var(--dsw-alias-border-l2,#e3e6ea);border-radius:10px')
      card.appendChild(listWrap)

      var footer = el('div', 'margin-top:12px')
      card.appendChild(footer)

      function onKey(event) {
        if (event.key === 'Escape') {
          // Let the stacked preview modal handle Escape first.
          if (document.getElementById('dsd-preview-overlay')) return
          event.preventDefault()
          if (!state.busy) closeOverlay()
        }
      }
      document.addEventListener('keydown', onKey, true)
      var originalRemove = shell.overlay.remove.bind(shell.overlay)
      shell.overlay.remove = function () {
        document.removeEventListener('keydown', onKey, true)
        originalRemove()
      }

      function filtered() {
        var flagsReady =
          state.sessions.length > 0 &&
          state.sessions.every(function (s) {
            return typeof s.sidebarVisible === 'boolean'
          })
        var list = state.onlyVisible && flagsReady
          ? state.sessions.filter(function (s) {
              return s.sidebarVisible === true
            })
          : state.sessions
        var q = state.query.trim().toLowerCase()
        if (!q) return list
        return list.filter(function (s) {
          return (
            (s.title || '').toLowerCase().indexOf(q) !== -1 ||
            (s.cwd || '').toLowerCase().indexOf(q) !== -1 ||
            (s.workspaceTitle || '').toLowerCase().indexOf(q) !== -1 ||
            (s.id || '').toLowerCase().indexOf(q) !== -1
          )
        })
      }

      function groupMeta(s) {
        if (!s.workspaceId) return { key: '__ungrouped__', title: '未分组', order: 99999 }
        return {
          key: s.workspaceId,
          title: s.isDefaultWorkspace ? '默认工作区' : (s.workspaceTitle || '工作区'),
          order: s.workspaceOrder === null || s.workspaceOrder === undefined ? 999 : s.workspaceOrder,
        }
      }

      function rerenderKeepScroll() {
        var top = listWrap.scrollTop
        render()
        listWrap.scrollTop = top
      }

      function renderResult(result) {
        card.innerHTML = ''
        var okTitle = el('div', 'font-size:16px;font-weight:600;margin-bottom:10px', '删除完成')
        card.appendChild(okTitle)
        var body = el('div', 'font-size:13px;line-height:1.7;color:var(--dsw-alias-label-primary,#1f2328);max-height:52vh;overflow:auto')
        var lines = []
        lines.push('已永久删除会话：' + ((result.deleted && result.deleted.length) || 0) + ' 个')
        if (result.failed && result.failed.length) {
          lines.push('删除失败：' + result.failed.length + ' 个')
          result.failed.forEach(function (f) {
            lines.push('  · ' + f.sessionId + '：' + f.error)
          })
        }
        var attCount = result.removedAttachments || 0
        var attMB = Math.round(((result.removedAttachmentBytes || 0) / 1048576) * 100) / 100
        lines.push(
          '清理无引用附件：' + attCount + ' 个' +
            (attCount ? '（约 ' + attMB + ' MB）' : '') +
            (result.clearedRequestImageCache ? '；已清空派生图片缓存' : ''),
        )
        if (result.removedFolders && result.removedFolders.length) {
          lines.push('已删除工作文件夹：' + result.removedFolders.length + ' 个')
          result.removedFolders.forEach(function (p) {
            lines.push('  · ' + p)
          })
        }
        if (result.skippedFolders && result.skippedFolders.length) {
          lines.push('未删除的工作文件夹：' + result.skippedFolders.length + ' 个')
          result.skippedFolders.forEach(function (s) {
            lines.push('  · ' + s.path + '（' + s.reason + '）')
          })
        }
        body.textContent = lines.join('\n')
        body.style.whiteSpace = 'pre-wrap'
        body.style.wordBreak = 'break-all'
        card.appendChild(body)
        var actions = el('div', 'display:flex;justify-content:flex-end;margin-top:16px')
        var done = el(
          'button',
          'height:32px;padding:0 16px;border-radius:8px;border:none;background:#2563eb;color:#fff;font-size:13px;font-weight:600;cursor:pointer',
          '完成并刷新列表',
        )
        done.type = 'button'
        done.addEventListener('click', function () {
          closeOverlay()
          try {
            location.reload()
          } catch (error) {
            /* ignore */
          }
        })
        actions.appendChild(done)
        card.appendChild(actions)
        done.focus()
      }

      function render() {
        listWrap.innerHTML = ''
        if (state.error) {
          listWrap.appendChild(el('div', 'padding:24px;text-align:center;font-size:13px;color:#d92d20', state.error))
          return
        }
        if (!state.loaded) {
          listWrap.appendChild(
            el('div', 'padding:32px;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary,#8a919c)', '正在读取会话列表…'),
          )
          return
        }
        var rows = filtered()
        if (rows.length === 0) {
          listWrap.appendChild(
            el('div', 'padding:32px;text-align:center;font-size:13px;color:var(--dsw-alias-label-secondary,#8a919c)', '没有匹配的会话'),
          )
          return
        }
        // Group by workspace in registry order; 未分组 always last.
        var groupsMap = {}
        var groups = []
        rows.forEach(function (s) {
          var key = s.workspaceId || '__ungrouped__'
          var g = groupsMap[key]
          if (!g) {
            g = {
              key: key,
              title: s.workspaceId
                ? (s.isDefaultWorkspace ? '默认工作区' : (s.workspaceTitle || '工作区'))
                : '未分组',
              note: s.workspaceId
                ? (s.isDefaultWorkspace
                    ? (s.workspaceTitle && s.workspaceTitle !== '默认工作区' ? s.workspaceTitle : '')
                    : (s.workspacePath || s.workspaceTitle || ''))
                : '',
              order: s.workspaceId
                ? (s.workspaceOrder === null || s.workspaceOrder === undefined ? 999 : s.workspaceOrder)
                : 99999,
              workspaceId: s.workspaceId || null,
              rows: [],
            }
            groupsMap[key] = g
            groups.push(g)
          }
          g.rows.push(s)
        })
        groups.sort(function (a, b) {
          if (a.order !== b.order) return a.order - b.order
          if (!a.workspaceId && b.workspaceId) return 1
          if (a.workspaceId && !b.workspaceId) return -1
          return 0
        })

        groups.forEach(function (g) {
          var gRows = g.rows
          var gSelected = gRows.filter(function (s) {
            return state.selected.has(s.id)
          }).length
          var allGroupSelected = gRows.length > 0 && gSelected === gRows.length
          var head = el(
            'div',
            'position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:8px;padding:6px 12px;' +
              'background:var(--dsw-alias-bg-layer-2,#f1f3f6);border-bottom:1px solid var(--dsw-alias-border-l2,#e3e6ea);' +
              'font-size:12px;color:var(--dsw-alias-label-primary,#1f2328)',
          )
          var gBox = el('input')
          gBox.type = 'checkbox'
          gBox.checked = allGroupSelected
          gBox.indeterminate = gSelected > 0 && !allGroupSelected
          gBox.style.cssText = 'flex:none;cursor:pointer'
          gBox.addEventListener('change', function () {
            if (gBox.checked) gRows.forEach(function (s) { state.selected.add(s.id) })
            else gRows.forEach(function (s) { state.selected.delete(s.id) })
            state.armed = false
            rerenderKeepScroll()
            renderFooter()
          })
          head.appendChild(gBox)
          head.appendChild(
            el(
              'span',
              'font-weight:600;' + (g.workspaceId ? 'color:#2563eb' : 'color:var(--dsw-alias-label-secondary,#6b7280)'),
              g.title,
            ),
          )
          if (g.note) {
            head.appendChild(
              el('span', 'font-size:11px;font-weight:400;color:var(--dsw-alias-label-secondary,#7a828c)', g.note),
            )
          }
          head.appendChild(
            el(
              'span',
              'margin-left:auto;font-size:11.5px;font-weight:400;color:var(--dsw-alias-label-secondary,#7a828c)',
              '本组 ' + gRows.length + ' 个' + (gSelected ? '，已选 ' + gSelected + ' 个' : ''),
            ),
          )
          listWrap.appendChild(head)

          gRows.forEach(function (s) {
            var checked = state.selected.has(s.id)
            var row = el(
              'label',
              'display:flex;align-items:flex-start;gap:9px;padding:9px 12px;cursor:pointer;border-bottom:1px solid var(--dsw-alias-border-l2,#eef0f2);' +
                'background:' +
                (checked ? 'rgba(37,99,235,.06)' : 'transparent'),
            )
            var box = el('input')
            box.type = 'checkbox'
            box.checked = checked
            box.style.cssText = 'margin-top:2px;flex:none;cursor:pointer'
            box.addEventListener('change', function () {
              if (box.checked) state.selected.add(s.id)
              else state.selected.delete(s.id)
              state.armed = false
              rerenderKeepScroll()
              renderFooter()
            })
            row.appendChild(box)

            var main = el('div', 'flex:1;min-width:0')
            var top = el('div', 'display:flex;align-items:center;gap:6px;flex-wrap:wrap')
            top.appendChild(el('span', 'font-size:13px;font-weight:600;word-break:break-all', s.title || '未命名会话'))
            top.appendChild(
              el(
                'span',
                'font-size:11px;padding:1px 6px;border-radius:5px;line-height:1.45;word-break:break-all;' +
                  'font-family:ui-monospace,Consolas,monospace;background:rgba(109,40,217,.10);color:#6d28d9',
                s.id || '',
              ),
            )
            var ws = s.workspaceTitle || (s.workspaceId ? '工作区' : '未分组')
            top.appendChild(
              el(
                'span',
                'font-size:11px;padding:1px 6px;border-radius:5px;flex:none;' +
                  'background:' +
                  (s.workspaceId ? 'rgba(37,99,235,.1)' : 'rgba(128,128,128,.12)') +
                  ';color:' +
                  (s.workspaceId ? '#2563eb' : 'var(--dsw-alias-label-secondary,#6b7280)'),
                ws,
              ),
            )
            if (s.sharedCwdCount > 1) {
              top.appendChild(
                el(
                  'span',
                  'font-size:11px;padding:1px 6px;border-radius:5px;flex:none;background:rgba(245,158,11,.12);color:#b45309',
                  '共享目录',
                ),
              )
            }
            if (s.blank) {
              top.appendChild(
                el(
                  'span',
                  'font-size:11px;padding:1px 6px;border-radius:5px;flex:none;background:rgba(107,114,128,.14);color:#4b5563',
                  '空会话（侧栏隐藏）',
                ),
              )
            }
            if (s.legacy) {
              top.appendChild(
                el(
                  'span',
                  'font-size:11px;padding:1px 6px;border-radius:5px;flex:none;background:rgba(13,148,136,.12);color:#0f766e',
                  '旧版会话（侧栏隐藏）',
                ),
              )
            }
            main.appendChild(top)
            var sub = el(
              'div',
              'font-size:11.5px;margin-top:2px;color:var(--dsw-alias-label-secondary,#7a828c);word-break:break-all',
              (s.cwd || '（无工作目录）') + (s.updatedAt ? '  ·  ' + fmtTime(s.updatedAt) : ''),
            )
            main.appendChild(sub)
            row.appendChild(main)
            listWrap.appendChild(row)
          })
        })
      }

      function renderFooter() {
        footer.innerHTML = ''
        var visible = filtered()
        var visibleSelected = visible.filter(function (s) {
          return state.selected.has(s.id)
        }).length
        var allVisibleSelected = visible.length > 0 && visibleSelected === visible.length
        var totalSelected = state.selected.size
        if (state.loaded && shell.sub) {
          shell.sub.textContent =
            '共 ' + state.sessions.length + ' 个会话' +
            (state.query.trim() || state.onlyVisible ? '（当前筛选出 ' + visible.length + ' 个）' : '') +
            (state.onlyVisible ? ' · 仅侧栏可见' : '') +
            ' · 已选 ' + totalSelected + ' 个'
        }

        // toolbar row
        var bar = el('div', 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:10px')
        var search = el(
          'input',
          'flex:1;min-width:160px;height:30px;padding:0 10px;border-radius:8px;font-size:12.5px;outline:none;' +
            'border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:transparent;color:inherit',
        )
        search.type = 'text'
        search.placeholder = '搜索标题 / 路径 / 工作区'
        search.value = state.query
        search.addEventListener('input', function () {
          state.query = search.value
          state.armed = false
          var pos = search.selectionStart
          render()
          renderFooter()
          var next = footer.querySelector('input[type=text]')
          if (next) {
            next.focus()
            try {
              next.setSelectionRange(pos, pos)
            } catch (e) {
              /* ignore */
            }
          }
        })
        bar.appendChild(search)

        var onlyLabel = el('label', 'display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer;flex:none')
        onlyLabel.title = '隐藏侧栏不显示的空会话与旧版 UUID 会话'
        var onlyBox = el('input')
        onlyBox.type = 'checkbox'
        onlyBox.checked = state.onlyVisible
        onlyBox.style.cssText = 'cursor:pointer;flex:none'
        onlyBox.addEventListener('change', function () {
          state.onlyVisible = onlyBox.checked
          state.armed = false
          rerenderKeepScroll()
          renderFooter()
        })
        onlyLabel.appendChild(onlyBox)
        onlyLabel.appendChild(el('span', '', '仅侧栏可见'))
        bar.appendChild(onlyLabel)

        var selectAll = el('label', 'display:inline-flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer;flex:none')
        var allBox = el('input')
        allBox.type = 'checkbox'
        allBox.checked = allVisibleSelected
        allBox.indeterminate = visibleSelected > 0 && !allVisibleSelected
        allBox.addEventListener('change', function () {
          if (allBox.checked) visible.forEach(function (s) { state.selected.add(s.id) })
          else visible.forEach(function (s) { state.selected.delete(s.id) })
          state.armed = false
          rerenderKeepScroll()
          renderFooter()
        })
        selectAll.appendChild(allBox)
        selectAll.appendChild(el('span', '', '全选当前 ' + visible.length + ' 个'))
        bar.appendChild(selectAll)

        var visibleIds = {}
        visible.forEach(function (s) { visibleIds[s.id] = true })
        var breakdownMap = {}
        var breakdown = []
        var hiddenSelected = []
        state.sessions.forEach(function (s) {
          if (!state.selected.has(s.id)) return
          var gm = groupMeta(s)
          if (!breakdownMap[gm.key]) {
            breakdownMap[gm.key] = { title: gm.title, count: 0, order: gm.order }
            breakdown.push(breakdownMap[gm.key])
          }
          breakdownMap[gm.key].count++
          if (!visibleIds[s.id]) hiddenSelected.push(s.id)
        })
        breakdown.sort(function (a, b) { return a.order - b.order })
        var selectedText = '已选 ' + totalSelected + ' 个'
        if (totalSelected > 0 && breakdown.length > 0) {
          selectedText += '（' + breakdown.map(function (b) { return b.title + ' ' + b.count }).join(' · ') + '）'
        }
        bar.appendChild(
          el(
            'span',
            'font-size:12.5px;color:var(--dsw-alias-label-secondary,#6b7280);flex:none',
            selectedText,
          ),
        )
        footer.appendChild(bar)
        listWrap.style.marginTop = '0'

        if (hiddenSelected.length > 0) {
          var warnRow = el(
            'div',
            'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:1.5;' +
              'padding:6px 10px;border-radius:8px;margin-bottom:10px;' +
              'background:rgba(245,158,11,.10);border:1px solid rgba(245,158,11,.35);color:#92400e',
          )
          warnRow.appendChild(
            el(
              'span',
              'flex:1;min-width:190px',
              '⚠ 已选中有 ' + hiddenSelected.length + ' 个不在当前筛选结果中（当前已隐藏），删除时会一并删除。',
            ),
          )
          var dropHidden = el(
            'button',
            'height:24px;padding:0 9px;border-radius:6px;font-size:11.5px;cursor:pointer;flex:none;' +
              'border:1px solid rgba(146,64,14,.4);background:transparent;color:#92400e',
            '移除这 ' + hiddenSelected.length + ' 个选中',
          )
          dropHidden.type = 'button'
          dropHidden.addEventListener('click', function () {
            hiddenSelected.forEach(function (id) { state.selected.delete(id) })
            state.armed = false
            render()
            renderFooter()
          })
          warnRow.appendChild(dropHidden)
          footer.appendChild(warnRow)
        }

        // folder option
        var opt = el('label', 'display:flex;align-items:flex-start;gap:8px;font-size:12.5px;cursor:pointer;margin-bottom:4px')
        var folderBox = el('input')
        folderBox.type = 'checkbox'
        folderBox.checked = state.deleteFolders
        folderBox.style.cssText = 'margin-top:2px;flex:none;cursor:pointer'
        folderBox.addEventListener('change', function () {
          state.deleteFolders = folderBox.checked
          state.armed = false
          renderFooter()
        })
        opt.appendChild(folderBox)
        opt.appendChild(
          el('span', 'font-weight:600', '同时删除对应工作文件夹及其内容（彻底删除，不可恢复）'),
        )
        footer.appendChild(opt)
        footer.appendChild(
          el(
            'div',
            'font-size:11.5px;line-height:1.55;margin:0 0 12px 24px;color:var(--dsw-alias-label-secondary,#7a828c)',
            '仅当该工作文件夹下已无任何其他会话或工作区引用时才会删除；若目录仍被其他会话共享（例如默认工作区下还有未勾选的会话），将自动跳过并在结果中列出。',
          ),
        )

        var actions = el('div', 'display:flex;justify-content:flex-end;gap:8px')
        var cancel = el(
          'button',
          'height:32px;padding:0 14px;border-radius:8px;font-size:13px;cursor:pointer;' +
            'border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:transparent;color:inherit',
          '取消',
        )
        cancel.type = 'button'
        cancel.addEventListener('click', closeOverlay)

        var dangerLabel = '永久删除所选' + (totalSelected ? '（' + totalSelected + ' 个）' : '')
        var ok = el(
          'button',
          'height:32px;padding:0 14px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;' +
            (totalSelected === 0 || state.busy
              ? 'border:1px solid var(--dsw-alias-border-l2,#d0d7de);background:transparent;color:var(--dsw-alias-label-secondary,#9aa1ab);cursor:not-allowed'
              : state.deleteFolders
                ? 'border:1px solid #b42318;background:#b42318;color:#fff'
                : 'border:1px solid #d92d20;background:#d92d20;color:#fff'),
          state.busy ? '正在删除…' : dangerLabel,
        )
        ok.type = 'button'
        ok.disabled = totalSelected === 0 || state.busy
        ok.addEventListener('click', async function () {
          if (state.busy || state.selected.size === 0) return
          var ids = Array.from(state.selected)
          // Open the confirmation window immediately; the manifest loads async.
          var accepted = await showPreviewModal(
            function () {
              return post({ action: 'preview', sessionIds: ids, deleteWorkingFolders: state.deleteFolders })
            },
            ids,
          )
          if (!accepted) return
          state.busy = true
          renderFooter()
          try {
            var result = await post({
              action: 'delete',
              sessionIds: ids,
              deleteWorkingFolders: state.deleteFolders,
            })
            purgeClientLocalState((result.deleted || []).length ? result.deleted : [])
            state.busy = false
            renderResult(result)
          } catch (error) {
            state.busy = false
            state.error = '删除失败：' + (error && error.message ? error.message : String(error))
            render()
            renderFooter()
          }
        })
        actions.appendChild(cancel)
        actions.appendChild(ok)
        footer.appendChild(actions)
      }

      render()

      post({ action: 'list' })
        .then(function (data) {
          // Hide the current active conversation if the client marked it, but
          // still list every stored session so "delete all in workspace" works.
          state.sessions = data.sessions || []
          state.loaded = true
          render()
          renderFooter()
        })
        .catch(function (error) {
          state.loaded = true
          state.error = '读取会话列表失败：' + (error && error.message ? error.message : String(error))
          render()
          renderFooter()
        })
    }

    return {
      name: 'dsh-session-delete',
      inject: ['contextMenus'],
      apply: function (ctx) {
        ctx.effect(function () {
          return ctx.contextMenus.register({
            id: 'session.deletePermanent',
            target: 'session',
            order: 900,
            resolve: function (target) {
              if (!target || !target.sessionId) return []
              return [
                {
                  id: 'batch-delete',
                  label: '批量删除',
                  icon: { key: 'workspace.delete' },
                  danger: true,
                  separatorBefore: true,
                  afterContent: true,
                  run: function () {
                    openBatchModal(ctx)
                  },
                },
                {
                  id: 'delete-permanent',
                  label: '永久删除',
                  icon: { key: 'workspace.delete' },
                  danger: true,
                  afterContent: true,
                  failureLabel: '删除会话失败',
                  run: function () {
                    return deleteSingle(target, ctx)
                  },
                },
              ]
            },
          })
        }, 'dsh-session-delete: session menu')
      },
    }
  },
})
