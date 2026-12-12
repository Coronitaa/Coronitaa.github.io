// "Reseñas": admin moderation for app satisfaction ratings (1-5) and suggestions, separate from game compatibility.
import { h, fill } from './dom.js';
import { WORKER_BASE } from './blu.js';

const PAGE = 60;

const REVIEW_STATE_META = {
  pending: { key: 'expired', label: 'Pendiente' },
  approved: { key: 'active', label: 'Visada' },
  dismissed: { key: 'revoked', label: 'Descartada' },
};

const fmtDateTime = (t) => new Date(t * 1000).toLocaleString('es', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

const fmtAvg = (bucket) => (bucket && bucket.count > 0 && bucket.avg != null ? `${bucket.avg.toFixed(2)} / 5` : '–');

export function createReviewsAdminView({ root, getToken, onUnauthorized, toast }) {
  const s = {
    q: '',
    status: '',
    period: '',
    rating: '',
    sortBy: 'created',
    sortDir: 'desc',
    items: [],
    nextOffset: null,
    averages: null,
    loading: false,
    error: null,
    seq: 0,
  };
  let searchTimer = 0;

  async function api(path, { method = 'GET', body } = {}) {
    const token = getToken();
    if (!token) throw new Error('Esta sección necesita iniciar sesión con GitHub.');
    let res;
    try {
      res = await fetch(WORKER_BASE + path, {
        method,
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error('No se pudo contactar con el Worker.');
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      onUnauthorized();
      throw new Error('La sesión de GitHub no es válida.');
    }
    if (!res.ok) throw new Error(data.error ? `Error (${res.status}): ${data.error}` : `El Worker respondió ${res.status}.`);
    return data;
  }

  async function load({ more = false } = {}) {
    const seq = ++s.seq;
    s.loading = true;
    s.error = null;
    if (!more) {
      s.items = [];
      s.nextOffset = null;
    }
    render();
    try {
      const qs = new URLSearchParams({ limit: String(PAGE) });
      if (s.q) qs.set('q', s.q);
      if (s.status) qs.set('status', s.status);
      if (s.period) qs.set('period', s.period);
      if (s.rating) qs.set('rating', s.rating);
      if (more && s.nextOffset != null) qs.set('offset', String(s.nextOffset));

      const data = await api(`/admin/community/reviews?${qs}`);
      if (seq !== s.seq) return;
      s.items = more ? [...s.items, ...(data.items || [])] : (data.items || []);
      s.nextOffset = data.hasMore ? data.nextOffset : null;
      s.averages = data.averages ?? s.averages;
    } catch (err) {
      if (seq !== s.seq) return;
      s.error = err.message;
    }
    s.loading = false;
    render();
  }

  async function setStatus(id, status) {
    try {
      await api(`/admin/community/reviews/${encodeURIComponent(id)}/status`, {
        method: 'POST',
        body: { status },
      });
      toast(status === 'approved' ? 'Reseña visada.' : status === 'dismissed' ? 'Reseña descartada.' : 'Marcada como pendiente.');
      await load();
    } catch (err) {
      toast(err.message);
    }
  }

  function toggleSort(col) {
    if (s.sortBy === col) s.sortDir = s.sortDir === 'asc' ? 'desc' : 'asc';
    else { s.sortBy = col; s.sortDir = col === 'created' || col === 'rating' ? 'desc' : 'asc'; }
    render();
  }

  function sortHeader(label, col, cls = '') {
    const active = s.sortBy === col;
    const arrow = active ? (s.sortDir === 'asc' ? ' ▲' : ' ▼') : '';
    return h('th', { scope: 'col', class: cls, 'aria-sort': active ? (s.sortDir === 'asc' ? 'ascending' : 'descending') : 'none' },
      h('button', { type: 'button', class: `th-sort${active ? ' is-sorted' : ''}`, text: label + arrow, onclick: () => toggleSort(col) }));
  }

  function sortedItems() {
    const dir = s.sortDir === 'asc' ? 1 : -1;
    return [...s.items].sort((a, b) => {
      switch (s.sortBy) {
        case 'rating': return ((a.rating ?? -1) - (b.rating ?? -1)) * dir;
        case 'status': return String(a.review_status || '').localeCompare(String(b.review_status || '')) * dir;
        case 'game': return String(a.game_name || '').localeCompare(String(b.game_name || '')) * dir;
        case 'user': return String(a.contact_github || a.contact_email || '').localeCompare(String(b.contact_github || b.contact_email || '')) * dir;
        default: return ((a.created ?? 0) - (b.created ?? 0)) * dir;
      }
    });
  }

  function statsStrip() {
    const av = s.averages;
    const cell = (label, bucket) => h('div', { class: 'stat' },
      h('dt', { text: label }),
      h('dd', { text: av ? fmtAvg(bucket) : '–', title: bucket ? `${bucket.count} valoraciones` : '' }),
      bucket && bucket.count > 0 ? h('span', { class: 'hint-inline', text: `${bucket.count} votos` }) : null);
    return h('dl', { class: 'stats', 'aria-label': 'Satisfacción general de la aplicación' },
      cell('General', av?.overall),
      cell('Últimos 7d', av?.recent7d),
      cell('Último mes', av?.month30d),
      cell('Trimestre', av?.quarter90d),
      cell('Último año', av?.year365d),
      h('div', { class: 'stat' },
        h('dt', { text: 'Sin visar' }),
        h('dd', { text: av ? String(av.pendingCount ?? 0) : '–' })));
  }

  const revDlg = document.getElementById('review-dialog');
  const revDlgTitle = document.getElementById('review-dialog-title');
  const revDlgMeta = document.getElementById('review-dialog-meta');
  const revDlgBody = document.getElementById('review-dialog-body');
  const revDlgClose = document.getElementById('review-dialog-close');
  if (revDlg && revDlgClose && !revDlg.dataset.bound) {
    revDlg.dataset.bound = '1';
    revDlgClose.addEventListener('click', () => revDlg.close());
    revDlg.addEventListener('click', (e) => { if (e.target === revDlg) revDlg.close(); });
  }

  function openReviewModal(title, meta, text) {
    if (!revDlg) return;
    revDlgTitle.textContent = title;
    revDlgMeta.textContent = meta;
    revDlgBody.textContent = text;
    revDlg.showModal();
  }

  function listBody() {
    if (s.error && !s.items.length) {
      return h('div', { class: 'state-box state-box-error', role: 'alert' },
        h('p', { text: s.error }),
        h('button', { type: 'button', class: 'btn', text: 'Reintentar', onclick: () => load() }));
    }
    if (s.loading && !s.items.length) return h('div', { class: 'state-box', role: 'status' }, h('p', { text: 'Cargando reseñas y satisfacción…' }));
    if (!s.items.length) {
      return h('div', { class: 'state-box' }, h('p', {
        text: (s.q || s.status || s.period || s.rating)
          ? 'Ninguna reseña coincide con los filtros activos.'
          : 'Todavía no hay valoraciones ni sugerencias registradas.',
      }));
    }

    const rows = sortedItems().map((r) => {
      const meta = REVIEW_STATE_META[r.review_status] ?? REVIEW_STATE_META.pending;
      const userText = r.contact_github ? `@${r.contact_github}` : (r.contact_email || 'Anónimo');
      const contextMeta = `${r.game_name} (${r.app_id})${r.refix_version ? ` · ReFix ${r.refix_version}` : ''}${r.bluestar_version ? ` · BS ${r.bluestar_version}` : ''} · ${userText}`;
      return h('tr', {},
        h('td', { class: 'num mono nowrap', text: r.rating ? `${r.rating} / 5` : '–' }),
        h('td', {}, h('span', { class: `state state-${meta.key}`, text: meta.label })),
        h('td', { class: 'rev-cell' },
          r.suggestion
            ? h('div', { class: 'rev-snippet', text: r.suggestion, title: r.suggestion })
            : h('span', { class: 'hint-inline', text: 'Solo puntuación sin comentario' }),
          h('div', { class: 'mono hint-inline', text: `Desde: ${r.game_name} (${r.app_id})${r.refix_version ? ` · ReFix ${r.refix_version}` : ''}${r.bluestar_version ? ` · BS ${r.bluestar_version}` : ''}` }),
          r.suggestion
            ? h('button', {
                type: 'button',
                class: 'btn btn-quiet rev-more-btn',
                text: 'Ver completo',
                onclick: () => openReviewModal('Reseña / Sugerencia completa', contextMeta, r.suggestion),
              })
            : null),
        h('td', { class: 'mono', text: userText }),
        h('td', { class: 'nowrap', text: fmtDateTime(r.created) }),
        h('td', { class: 'cell-end' }, h('div', { class: 'row' },
          r.review_status !== 'approved' ? h('button', { type: 'button', class: 'btn btn-primary', text: 'Visar', onclick: () => setStatus(r.id, 'approved') }) : null,
          r.review_status !== 'dismissed' ? h('button', { type: 'button', class: 'btn btn-quiet danger-text', text: 'Descartar', onclick: () => setStatus(r.id, 'dismissed') }) : null,
          r.review_status !== 'pending' ? h('button', { type: 'button', class: 'btn btn-quiet', text: 'Pendiente', onclick: () => setStatus(r.id, 'pending') }) : null)));
    });

    return h('div', { class: `tbl-wrap${s.loading ? ' is-loading' : ''}`, 'aria-busy': String(s.loading) },
      h('table', { class: 'tbl' },
        h('thead', {}, h('tr', {}, [
          sortHeader('Nota', 'rating', 'num'),
          sortHeader('Estado', 'status'),
          sortHeader('Reseña / Sugerencia', 'game'),
          sortHeader('Usuario', 'user'),
          sortHeader('Fecha', 'created'),
          h('th', { scope: 'col', text: 'Acciones', class: 'cell-end' }),
        ])),
        h('tbody', {}, rows)),
      s.nextOffset != null ? h('div', { class: 'more' }, h('button', {
        type: 'button', class: 'btn', text: s.loading ? 'Cargando…' : 'Cargar más', disabled: s.loading, onclick: () => load({ more: true }),
      })) : null);
  }

  function render() {
    const search = root.querySelector('#rev-admin-search') ?? h('input', {
      id: 'rev-admin-search',
      type: 'search',
      placeholder: 'Buscar en sugerencias, usuario o juego…',
      autocomplete: 'off',
      value: s.q,
      oninput: (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { s.q = e.target.value.trim(); load(); }, 300);
      },
    });
    const hadFocus = document.activeElement === search;

    const mkSelect = (id, label, value, options, onChange) => h('select', {
      id, 'aria-label': label, value,
      onchange: (e) => { onChange(e.target.value); load(); },
    }, options.map(([v, txt]) => {
      const opt = h('option', { value: v, text: txt });
      if (v === value) opt.selected = true;
      return opt;
    }));

    fill(root,
      h('header', { class: 'view-head' },
        h('div', {},
          h('h1', { text: 'Reseñas y satisfacción' }),
          h('p', { class: 'hint', text: 'Valoraciones sobre 5 y sugerencias sobre ReFix y BlueStar (independientes del funcionamiento de cada juego).' })),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn btn-primary', text: 'Actualizar', disabled: s.loading, onclick: () => load() }))),
      statsStrip(),
      h('div', { class: 'list-bar' },
        h('div', { class: 'list-search' }, h('label', { for: 'rev-admin-search', class: 'sr-only', text: 'Buscar reseñas' }), search),
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Período' },
          [['', 'Todo'], ['7d', '7 días'], ['30d', 'Mes'], ['90d', 'Trimestre'], ['365d', 'Año']].map(([k, label]) => h('button', {
            type: 'button', text: label, 'aria-pressed': String(s.period === k), onclick: () => { s.period = k; load(); },
          }))),
        h('div', { class: 'row' },
          mkSelect('rev-f-status', 'Estado', s.status, [
            ['', 'Todos los estados'], ['pending', 'Sin visar'], ['approved', 'Visadas'], ['dismissed', 'Descartadas'],
          ], (v) => { s.status = v; }),
          mkSelect('rev-f-rating', 'Puntuación', s.rating, [
            ['', 'Todas las notas'], ['5', '5 estrellas'], ['4', '4 estrellas'], ['3', '3 estrellas'], ['2', '2 estrellas'], ['1', '1 estrella'],
          ], (v) => { s.rating = v; }))),
      listBody());

    if (hadFocus) search.focus();
  }

  return {
    show: () => { if (!s.averages && !s.loading) load(); else render(); },
    reset: () => {
      s.seq++;
      s.items = [];
      s.averages = null;
      s.loading = false;
      s.error = null;
      s.q = '';
      s.status = '';
      s.period = '';
      s.rating = '';
      root.replaceChildren();
    },
  };
}
