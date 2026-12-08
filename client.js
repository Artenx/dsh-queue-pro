/** Browser half: extend the native queued-message rows with a Parallel action. */
window.__ModuleLoader__.load({
  id: 'dsh-queue-pro',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'lanes'
    const dictionaries = {
      en: { parallel: 'Start in parallel', starting: 'Starting…', failed: 'Could not start lane' },
      zh: { parallel: '并行开始', starting: '启动中…', failed: '车道启动失败' },
    }

    function textOf(content) {
      if (!Array.isArray(content) || content.length === 0) return null
      if (!content.every(block => block && block.type === 'text')) return null
      return content.map(block => typeof block.text === 'string' ? block.text : '').join('')
    }

    function attachmentsOf(content) {
      const out = []
      if (!Array.isArray(content)) return out
      for (const block of content) {
        if (block && (block.type === 'image' || block.type === 'file') && block.attachment) {
          out.push({ type: block.type, attachment: block.attachment })
        }
      }
      return out
    }

    function fileSize(bytes) {
      if (!Number.isFinite(bytes)) return ''
      if (bytes < 1024) return `${bytes} B`
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
      return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    }

    function Glyph({ name }) {
      const paths = {
        edit: 'M4 20h4l10-10-4-4L4 16v4ZM14 6l4 4',
        trash: 'M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5',
        send: 'M4 4l16 8-16 8 3-8-3-8ZM7 12h13',
        check: 'M5 12l4 4L19 6',
        close: 'M6 6l12 12M18 6L6 18',
        queue: 'M4 6h16M4 12h16M4 18h10',
        parallel: 'M6 3v6a6 6 0 0 0 6 6h6M6 21v-6a6 6 0 0 1 6-6M15 12l3 3-3 3M15 6l3 3-3 3',
      }
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true,
      }, h('path', { d: paths[name] || paths.queue }))
    }

    const styles = {
      dock: {
        boxSizing: 'border-box', flex: 'none', width: 'calc(100% - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-side-clearance, 0px) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
        maxWidth: 'calc(var(--dsh-composer-card-max-width, 100%) - var(--dsh-composer-dock-inset, 0px) - var(--dsh-composer-dock-inset, 0px))',
        margin: '0 auto calc(0px - var(--dsh-composer-stack-gap, 0px) - 3px)', padding: '0 var(--dsh-composer-dock-inset, 0px)',
      },
      panel: {
        position: 'relative', overflow: 'hidden', width: '100%', padding: '2px 0',
        borderRadius: 'var(--dsw-radius-lg, 8px) var(--dsw-radius-lg, 8px) 0 0',
        background: 'var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1))',
        border: '0.5px solid var(--dsw-alias-border-l1)', borderBottom: 'none',
      },
      header: {
        boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: '10px', width: '100%', height: '36px',
        padding: '4px 12px', border: 'none', borderRadius: 'var(--dsw-radius-md, 6px)', background: 'transparent',
        color: 'var(--dsw-alias-label-primary)', textAlign: 'left', cursor: 'pointer', font: 'inherit',
      },
      lead: { display: 'grid', flex: 'none', placeItems: 'center', color: 'var(--dsw-alias-label-secondary)' },
      count: { flex: '1 1 auto', minWidth: 0, fontSize: '13px', fontWeight: 500, lineHeight: '24px' },
      chevron: { display: 'grid', flex: 'none', placeItems: 'center', width: '14px', height: '14px', color: 'var(--dsw-alias-label-secondary)' },
      list: { maxHeight: '180px', overflowY: 'auto', margin: 0, padding: 0, listStyle: 'none' },
      row: { boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: '10px', width: '100%', minHeight: '36px', padding: '4px 5px 4px 12px', borderRadius: 'var(--dsw-radius-md, 6px)' },
      attachments: { display: 'flex', flex: 'none', gap: '4px', minWidth: 0, maxWidth: '55%', overflow: 'hidden' },
      file: { display: 'inline-flex', flex: '0 1 180px', alignItems: 'center', gap: '4px', minWidth: '74px', height: '24px', padding: '0 6px', overflow: 'hidden', border: '0.5px solid var(--dsw-alias-border-l1)', borderRadius: 'var(--dsw-radius-sm, 4px)', background: 'var(--dsw-alias-bg-base)', boxSizing: 'border-box' },
      fileName: { minWidth: 0, overflow: 'hidden', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      fileSize: { flex: 'none', color: 'var(--dsw-alias-label-secondary)', fontSize: '10px', whiteSpace: 'nowrap' },
      thumb: { width: '24px', height: '24px', border: '0.5px solid var(--dsw-alias-border-l1)', borderRadius: 'var(--dsw-radius-xs, 3px)', background: 'var(--dsw-alias-bg-base)', objectFit: 'cover' },
      preview: { flex: '1 1 auto', minWidth: 0, fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' },
      actions: { display: 'flex', flex: 'none', alignItems: 'center', gap: '4px' },
      status: { flex: 'none', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', whiteSpace: 'nowrap' },
      action: { display: 'grid', flex: 'none', placeItems: 'center', width: '28px', height: '28px', padding: 0, border: 'none', borderRadius: '999px', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' },
      parallel: { color: 'var(--dsw-alias-brand-primary)' },
      editor: { flex: '1 1 auto', minWidth: '120px', resize: 'vertical', minHeight: '32px', maxHeight: '120px', padding: '4px 6px', border: '1px solid var(--dsw-alias-border-l1)', borderRadius: 'var(--dsw-radius-sm, 4px)', background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)', font: 'inherit', fontSize: '13px' },
    }

    function QueueThumb({ attachment, loadImage, label }) {
      const [url, setUrl] = React.useState(null)
      React.useEffect(() => {
        let alive = true
        Promise.resolve(loadImage(attachment)).then(
          resolved => { if (alive) setUrl(resolved) },
          () => {},
        )
        return () => { alive = false }
      }, [attachment, loadImage])
      return url === null
        ? h('span', { style: styles.thumb, 'aria-hidden': true })
        : h('img', { style: styles.thumb, src: url, alt: label })
    }

    function QueueFile({ attachment, label }) {
      return h('span', { style: styles.file, 'aria-label': label, title: attachment.name },
        h('span', { style: { flex: 'none', fontSize: '10px' } }, 'FILE'),
        h('span', { style: styles.fileName }, attachment.name),
        h('span', { style: styles.fileSize }, fileSize(attachment.bytes)),
      )
    }

    return {
      inject: ['slots', 'locale', 'sessions', 'uiConversation', 'remote', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, dictionaries), 'lanes: dictionaries')
        const tLanes = ctx.locale.bind(NS)
        // Namespaced Remote services are injected individually: `remote` alone
        // does not grant `remote.commands`.
        const remoteCommands = ctx.remote.commands

        function ExtendedQueueDock(props) {
          const { useSession, useProjection, updateQueue, notify, loadImage, renderFactorySlot, t, promote } = props
          const inbox = useProjection('inbox')
          const pendingSubmissions = useSession(session => session.pendingSubmissions) || []
          const running = useSession(session => session.running)
          const queueMutable = useSession(session => session.subagent === null || session.subagent.address.mode === 'continuable')
          const [editing, setEditing] = React.useState(null)
          const [busy, setBusy] = React.useState(null)
          const [collapsed, setCollapsed] = React.useState(true)

          const rows = inbox && Array.isArray(inbox['next-turn']) ? inbox['next-turn'] : []
          const inChat = new Set(pendingSubmissions.filter(item => item.placement === 'transcript').map(item => item.requestId))
          const queue = inChat.size === 0 ? rows : rows.filter(row => (
            !row.source || row.source.kind !== 'user' || !('rpcId' in row.source) || !inChat.has(row.source.rpcId)
          ))
          const admitted = new Set(queue.flatMap(row => (
            row.source && row.source.kind === 'user' && 'rpcId' in row.source ? [row.source.rpcId] : []
          )))
          const pendingQueue = pendingSubmissions.filter(item => item.placement === 'queued' && !admitted.has(item.requestId))
          const rowCount = queue.length + pendingQueue.length

          React.useEffect(() => {
            if (rowCount === 0 && !collapsed) setCollapsed(true)
            if (editing !== null && (!queueMutable || !queue.some(row => row.id === editing.id))) setEditing(null)
          }, [collapsed, editing, queue, queueMutable, rowCount])

          const applyAction = async (itemId, action, failure) => {
            setBusy(itemId)
            try {
              await updateQueue(itemId, action)
              return true
            } catch {
              notify('error', failure)
              return false
            } finally {
              setBusy(current => current === itemId ? null : current)
            }
          }

          const saveEdit = async () => {
            if (editing === null || editing.text.trim() === '') return
            if (await applyAction(editing.id, { kind: 'edit', content: [{ type: 'text', text: editing.text }] }, t('queue.editFailed'))) {
              setEditing(null)
            }
          }

          const startParallel = async row => {
            setBusy(row.id)
            try {
              await promote(row.id)
            } catch (error) {
              notify('error', error instanceof Error ? error.message : tLanes('failed'))
            } finally {
              setBusy(current => current === row.id ? null : current)
            }
          }

          if (rowCount === 0) return null
          const interactionActive = queueMutable && (editing !== null || busy !== null)
          const expanded = !collapsed || interactionActive
          const listVisible = rowCount === 1 || expanded
          const actionButton = (label, icon, onClick, disabled, extraStyle) => h('button', {
            type: 'button', style: { ...styles.action, ...(extraStyle || {}) }, 'aria-label': label, title: label,
            disabled, onClick,
          }, h(Glyph, { name: icon }))

          return h('div', { style: styles.dock, 'data-queue-dock': '' },
            h('div', { style: styles.panel },
              rowCount > 1 ? h('button', {
                type: 'button', style: styles.header, 'aria-expanded': expanded, disabled: interactionActive,
                onClick: () => setCollapsed(value => !value),
              },
                h('span', { style: styles.lead, 'aria-hidden': true }, h(Glyph, { name: 'queue' })),
                h('span', { style: styles.count }, t('queue.count', { n: rowCount })),
                !listVisible && pendingQueue.length > 0 ? h('span', { style: styles.status, role: 'status' }, t('queue.sending')) : null,
                h('span', { style: styles.chevron, 'aria-hidden': true }, expanded ? '⌄' : '⌃'),
              ) : null,
              h('ul', { style: styles.list, hidden: !listVisible },
                listVisible ? queue.map(row => {
                  const attachments = attachmentsOf(row.content)
                  const text = textOf(row.content)
                  return h('li', { key: row.id, style: styles.row },
                    rowCount === 1 ? h('span', { style: styles.lead, 'aria-hidden': true }, h(Glyph, { name: 'queue' })) : null,
                    editing && editing.id === row.id
                      ? h('textarea', {
                        style: styles.editor, value: editing.text, 'aria-label': t('queue.edit'), autoFocus: true,
                        onChange: event => setEditing({ id: row.id, text: event.target.value }),
                        onKeyDown: event => {
                          if (event.key === 'Escape') setEditing(null)
                          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void saveEdit() }
                        },
                      })
                      : h(React.Fragment, null,
                        attachments.length > 0 ? h('span', { style: styles.attachments }, attachments.map((item, index) => item.type === 'image'
                          ? h(QueueThumb, { key: `${item.attachment.attachmentId}:${index}`, attachment: item.attachment, loadImage, label: t('queue.image') })
                          : h(QueueFile, { key: `${item.attachment.attachmentId}:${index}`, attachment: item.attachment, label: t('queue.file', { name: item.attachment.name }) })))
                          : null,
                        h('span', { style: styles.preview }, renderFactorySlot('conversation.user.text', {
                          text: Array.isArray(row.content) ? row.content.filter(block => block && block.type === 'text').map(block => block.text || '').join('') : '',
                          facts: { collapseWhitespace: true, trimWhitespace: true }, interactive: false, ellipsis: true,
                        })),
                      ),
                    queueMutable ? h('div', { style: styles.actions },
                      editing && editing.id === row.id
                        ? h(React.Fragment, null,
                          actionButton(t('queue.save'), 'check', () => { void saveEdit() }, busy !== null || editing.text.trim() === ''),
                          actionButton(t('queue.cancelEdit'), 'close', () => setEditing(null), busy !== null),
                        )
                        : h(React.Fragment, null,
                          actionButton(tLanes('parallel'), 'parallel', () => { void startParallel(row) }, busy !== null, styles.parallel),
                          actionButton(t('queue.edit'), 'edit', () => { if (text !== null) setEditing({ id: row.id, text }) }, busy !== null || text === null),
                          actionButton(t('queue.remove'), 'trash', () => { void applyAction(row.id, { kind: 'remove' }, t('queue.removeFailed')) }, busy !== null),
                          actionButton(t('queue.steer'), 'send', () => { void applyAction(row.id, { kind: 'steer' }, t('queue.steerFailed')) }, busy !== null || !running),
                        ),
                    ) : null,
                  )
                }) : null,
                listVisible ? pendingQueue.map(submission => h('li', { key: submission.requestId, style: styles.row, 'data-submission-echo': '' },
                  rowCount === 1 ? h('span', { style: styles.lead, 'aria-hidden': true }, h(Glyph, { name: 'queue' })) : null,
                  submission.attachments && submission.attachments.length > 0 ? h('span', { style: styles.attachments }, submission.attachments.map((attachment, index) => attachment.type === 'image'
                    ? h('img', { key: `${attachment.value.previewUrl}:${index}`, style: styles.thumb, src: attachment.value.previewUrl, alt: t('queue.image') })
                    : h(QueueFile, { key: `${attachment.value.attachmentId}:${index}`, attachment: attachment.value, label: t('queue.file', { name: attachment.value.name }) })))
                    : null,
                  h('span', { style: styles.preview }, renderFactorySlot('conversation.user.text', {
                    text: submission.text, facts: { collapseWhitespace: true, trimWhitespace: true }, interactive: false, ellipsis: true,
                  })),
                  h('span', { style: styles.status, role: 'status' }, t('queue.sending')),
                  queueMutable ? h('div', { style: styles.actions },
                    actionButton(t('queue.edit'), 'edit', () => {}, true),
                    actionButton(t('queue.remove'), 'trash', () => {}, true),
                    actionButton(t('queue.steer'), 'send', () => {}, true),
                  ) : null,
                )) : null,
              ),
            ),
          )
        }

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'queue',
          order: 20,
          priority: -1,
          locale: 'conversation',
          inject(sessionId) {
            const actx = ctx.sessions.scope(sessionId)
            if (actx === undefined) throw new Error(`lanes: session "${sessionId}" resolved no scope`)
            const conversation = actx.get('conversation')
            if (conversation === undefined) throw new Error('lanes: conversation service unavailable')
            return {
              updateQueue: (itemId, action) => conversation.updateQueue(itemId, action),
              notify: (level, text) => { conversation.input.for(actx).notify(level, text) },
              loadImage: attachment => ctx.uiConversation.imageUrl(sessionId, attachment),
              promote: async messageId => {
                if (!remoteCommands || typeof remoteCommands.execute !== 'function') throw new Error(tLanes('failed'))
                const response = await remoteCommands.execute(sessionId, `/lanes-promote ${messageId}`, [], new AbortController().signal)
                if (!response || response.ok !== true) throw new Error(response && response.error && response.error.message ? response.error.message : tLanes('failed'))
                const execution = response && response.ok === true ? response.value : undefined
                const result = execution && execution.result
                if (!result || result.kind === 'error') throw new Error(result && result.text ? result.text : tLanes('failed'))
              },
            }
          },
        }, ExtendedQueueDock))

        // 需求二（竞速）暂时搁置：车道板与「开竞速」入口已移除，
        // 恢复时把 Host 侧的 raceRun 重新挂上命令即可。
      },
    }
  },
})
