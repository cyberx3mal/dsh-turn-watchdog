/**
 * Browser half of the turn watchdog: a small banner that explains why a turn
 * stopped. The Host half cancels a turn whose tool call hangs and keeps the
 * last cancellations at `/turn-watchdog/events`; this half polls that route and
 * renders one dismissible notice per new event.
 *
 * The banner lives directly in the DOM (no slot registration) so it cannot
 * collide with another plugin's slot occupant.
 *
 * The factory returns a cordis plugin (`inject` + `apply`): since DSH 0.3.0
 * the client module runtime validates the factory result as a plugin, so all
 * side effects must run inside `apply` and register through `ctx.effect`.
 *
 * @module @local/turn-watchdog/client
 */

window.__ModuleLoader__.load({
  id: '@local/turn-watchdog',
  factory() {
    const POLL_MS = 10_000
    const HOLD_MS = 25_000
    const ROUTE = '/turn-watchdog/events'
    const CONTAINER_ID = 'dsh-turn-watchdog-banners'
    const ru = typeof navigator !== 'undefined' && String(navigator.language ?? '').toLowerCase().startsWith('ru')

    const text = {
      title: ru ? 'Ход прерван сторожем' : 'Turn stopped by the watchdog',
      body: event =>
        ru
          ? `Инструмент «${event.tool}» не отвечал ${event.idleMinutes} мин (порог ${event.limitMinutes} мин) — ход отменён.`
          : `Tool “${event.tool}” did not answer for ${event.idleMinutes} min (limit ${event.limitMinutes} min), so the turn was cancelled.`,
      detail: ru ? 'Подробности: ~/.dsh/turn-watchdog.log' : 'Details: ~/.dsh/turn-watchdog.log',
      close: ru ? 'Закрыть' : 'Dismiss',
    }

    /** @returns the stacking container, created on first use. */
    function container() {
      let node = document.getElementById(CONTAINER_ID)
      if (node !== null) return node
      node = document.createElement('div')
      node.id = CONTAINER_ID
      Object.assign(node.style, {
        position: 'fixed',
        right: '16px',
        bottom: '16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        zIndex: '2147483000',
        pointerEvents: 'none',
      })
      document.body.appendChild(node)
      return node
    }

    /**
     * Render one notice and remove it after the hold time.
     * @param event - `{ tool, idleMinutes, limitMinutes }` from the Host.
     */
    function show(event) {
      if (event === null || typeof event !== 'object') return
      const card = document.createElement('div')
      card.setAttribute('role', 'status')
      Object.assign(card.style, {
        pointerEvents: 'auto',
        boxSizing: 'border-box',
        width: '360px',
        maxWidth: 'calc(100vw - 32px)',
        padding: '10px 12px',
        borderRadius: '10px',
        border: '0.5px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.16))',
        borderLeft: '3px solid #d1242f',
        background: 'var(--dsw-alias-bg-layer-1, #222)',
        color: 'var(--dsw-alias-label-primary, #eee)',
        boxShadow: '0 6px 24px rgba(0,0,0,0.28)',
        font: '12.5px/18px system-ui, -apple-system, "Segoe UI", sans-serif',
      })

      const head = document.createElement('div')
      Object.assign(head.style, { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px' })
      const title = document.createElement('strong')
      title.textContent = text.title
      title.style.fontWeight = '600'
      const close = document.createElement('button')
      close.type = 'button'
      close.textContent = '×'
      close.title = text.close
      close.setAttribute('aria-label', text.close)
      Object.assign(close.style, {
        marginLeft: 'auto',
        border: '0',
        background: 'transparent',
        color: 'inherit',
        fontSize: '16px',
        lineHeight: '16px',
        cursor: 'pointer',
        padding: '0 2px',
      })
      head.append(title, close)

      const body = document.createElement('div')
      body.textContent = text.body(event)
      const detail = document.createElement('div')
      detail.textContent = text.detail
      Object.assign(detail.style, { marginTop: '4px', opacity: '0.7', fontSize: '11.5px' })

      card.append(head, body, detail)
      container().appendChild(card)

      let removed = false
      const remove = () => {
        if (removed) return
        removed = true
        card.remove()
      }
      close.addEventListener('click', remove)
      setTimeout(remove, HOLD_MS)
    }

    let last = 0
    let pending = false

    /** Read the Host route once and show every unseen cancellation. */
    async function poll() {
      if (pending) return
      pending = true
      try {
        const response = await fetch(`${ROUTE}?since=${last}`, {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        })
        if (response.ok !== true) return
        const state = await response.json()
        if (typeof state?.next === 'number' && state.next < last) last = 0
        for (const event of Array.isArray(state?.events) ? state.events : []) show(event)
        if (typeof state?.next === 'number') last = Math.max(last, state.next)
      } catch {
        // The Host route may be unavailable in this composition; stay quiet.
      } finally {
        pending = false
      }
    }

    return {
      inject: [],
      apply(ctx) {
        ctx.effect(() => {
          const timer = setInterval(poll, POLL_MS)
          const onVisibility = () => {
            if (document.visibilityState === 'visible') void poll()
          }
          document.addEventListener('visibilitychange', onVisibility)
          void poll()
          return () => {
            clearInterval(timer)
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }, 'turn-watchdog: banner poll')
      },
    }
  },
})
