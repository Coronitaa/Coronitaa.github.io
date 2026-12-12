// "Membresías BLU": talks to the Worker's /admin/* endpoints with the GitHub token of the signed-in admin.
import { h, fill, confirmAction } from './dom.js';

// Single place to set the Worker URL. Also add it to connect-src in index.html.
export const WORKER_BASE = 'https://refix-blu.blufix.workers.dev';
export const workerConfigured = !/<account>/.test(WORKER_BASE);

const SLOTS = 2;
const DAY = 86400;
const PAGE = 50;

const ERRORS = {
  unauthorized: 'La sesión de GitHub no es válida.',
  forbidden: 'Esta cuenta no es la del administrador.',
  not_found: 'La licencia o el dispositivo ya no existe.',
  bad_request: 'El Worker rechazó los datos enviados.',
};

class ApiError extends Error {
  constructor(status, code) {
    super(ERRORS[code] ?? (status ? `El Worker respondió ${status}${code ? ` (${code})` : ''}.` : code));
    this.status = status;
  }
}

const fmtDate = (t) => new Date(t * 1000).toLocaleDateString('es', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' });
const fmtAgo = (t) => {
  const d = Math.floor((Date.now() / 1000 - t) / DAY);
  if (d <= 0) return 'hoy';
  return d === 1 ? 'ayer' : `hace ${d} d`;
};
const daysLeft = (exp) => Math.ceil((exp - Date.now() / 1000) / DAY);
const usd = (cents) => new Intl.NumberFormat('es', { style: 'currency', currency: 'USD' }).format((cents ?? 0) / 100);
const ars = (cents) => new Intl.NumberFormat('es-AR', { style: 'currency', currency: 'ARS', maximumFractionDigits: 0 }).format((cents ?? 0) / 100);

function formatPaid(l) {
  const parts = [];
  if (l.paid_usd_cents > 0) parts.push(usd(l.paid_usd_cents));
  if (l.paid_ars_cents > 0) parts.push(ars(l.paid_ars_cents));
  if (!parts.length) return sourceKey(l) === 'manual' ? 'Manual' : '–';
  const suffix = l.order_count > 1 ? ` (${l.order_count}x)` : '';
  return parts.join(' + ') + suffix;
}

function tokenLabel(l) {
  if (l.code_tail) return `BLU-…-${l.code_tail}`;
  return `#${l.code_hash.slice(0, 8)}`;
}

// Payment origin of a licence. Unknown future values show as written instead of being mislabelled "Manual".
const SOURCES = { paypal: 'PayPal', mercadopago: 'MercadoPago', manual: 'Manual' };
const sourceKey = (l) => String(l.source ?? 'manual').trim().toLowerCase().replace(/[\s_-]+/g, '');
const sourceLabel = (l) => SOURCES[sourceKey(l)] ?? String(l.source);

function stateOf(l) {
  if (l.revoked) return { key: 'revoked', label: 'Revocada' };
  if (l.expires <= Date.now() / 1000) return { key: 'expired', label: 'Caducada' };
  return { key: 'active', label: 'Activa' };
}

/** @param ctx {root, getToken(): string|null, onUnauthorized(), toast(msg)} */
export function createBluView({ root, getToken, onUnauthorized, toast }) {
  const s = { q: '', src: '', stFilter: '', sortBy: 'created', sortDir: 'desc', items: [], next: null, stats: null, loading: false, error: null, open: new Set(), seq: 0 };
  let searchTimer = 0;

  async function api(path, { method = 'GET', body } = {}) {
    const token = getToken();
    if (!token) throw new ApiError(0, 'Esta sección necesita iniciar sesión con GitHub.');
    let res;
    try {
      res = await fetch(WORKER_BASE + path, {
        method,
        cache: 'no-store',
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new ApiError(0, workerConfigured ? 'No se pudo contactar con el Worker.' : 'La URL del Worker aún es un marcador: edita WORKER_BASE en blu.js.');
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) { onUnauthorized(); throw new ApiError(res.status, 'unauthorized'); }
    if (!res.ok) throw new ApiError(res.status, data.error);
    return data;
  }

  async function load({ more = false } = {}) {
    const seq = ++s.seq;
    s.loading = true;
    s.error = null;
    if (!more) { s.items = []; s.next = null; }
    render();
    try {
      const qs = new URLSearchParams({ limit: String(PAGE) });
      if (s.q) qs.set('q', s.q);
      if (more && s.next) qs.set('cursor', s.next);
      const [page, stats] = await Promise.all([
        api(`/admin/licences?${qs}`),
        more ? s.stats : api('/admin/stats'),
      ]);
      if (seq !== s.seq) return;
      s.items = more ? [...s.items, ...page.items] : page.items;
      s.next = page.next ?? null;
      s.stats = stats;
    } catch (err) {
      if (seq !== s.seq) return;
      s.error = err.message;
    }
    s.loading = false;
    render();
  }

  /** Runs a mutation, then reloads. Errors become a toast; the list stays as it was. */
  async function act(path, opts, okMsg) {
    try {
      await api(path, opts);
      toast(okMsg);
      await load();
    } catch (err) { toast(err.message); }
  }

  // ── Rendering ────────────────────────────────────────────────────────────
  function statsStrip() {
    const st = s.stats;
    const cell = (label, value, hint) => h('div', { class: 'stat' },
      h('dt', { text: label }), h('dd', { text: st ? String(value) : '–', title: hint }));
    return h('dl', { class: 'stats', 'aria-label': 'Resumen' },
      cell('Activas', st?.active), cell('Caducadas', st?.expired), cell('Revocadas', st?.revoked),
      cell('Dispositivos', st?.devices),
      cell('Ingresos 30d (USD)', st ? usd(st.revenue_cents_30d) : '', 'Pagos PayPal en los últimos 30 días'),
      cell('Ingresos 30d (ARS)', st ? ars(st.revenue_ars_cents_30d ?? 0) : '', 'Pagos MercadoPago en los últimos 30 días'));
  }

  function deviceTable(l) {
    if (!l.devices?.length) return h('p', { class: 'empty', text: 'Ningún dispositivo ha activado esta clave.' });
    return h('table', { class: 'tbl tbl-inner' },
      h('thead', {}, h('tr', {}, ['Dispositivo', 'Primera vez', 'Último uso', ''].map((t) => h('th', { scope: 'col', text: t })))),
      h('tbody', {}, l.devices.map((d) => h('tr', {},
        h('td', { class: 'mono', text: d.device }),
        h('td', { text: fmtDate(d.first_seen) }),
        h('td', { text: `${fmtDate(d.last_seen)} · ${fmtAgo(d.last_seen)}` }),
        h('td', { class: 'cell-end' }, h('button', {
          type: 'button', class: 'btn btn-quiet danger-text', text: 'Liberar slot',
          'aria-label': `Liberar el dispositivo ${d.device}`,
          onclick: async () => {
            const ok = await confirmAction({
              title: 'Liberar slot de dispositivo',
              body: `El dispositivo ${d.device} dejará de poder renovar su token (sigue funcionando hasta 7 días como máximo) y la clave recupera ese hueco.`,
              confirmLabel: 'Liberar slot', danger: true,
            });
            if (ok) act(`/admin/licences/${encodeURIComponent(l.code_hash)}/devices/${encodeURIComponent(d.device)}`, { method: 'DELETE' }, 'Slot liberado.');
          },
        }))))));
  }

  function detail(l) {
    const days = h('input', { type: 'number', min: 1, max: 3650, step: 1, value: 30, 'aria-label': 'Días a extender', class: 'days' });
    const base = encodeURIComponent(l.code_hash);
    const extend = h('form', {
      class: 'row', onsubmit: (e) => {
        e.preventDefault();
        const n = Number(days.value);
        if (!Number.isInteger(n) || n < 1 || n > 3650) { toast('Indica un número de días entre 1 y 3650.'); return; }
        act(`/admin/licences/${base}/extend`, { method: 'POST', body: { days: n } }, `Extendida ${n} días.`);
      },
    }, days, h('span', { class: 'hint-inline', text: 'días' }), h('button', { type: 'submit', class: 'btn', text: 'Extender' }));
    const toggle = l.revoked
      ? h('button', { type: 'button', class: 'btn', text: 'Reactivar', onclick: () => act(`/admin/licences/${base}/unrevoke`, { method: 'POST' }, 'Licencia reactivada.') })
      : h('button', {
        type: 'button', class: 'btn btn-danger', text: 'Revocar',
        onclick: async () => {
          const ok = await confirmAction({
            title: 'Revocar licencia',
            body: `La clave ${tokenLabel(l)} dejará de activarse; los dispositivos actuales siguen funcionando hasta que caduque su token (máx. 7 días). Se puede reactivar.`,
            confirmLabel: 'Revocar', danger: true,
          });
          if (ok) act(`/admin/licences/${base}/revoke`, { method: 'POST' }, 'Licencia revocada.');
        },
      });
    const delBtn = h('button', {
      type: 'button', class: 'btn btn-danger-solid', text: 'Eliminar token',
      onclick: async () => {
        const ok = await confirmAction({
          title: 'Eliminar token permanentemente',
          body: `Se eliminará la membresía ${tokenLabel(l)} y sus dispositivos vinculados de la base de datos. Esta acción no se puede deshacer.`,
          confirmLabel: 'Eliminar token', danger: true,
        });
        if (ok) act(`/admin/licences/${base}`, { method: 'DELETE' }, 'Token eliminado.');
      },
    });
    return h('div', { class: 'detail' },
      h('div', { class: 'detail-col' },
        h('h3', { text: 'Dispositivos' }), deviceTable(l)),
      h('div', { class: 'detail-col' },
        h('h3', { text: 'Acciones' }),
        h('div', { class: 'actions' }, extend, toggle, delBtn),
        h('dl', { class: 'facts' },
          h('dt', { text: 'Terminación' }), h('dd', { class: 'mono', text: l.code_tail ? `BLU-…-${l.code_tail}` : 'No registrada (clave previa)' }),
          h('dt', { text: 'Hash completo' }), h('dd', { class: 'mono wrap', text: l.code_hash }),
          h('dt', { text: 'Plataforma' }), h('dd', { text: sourceLabel(l) }),
          h('dt', { text: 'Total pagado' }), h('dd', { class: 'mono', text: formatPaid(l) }),
          h('dt', { text: 'Creada' }), h('dd', { text: fmtDate(l.created) }),
          h('dt', { text: 'Nota' }), h('dd', { text: l.note || 'Sin nota' }))));
  }

  function row(l) {
    const st = stateOf(l);
    const open = s.open.has(l.code_hash);
    const dl = daysLeft(l.expires);
    const panelId = `lic-${l.code_hash.slice(0, 16)}`;
    const toggle = () => { if (open) s.open.delete(l.code_hash); else s.open.add(l.code_hash); render(); };
    return [
      h('tr', { class: `lic${open ? ' is-open' : ''}` },
        h('td', {}, h('button', {
          type: 'button', class: 'row-toggle mono', text: tokenLabel(l),
          'aria-expanded': String(open), 'aria-controls': panelId, onclick: toggle,
        })),
        h('td', {}, h('span', { class: `state state-${st.key}`, text: st.label })),
        h('td', { text: fmtDate(l.expires) }),
        h('td', { class: 'num', text: st.key === 'active' ? `${dl} d` : '–' }),
        h('td', { class: 'col-src', text: sourceLabel(l) }),
        h('td', { class: 'num mono', text: formatPaid(l) }),
        h('td', { class: 'col-note', text: l.note || '' }),
        h('td', { class: 'num', text: `${l.devices?.length ?? 0}/${SLOTS}` })),
      open ? h('tr', { class: 'detail-row', id: panelId }, h('td', { colspan: 8 }, detail(l))) : null,
    ];
  }

  function listBody() {
    if (s.error && !s.items.length) {
      return h('div', { class: 'state-box state-box-error', role: 'alert' },
        h('p', { text: s.error }),
        h('button', { type: 'button', class: 'btn', text: 'Reintentar', onclick: () => load() }));
    }
    if (s.loading && !s.items.length) return h('div', { class: 'state-box', role: 'status' }, h('p', { text: 'Cargando licencias…' }));
    if (!s.items.length) {
      return h('div', { class: 'state-box' }, h('p', {
        text: s.q ? `Ninguna licencia coincide con «${s.q}». Se busca por prefijo del hash o por texto de la nota.`
          : 'Todavía no hay licencias. Las compras llegan solas desde el Worker; para un regalo o un pago por otra vía, emite una clave manual.',
      }));
    }
    let shown = s.src ? s.items.filter((l) => sourceKey(l) === s.src) : s.items;
    if (s.stFilter) shown = shown.filter((l) => stateOf(l).key === s.stFilter);
    if (!shown.length) {
      return h('div', { class: 'state-box' },
        h('p', { text: `Ninguna de las ${s.items.length} licencias cargadas coincide con los filtros activos.${s.next ? ' Quedan más por cargar.' : ''}` }),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn', text: 'Limpiar filtros', onclick: () => { s.src = ''; s.stFilter = ''; render(); } }),
          s.next ? h('button', { type: 'button', class: 'btn', text: 'Cargar más', disabled: s.loading, onclick: () => load({ more: true }) }) : null));
    }
    const toggleSort = (col) => {
      if (s.sortBy === col) s.sortDir = s.sortDir === 'asc' ? 'desc' : 'asc';
      else { s.sortBy = col; s.sortDir = ['expires', 'paid', 'devices', 'created'].includes(col) ? 'desc' : 'asc'; }
      render();
    };
    const sortHeader = (label, col, cls = '') => {
      const active = s.sortBy === col;
      const arrow = active ? (s.sortDir === 'asc' ? ' ▲' : ' ▼') : '';
      return h('th', { scope: 'col', class: cls, 'aria-sort': active ? (s.sortDir === 'asc' ? 'ascending' : 'descending') : 'none' },
        h('button', { type: 'button', class: `th-sort${active ? ' is-sorted' : ''}`, text: label + arrow, onclick: () => toggleSort(col) }));
    };
    const dir = s.sortDir === 'asc' ? 1 : -1;
    const sorted = [...shown].sort((a, b) => {
      switch (s.sortBy) {
        case 'token': return tokenLabel(a).localeCompare(tokenLabel(b)) * dir;
        case 'state': return stateOf(a).label.localeCompare(stateOf(b).label) * dir;
        case 'expires': return ((a.expires ?? 0) - (b.expires ?? 0)) * dir;
        case 'source': return sourceLabel(a).localeCompare(sourceLabel(b)) * dir;
        case 'paid': return (((a.paid_usd_cents ?? 0) * 1000 + (a.paid_ars_cents ?? 0)) - ((b.paid_usd_cents ?? 0) * 1000 + (b.paid_ars_cents ?? 0))) * dir;
        case 'note': return String(a.note || '').localeCompare(String(b.note || '')) * dir;
        case 'devices': return ((a.devices?.length ?? 0) - (b.devices?.length ?? 0)) * dir;
        default: return ((a.created ?? 0) - (b.created ?? 0)) * dir;
      }
    });
    return h('div', { class: `tbl-wrap${s.loading ? ' is-loading' : ''}`, 'aria-busy': String(s.loading) },
      h('table', { class: 'tbl' },
        h('thead', {}, h('tr', {}, [
          sortHeader('Token', 'token'),
          sortHeader('Estado', 'state'),
          sortHeader('Caduca', 'expires'),
          sortHeader('Restan', 'expires', 'num'),
          sortHeader('Plataforma', 'source', 'col-src'),
          sortHeader('Pagado', 'paid', 'num'),
          sortHeader('Nota', 'note', 'col-note'),
          sortHeader('Disp.', 'devices', 'num'),
        ])),
        h('tbody', {}, sorted.flatMap(row))),
      s.error ? h('p', { class: 'error pad', role: 'alert', text: s.error }) : null,
      s.next ? h('div', { class: 'more' }, h('button', {
        type: 'button', class: 'btn', text: s.loading ? 'Cargando…' : 'Cargar más', disabled: s.loading, onclick: () => load({ more: true }),
      })) : null);
  }

  function render() {
    // Keep the search box (and its focus) across renders.
    const search = root.querySelector('#blu-search') ?? h('input', {
      id: 'blu-search', type: 'search', placeholder: 'Terminación del token (4 chars), hash o nota…', autocomplete: 'off', spellcheck: 'false',
      value: s.q,
      oninput: (e) => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => { s.q = e.target.value.trim(); load(); }, 300);
      },
    });
    const hadFocus = document.activeElement === search;
    fill(root,
      h('header', { class: 'view-head' },
        h('div', {}, h('h1', { text: 'Membresías BLU' }),
          h('p', { class: 'hint', text: 'Identificadas por los últimos 4 caracteres del token, plataforma de pago y total abonado. Cada clave admite 2 dispositivos.' })),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn', text: 'Actualizar', disabled: s.loading, onclick: () => load() }),
          h('button', { type: 'button', class: 'btn btn-primary', text: 'Emitir clave manual', onclick: openIssue }))),
      workerConfigured ? null : h('p', { class: 'notice', role: 'status', text: 'La URL del Worker es un marcador (WORKER_BASE en blu.js). Hasta configurarla, esta sección no puede cargar datos.' }),
      statsStrip(),
      h('div', { class: 'list-bar' },
        h('div', { class: 'list-search' }, h('label', { for: 'blu-search', class: 'sr-only', text: 'Buscar licencias' }), search),
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Estado' },
          [['', 'Todos'], ['active', 'Activas'], ['expired', 'Caducadas'], ['revoked', 'Revocadas']].map(([k, label]) => h('button', {
            type: 'button', text: label, 'aria-pressed': String(s.stFilter === k), onclick: () => { s.stFilter = k; render(); },
          }))),
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Plataforma de pago' },
          [['', 'Todas'], ['paypal', 'PayPal'], ['mercadopago', 'MercadoPago'], ['manual', 'Manual']].map(([k, label]) => h('button', {
            type: 'button', text: label, 'aria-pressed': String(s.src === k), onclick: () => { s.src = k; render(); },
          })))),
      listBody());
    if (hadFocus) search.focus();
  }

  // ── Issue dialog ─────────────────────────────────────────────────────────
  const dlg = document.getElementById('issue-dialog');
  const issueForm = document.getElementById('issue-form');
  const issueResult = document.getElementById('issue-result');
  const issueStatus = document.getElementById('issue-status');

  function openIssue() {
    issueForm.reset();
    issueForm.hidden = false;
    issueResult.hidden = true;
    issueStatus.hidden = true;
    document.getElementById('issue-days').value = '365';
    dlg.showModal();
    document.getElementById('issue-days').focus();
  }

  issueForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const days = Number(document.getElementById('issue-days').value);
    const note = document.getElementById('issue-note').value.trim();
    if (!Number.isInteger(days) || days < 1 || days > 3650) { issueStatus.hidden = false; issueStatus.textContent = 'Los días deben ser un entero entre 1 y 3650.'; return; }
    const submit = document.getElementById('issue-submit');
    submit.disabled = true;
    issueStatus.hidden = true;
    try {
      const { code, member_exp: exp } = await api('/admin/licences', { method: 'POST', body: { days, ...(note ? { note } : {}) } });
      issueForm.hidden = true;
      issueResult.hidden = false;
      document.getElementById('issue-code').textContent = code;
      document.getElementById('issue-exp').textContent = `Válida hasta ${fmtDate(exp)}.`;
      document.getElementById('issue-copy').focus();
      load();
    } catch (err) {
      issueStatus.hidden = false;
      issueStatus.textContent = err.message;
    } finally { submit.disabled = false; }
  });

  document.getElementById('issue-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(document.getElementById('issue-code').textContent);
      toast('Clave copiada.');
    } catch { toast('No se pudo copiar: selecciona la clave y cópiala a mano.'); }
  });
  for (const id of ['issue-cancel', 'issue-done']) document.getElementById(id).addEventListener('click', () => dlg.close());
  // The code is not recoverable once the dialog closes, so wipe it from the DOM.
  dlg.addEventListener('close', () => { document.getElementById('issue-code').textContent = ''; });

  return {
    show: () => { if (!s.stats && !s.loading) load(); else render(); },
    reset: () => { s.seq++; s.items = []; s.stats = null; s.loading = false; s.error = null; s.open.clear(); s.q = ''; s.src = ''; root.replaceChildren(); },
  };
}
