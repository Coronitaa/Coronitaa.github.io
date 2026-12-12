// "Comunidad": admin moderation view for community compatibility reports, tracked GitHub issues, and cooldowns.
import { h, fill, confirmAction } from './dom.js';
import { WORKER_BASE } from './blu.js';

const PAGE = 40;

const OUTCOME_LABELS = {
  perfect: { key: 'active', label: 'Perfecto' },
  issues: { key: 'expired', label: 'Con fallos' },
  broken: { key: 'revoked', label: 'No funciona' },
};

const EMULATOR_LABELS = {
  refix_mixed: 'ReFix Mixed',
  refix_lan: 'ReFix LAN',
  refix_legacy: 'Online Legacy',
  other: 'Otro',
};

const SOURCE_LABELS = {
  own: 'Copia propia',
  bluestar_explore: 'BlueStar Explore',
  bluestar_import: 'Importado a BlueStar',
};

const fmtDateTime = (t) => new Date(t * 1000).toLocaleString('es', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

export function createCommunityAdminView({ root, getToken, onUnauthorized, toast }) {
  const s = {
    q: '',
    outcome: '',
    emulator: '',
    source: '',
    hasIssue: false,
    hasSuggestion: false,
    sortBy: 'created',
    sortDir: 'desc',
    items: [],
    nextOffset: null,
    stats: null,
    loading: false,
    error: null,
    open: new Set(),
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
      if (s.outcome) qs.set('outcome', s.outcome);
      if (s.emulator) qs.set('emulator', s.emulator);
      if (s.source) qs.set('source', s.source);
      if (s.hasIssue) qs.set('hasIssue', '1');
      if (s.hasSuggestion) qs.set('hasSuggestion', '1');
      if (more && s.nextOffset != null) qs.set('offset', String(s.nextOffset));

      const [page, stats] = await Promise.all([
        api(`/admin/community/reports?${qs}`),
        more ? s.stats : api('/admin/community/stats'),
      ]);
      if (seq !== s.seq) return;
      s.items = more ? [...s.items, ...(page.items || [])] : (page.items || []);
      s.nextOffset = page.hasMore ? page.nextOffset : null;
      s.stats = stats;
    } catch (err) {
      if (seq !== s.seq) return;
      s.error = err.message;
    }
    s.loading = false;
    render();
  }

  async function act(path, opts, okMsg) {
    try {
      await api(path, opts);
      toast(okMsg);
      await load();
    } catch (err) {
      toast(err.message);
    }
  }

  function statsStrip() {
    const st = s.stats;
    const cell = (label, value, hint) => h('div', { class: 'stat' },
      h('dt', { text: label }),
      h('dd', { text: st ? String(value) : '–', title: hint }));
    return h('dl', { class: 'stats', 'aria-label': 'Resumen de comunidad' },
      cell('Reportes', st?.totalReports ?? 0),
      cell('Juegos', st?.uniqueGames ?? 0),
      cell('Issues abiertos', st ? `${st.openIssues}/${st.totalIssues}` : '–', 'Abiertos / Totales'),
      cell('Valoración', st?.avgRating != null ? `${st.avgRating}/5` : '–', st?.ratingCount ? `${st.ratingCount} votos` : 'Sin votos'),
      cell('Sugerencias', st?.suggestionsCount ?? 0),
      cell('Bloqueos 6h', st?.activeCooldowns ?? 0, 'Límites activos por IP/juego'));
  }

  function noteBlock(title, text, meta) {
    const revDlg = document.getElementById('review-dialog');
    const preview = h('p', { class: 'comm-note-box comm-note-box--clamp', text });
    const btn = revDlg
      ? h('button', {
          type: 'button',
          class: 'btn btn-quiet rev-more-btn',
          text: 'Ver completo',
          onclick: () => {
            document.getElementById('review-dialog-title').textContent = title;
            document.getElementById('review-dialog-meta').textContent = meta;
            document.getElementById('review-dialog-body').textContent = text;
            revDlg.showModal();
          },
        })
      : null;
    return [h('h3', { text: title }), preview, btn];
  }

  function renderDiagnostics(r) {
    const blocks = [];
    const meta = `${r.game_name} (AppID ${r.app_id})`;
    const rx = r.refix_details;
    if (rx && typeof rx === 'object') {
      const answers = rx.answers && typeof rx.answers === 'object' ? rx.answers : {};
      const entries = Object.entries(answers);
      if (entries.length) {
        blocks.push(
          h('h3', { text: 'Diagnóstico ReFix' }),
          h('dl', { class: 'facts' }, entries.flatMap(([k, v]) => {
            const val = typeof v === 'object' && v !== null ? `${v.value || ''}${v.comment ? ` (${v.comment})` : ''}` : String(v);
            return [h('dt', { text: k }), h('dd', { class: 'mono wrap', text: val })];
          }))
        );
      }
      if (rx.cloudService || rx.cloudProblem) {
        blocks.push(h('p', { class: 'hint wrap', text: `Nube: ${rx.cloudService || 'N/A'} | ${rx.cloudProblem || ''}` }));
      }
      if (rx.extraComments) {
        blocks.push(...noteBlock('Comentarios extra (ReFix)', rx.extraComments, meta));
      }
    }

    const bs = r.bluestar_details;
    if (bs && typeof bs === 'object') {
      const cats = Array.isArray(bs.categories) ? bs.categories : [];
      const mods = Array.isArray(bs.modSubcategories) ? bs.modSubcategories : [];
      if (cats.length || bs.details) {
        blocks.push(
          h('h3', { text: 'Diagnóstico BlueStar' }),
          cats.length ? h('p', { class: 'mono wrap', text: `Categorías: ${cats.join(', ')}` }) : null,
          mods.length ? h('p', { class: 'mono wrap', text: `Mods: ${mods.join(', ')}` }) : null,
          ...(bs.details ? noteBlock('Detalles (BlueStar)', bs.details, meta) : [])
        );
      }
    }

    if (r.suggestion) {
      blocks.push(...noteBlock('Sugerencia (independiente del bug)', r.suggestion, meta));
    }

    return blocks.filter(Boolean);
  }

  function renderIssues(r) {
    const list = Array.isArray(r.issues) ? r.issues : [];
    if (!list.length && !r.refix_issue_url && !r.bluestar_issue_url) {
      return h('p', { class: 'empty', text: 'Este reporte no generó issues en GitHub.' });
    }
    if (!list.length) {
      return h('div', { class: 'row' },
        r.refix_issue_url ? h('a', { class: 'btn', href: r.refix_issue_url, target: '_blank', rel: 'noopener noreferrer', text: 'Issue ReFix' }) : null,
        r.bluestar_issue_url ? h('a', { class: 'btn', href: r.bluestar_issue_url, target: '_blank', rel: 'noopener noreferrer', text: 'Issue BlueStar' }) : null);
    }
    return h('div', { class: 'comm-iss-list' }, list.map((iss) => {
      const nextState = iss.state === 'open' ? 'closed' : 'open';
      return h('div', { class: 'comm-iss-row' },
        h('div', {},
          h('span', { class: `state state-${iss.state === 'open' ? 'active' : 'expired'}`, text: iss.state === 'open' ? 'Abierto' : 'Cerrado' }),
          ' ',
          h('a', { href: iss.issue_url, target: '_blank', rel: 'noopener noreferrer', text: `${iss.repo} #${iss.issue_number}` }),
          h('span', { class: 'hint-inline', text: ` (${iss.category})` })),
        h('button', {
          type: 'button',
          class: 'btn btn-quiet',
          text: iss.state === 'open' ? 'Marcar cerrado' : 'Reabrir',
          onclick: () => act(`/admin/community/issues/${iss.id}/state`, { method: 'POST', body: { state: nextState } }, `Issue #${iss.issue_number} marcado como ${nextState === 'open' ? 'abierto' : 'cerrado'}.`),
        }));
    }));
  }

  function detail(r) {
    const deleteBtn = h('button', {
      type: 'button',
      class: 'btn btn-danger',
      text: 'Eliminar reporte',
      onclick: async () => {
        const ok = await confirmAction({
          title: 'Eliminar reporte de comunidad',
          body: `Se borrará el reporte de «${r.game_name}» (AppID ${r.app_id}) y se recalculará automáticamente el puntaje del juego. Los issues ya creados en GitHub no se borran automáticamente.`,
          confirmLabel: 'Eliminar reporte',
          danger: true,
        });
        if (ok) act(`/admin/community/reports/${encodeURIComponent(r.id)}`, { method: 'DELETE' }, 'Reporte eliminado y puntaje recalculado.');
      },
    });

    return h('div', { class: 'detail' },
      h('div', { class: 'detail-col' },
        h('h3', { text: 'Issues en GitHub' }),
        renderIssues(r),
        ...renderDiagnostics(r)),
      h('div', { class: 'detail-col' },
        h('h3', { text: 'Metadatos y contacto' }),
        h('dl', { class: 'facts' },
          h('dt', { text: 'ID reporte' }), h('dd', { class: 'mono wrap', text: r.id }),
          h('dt', { text: 'Fecha' }), h('dd', { text: fmtDateTime(r.created) }),
          h('dt', { text: 'Origen' }), h('dd', { text: `${SOURCE_LABELS[r.source] ?? r.source}${r.platform ? ` (${r.platform})` : ''}` }),
          h('dt', { text: 'Emulador' }), h('dd', { text: `${EMULATOR_LABELS[r.emulator] ?? r.emulator}${r.refix_version ? ` · ${r.refix_version}` : ''}${r.emulator_other ? ` (${r.emulator_other})` : ''}` }),
          r.preset_name || r.preset_id ? h('dt', { text: 'Preset curado' }) : null,
          r.preset_name || r.preset_id ? h('dd', { text: r.preset_name || r.preset_id }) : null,
          r.bluestar_version || r.bluestar_outcome ? h('dt', { text: 'BlueStar' }) : null,
          r.bluestar_version || r.bluestar_outcome ? h('dd', { text: `${r.bluestar_version || '–'} · ${r.bluestar_outcome || '–'}` }) : null,
          h('dt', { text: 'GitHub' }), h('dd', { class: 'mono', text: r.contact_github ? `@${r.contact_github}` : '–' }),
          h('dt', { text: 'Email (privado)' }), h('dd', { class: 'mono wrap', text: r.contact_email || '–' })),
        h('div', { class: 'actions', style: 'margin-top: 14px;' }, deleteBtn)));
  }

  function toggleSort(col) {
    if (s.sortBy === col) s.sortDir = s.sortDir === 'asc' ? 'desc' : 'asc';
    else { s.sortBy = col; s.sortDir = col === 'created' ? 'desc' : 'asc'; }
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
        case 'game': return String(a.game_name || '').localeCompare(String(b.game_name || '')) * dir;
        case 'outcome': return String(a.refix_outcome || a.bluestar_outcome || '').localeCompare(String(b.refix_outcome || b.bluestar_outcome || '')) * dir;
        case 'emulator': return `${a.emulator || ''} ${a.refix_version || ''}`.localeCompare(`${b.emulator || ''} ${b.refix_version || ''}`) * dir;
        case 'issue': {
          const ai = (a.refix_issue_url || a.bluestar_issue_url || a.issues?.length) ? 1 : 0;
          const bi = (b.refix_issue_url || b.bluestar_issue_url || b.issues?.length) ? 1 : 0;
          return (ai - bi) * dir;
        }
        default: return ((a.created ?? 0) - (b.created ?? 0)) * dir;
      }
    });
  }

  function row(r) {
    const open = s.open.has(r.id);
    const panelId = `rep-${r.id.slice(0, 12)}`;
    const out = OUTCOME_LABELS[r.refix_outcome] ?? (r.bluestar_outcome === 'issues' ? { key: 'expired', label: 'Fallo BS' } : { key: 'active', label: 'Registro' });
    const hasIss = Boolean(r.refix_issue_url || r.bluestar_issue_url || r.issues?.length);
    const toggle = () => { if (open) s.open.delete(r.id); else s.open.add(r.id); render(); };
    return [
      h('tr', { class: `lic${open ? ' is-open' : ''}` },
        h('td', {}, h('button', {
          type: 'button',
          class: 'row-toggle',
          text: `${r.game_name}`,
          'aria-expanded': String(open),
          'aria-controls': panelId,
          onclick: toggle,
        }), h('div', { class: 'mono hint-inline', text: `AppID ${r.app_id}${r.preset_name ? ` · ${r.preset_name}` : ''}` })),
        h('td', {}, h('span', { class: `state state-${out.key}`, text: out.label })),
        h('td', { class: 'mono', text: `${EMULATOR_LABELS[r.emulator] ?? r.emulator}${r.refix_version ? ` ${r.refix_version}` : ''}` }),
        h('td', { text: hasIss ? 'Sí' : '–' }),
        h('td', { text: fmtDateTime(r.created) })),
      open ? h('tr', { class: 'detail-row', id: panelId }, h('td', { colspan: 5 }, detail(r))) : null,
    ];
  }

  function listBody() {
    if (s.error && !s.items.length) {
      return h('div', { class: 'state-box state-box-error', role: 'alert' },
        h('p', { text: s.error }),
        h('button', { type: 'button', class: 'btn', text: 'Reintentar', onclick: () => load() }));
    }
    if (s.loading && !s.items.length) return h('div', { class: 'state-box', role: 'status' }, h('p', { text: 'Cargando reportes de comunidad…' }));
    if (!s.items.length) {
      return h('div', { class: 'state-box' }, h('p', {
        text: (s.q || s.outcome || s.emulator || s.source || s.hasIssue || s.hasSuggestion)
          ? 'Ningún reporte coincide con los filtros actuales.'
          : 'Todavía no hay reportes de comunidad registrados en D1.',
      }));
    }
    return h('div', { class: `tbl-wrap${s.loading ? ' is-loading' : ''}`, 'aria-busy': String(s.loading) },
      h('table', { class: 'tbl' },
        h('thead', {}, h('tr', {}, [
          sortHeader('Juego', 'game'),
          sortHeader('Resultado', 'outcome'),
          sortHeader('Emulador / Ver.', 'emulator'),
          sortHeader('Issue', 'issue'),
          sortHeader('Fecha', 'created'),
        ])),
        h('tbody', {}, sortedItems().flatMap(row))),
      s.nextOffset != null ? h('div', { class: 'more' }, h('button', {
        type: 'button', class: 'btn', text: s.loading ? 'Cargando…' : 'Cargar más', disabled: s.loading, onclick: () => load({ more: true }),
      })) : null);
  }

  function render() {
    const search = root.querySelector('#comm-admin-search') ?? h('input', {
      id: 'comm-admin-search',
      type: 'search',
      placeholder: 'Juego, AppID, preset, @github o email…',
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
          h('h1', { text: 'Comunidad y reportes' }),
          h('p', { class: 'hint', text: 'Moderación de reportes de compatibilidad, sugerencias, issues de GitHub y límites de envío.' })),
        h('div', { class: 'row' },
          h('button', {
            type: 'button', class: 'btn btn-quiet', text: 'Limpiar bloqueos 6h',
            onclick: async () => {
              const ok = await confirmAction({
                title: 'Limpiar bloqueos de 6 horas',
                body: 'Se eliminarán todos los bloqueos activos por IP y juego para permitir nuevos reportes de prueba.',
                confirmLabel: 'Limpiar bloqueos',
              });
              if (ok) act('/admin/community/cooldowns', { method: 'DELETE' }, 'Bloqueos de 6h limpiados.');
            },
          }),
          h('button', { type: 'button', class: 'btn btn-primary', text: 'Actualizar', disabled: s.loading, onclick: () => load() }))),
      statsStrip(),
      h('div', { class: 'list-bar' },
        h('div', { class: 'list-search' }, h('label', { for: 'comm-admin-search', class: 'sr-only', text: 'Buscar reportes' }), search),
        h('div', { class: 'row' },
          mkSelect('comm-f-outcome', 'Resultado', s.outcome, [
            ['', 'Todos los resultados'], ['perfect', 'Perfecto'], ['issues', 'Con fallos'], ['broken', 'No funciona'], ['bs_issues', 'Fallos BlueStar'],
          ], (v) => { s.outcome = v; }),
          mkSelect('comm-f-emu', 'Emulador', s.emulator, [
            ['', 'Todos los emuladores'], ['refix_mixed', 'ReFix Mixed'], ['refix_lan', 'ReFix LAN'], ['refix_legacy', 'Online Legacy'], ['other', 'Otro'],
          ], (v) => { s.emulator = v; }),
          mkSelect('comm-f-src', 'Origen', s.source, [
            ['', 'Todos los orígenes'], ['own', 'Copia propia'], ['bluestar_explore', 'BlueStar Explore'], ['bluestar_import', 'Importado'],
          ], (v) => { s.source = v; })),
        h('div', { class: 'seg', role: 'group', 'aria-label': 'Filtros rápidos' },
          h('button', { type: 'button', text: 'Con issue', 'aria-pressed': String(s.hasIssue), onclick: () => { s.hasIssue = !s.hasIssue; load(); } }),
          h('button', { type: 'button', text: 'Con sugerencia', 'aria-pressed': String(s.hasSuggestion), onclick: () => { s.hasSuggestion = !s.hasSuggestion; load(); } }))),
      listBody());

    if (hadFocus) search.focus();
  }

  return {
    show: () => { if (!s.stats && !s.loading) load(); else render(); },
    reset: () => {
      s.seq++;
      s.items = [];
      s.stats = null;
      s.loading = false;
      s.error = null;
      s.open.clear();
      s.q = '';
      s.outcome = '';
      s.emulator = '';
      s.source = '';
      s.hasIssue = false;
      s.hasSuggestion = false;
      root.replaceChildren();
    },
  };
}
