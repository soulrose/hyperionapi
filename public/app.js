// Hyperion UI — plain JS, no build step.
import { t, tr, applyDom, lang, setLang } from './i18n.js';
import { THEMES, currentTheme, applyTheme } from './themes.js';
import { findTables, xmlToObject, columnsOf, flatRow, filterRows, sortRows, copyValues, toTsv } from './table.js';
import { initVarHints } from './varhint.js';

applyDom();

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const store = {
  get: (k) => { try { return localStorage.getItem(`hyperion.${k}`); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(`hyperion.${k}`, v); } catch {} },
};

const state = { tree: null, env: null, req: null, result: null, schema: null, logs: [], root: null };

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok) throw new Error(tr(data.error ?? `HTTP ${res.status}`));
  return data;
}

// ---------- highlighting ----------
const GQL = /(#[^\n]*)|("""[\s\S]*?"""|"(?:\\.|[^"\\\n])*")|(\{\{[^}]*\}\})|(\$[A-Za-z_]\w*)|\b(query|mutation|subscription|fragment|on|true|false|null)\b|(:\s*)(\[?[A-Z]\w*)|(-?\d+(?:\.\d+)?)/g;
function hlGraphQL(src) {
  let out = '';
  let last = 0;
  for (const m of src.matchAll(GQL)) {
    out += esc(src.slice(last, m.index));
    const [all, com, str, tpl, v, kw, colon, type, num] = m;
    if (com) out += `<span class="t-com">${esc(com)}</span>`;
    else if (str) out += `<span class="t-str">${esc(str)}</span>`;
    else if (tpl) out += `<span class="t-tpl">${esc(tpl)}</span>`;
    else if (v) out += `<span class="t-var">${esc(v)}</span>`;
    else if (kw) out += `<span class="t-kw">${kw}</span>`;
    else if (type) out += `${esc(colon)}<span class="t-type">${esc(type)}</span>`;
    else if (num) out += `<span class="t-num">${num}</span>`;
    else out += esc(all);
    last = m.index + all.length;
  }
  return out + esc(src.slice(last)) + '\n';
}

const JSONRE = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
function hlJSON(src) {
  let out = '';
  let last = 0;
  for (const m of src.matchAll(JSONRE)) {
    out += esc(src.slice(last, m.index));
    const [all, str, colon, lit, num] = m;
    if (str && colon) out += `<span class="t-key">${esc(str)}</span>${colon}`;
    else if (str) out += `<span class="t-str">${esc(str).replace(/\{\{[^}]*\}\}/g, (t) => `<span class="t-tpl">${t}</span>`)}</span>`;
    else if (lit) out += `<span class="t-kw">${lit}</span>`;
    else if (num) out += `<span class="t-num">${num}</span>`;
    last = m.index + all.length;
  }
  return out + esc(src.slice(last)) + '\n';
}

// scripts: comments, strings, keywords, the script API ($test, $res, pm, …) and numbers
const JSRE = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\b(const|let|var|if|else|return|await|async|function|new|true|false|null|undefined|of|in|for)\b|(\$\w+|\bpm\b)|(\b\d+(?:\.\d+)?\b)/g;
function hlJS(src) {
  let out = '';
  let last = 0;
  for (const m of src.matchAll(JSRE)) {
    out += esc(src.slice(last, m.index));
    const [all, comment, str, kw, api, num] = m;
    const cls = comment ? 't-cmt' : str ? 't-str' : kw ? 't-kw' : api ? 't-key' : num ? 't-num' : '';
    out += `<span class="${cls}">${esc(all)}</span>`;
    last = m.index + all.length;
  }
  return out + esc(src.slice(last)) + '\n';
}

// XML (SOAP envelopes, XML responses): tags, attributes, attribute values, text, comments, {{variables}}
const XMLRE = /(<!--[\s\S]*?(?:-->|$))|(<!\[CDATA\[[\s\S]*?(?:\]\]>|$))|(<[?!][^<>]*>?)|(<\/?)([\w:.-]+)([^<>]*?)(\/?>)|(\{\{[^}]*\}\})|(&#?\w+;)/g;
const ATTRRE = /([\w:.-]+)(\s*=\s*)("[^"]*"?|'[^']*'?)/g;
const tplIn = (s) => esc(s).replace(/\{\{[^}]*\}\}/g, (m) => `<span class="t-tpl">${m}</span>`);
function hlAttrs(src) {
  let out = '';
  let last = 0;
  for (const m of src.matchAll(ATTRRE)) {
    out += esc(src.slice(last, m.index));
    out += `<span class="t-attr">${esc(m[1])}</span>${esc(m[2])}<span class="t-str">${tplIn(m[3])}</span>`;
    last = m.index + m[0].length;
  }
  return out + esc(src.slice(last));
}
function hlXML(src) {
  let out = '';
  let last = 0;
  for (const m of src.matchAll(XMLRE)) {
    out += esc(src.slice(last, m.index));
    const [all, com, cdata, decl, open, name, attrs, close, tpl, ent] = m;
    if (com) out += `<span class="t-com">${esc(com)}</span>`;
    else if (cdata) out += `<span class="t-str">${tplIn(cdata)}</span>`;
    else if (decl) out += `<span class="t-cmt">${esc(decl)}</span>`;
    else if (name) out += `<span class="t-punc">${esc(open)}</span><span class="t-tag">${esc(name)}</span>${hlAttrs(attrs)}<span class="t-punc">${esc(close)}</span>`;
    else if (tpl) out += `<span class="t-tpl">${esc(tpl)}</span>`;
    else if (ent) out += `<span class="t-num">${esc(ent)}</span>`;
    last = m.index + all.length;
  }
  return out + esc(src.slice(last)) + '\n';
}

// a response body that is XML: by its Content-Type, else by how it starts (never HTML pages)
function isXmlBody(text, headers = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 2_000_000) return false;
  const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? '';
  if (/html/i.test(ct)) return false;
  if (/xml/i.test(ct)) return /^\s*</.test(text);
  return /^\s*<(\?xml\b|[\w.-]+:Envelope\b)/.test(text);
}

// one element per line, an element holding only text stays on one line; whitespace-only text is dropped
function prettyXML(src) {
  const tokens = src.match(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]+>|[^<]+/g) ?? [];
  const isOpen = (s) => /^<[^/!?]/.test(s) && !/\/>$/.test(s);
  const isClose = (s) => /^<\//.test(s);
  const isText = (s) => !s.startsWith('<') || s.startsWith('<![CDATA[');
  const lines = [];
  let depth = 0;
  const pad = () => '  '.repeat(Math.max(depth, 0));
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (isText(tok) && !tok.trim()) continue;
    if (isClose(tok)) {
      depth--;
      lines.push(pad() + tok);
    } else if (isOpen(tok)) {
      const next = tokens[i + 1];
      const after = tokens[i + 2];
      if (next && isClose(next)) {
        lines.push(pad() + tok + next); // <a></a>
        i += 1;
      } else if (next && isText(next) && after && isClose(after)) {
        lines.push(pad() + tok + next.trim() + after); // <a>text</a>
        i += 2;
      } else {
        lines.push(pad() + tok);
        depth++;
      }
    } else lines.push(pad() + tok.trim());
  }
  return lines.join('\n');
}

// personal data in XML: the text of an element whose local name is a masked field (same rule as JSON)
function maskXML(text, fields) {
  if (!fields?.length) return text;
  const set = new Set(fields.map((f) => f.toLowerCase()));
  return text.replace(/<((?:[\w.-]+:)?([\w.-]+))(\s[^<>]*)?>([^<]+)<\/\1\s*>/g, (all, tag, local, attrs = '', value) =>
    set.has(local.toLowerCase()) && value.trim() ? `<${tag}${attrs}>${[...value].map((c, i) => (i === 0 || c === ' ' ? c : '●')).join('')}</${tag}>` : all,
  );
}

function bindEditor(textarea, code, hl) {
  const pre = code.parentElement;
  const paint = () => { code.innerHTML = hl(textarea.value); };
  textarea.addEventListener('input', paint);
  textarea.addEventListener('scroll', () => { pre.scrollTop = textarea.scrollTop; pre.scrollLeft = textarea.scrollLeft; });
  textarea.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.defaultPrevented) {
      e.preventDefault();
      insertText(textarea, '  ');
    }
  });
  return paint;
}

function insertText(ta, text, caretBack = 0) {
  const { selectionStart: s, selectionEnd: e } = ta;
  ta.setRangeText(text, s, e, 'end');
  ta.selectionStart = ta.selectionEnd = s + text.length - caretBack;
  ta.dispatchEvent(new Event('input'));
}

// realtime request kinds: the editor holds the message to send, the response pane a live message log
const RT = { WebSocketRequest: 'WebSocket', SocketIORequest: 'Socket.IO', GrpcRequest: 'gRPC' };
const isRt = (kind = state.req?.kind) => !!RT[kind];
const isGql = () => state.req?.kind === 'GraphQLRequest' || (state.req && !state.req.kind);
// SOAP: the editor holds the XML envelope, the SOAP bar the version / SOAPAction / WSDL operation
const isSoap = (kind = state.req?.kind) => kind === 'SoapRequest';

const paintQuery = bindEditor($('query'), $('queryHl'), (s) => (isSoap() ? hlXML(s) : isRt() ? hlJSON(s) : hlGraphQL(s)));
const paintVars = bindEditor($('vars'), $('varsHl'), hlJSON);
const paintPre = bindEditor($('preScript'), $('preScriptHl'), hlJS);
const paintPost = bindEditor($('postScript'), $('postScriptHl'), hlJS);

// ---------- masking (same rule as the CLI) ----------
function mask(value, fields) {
  if (!fields?.length) return value;
  const set = new Set(fields.map((f) => f.toLowerCase()));
  const walk = (v) => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [
        k,
        set.has(k.toLowerCase()) && x != null && typeof x !== 'object' ? [...String(x)].map((c, i) => (i === 0 || c === ' ' ? c : '●')).join('') : walk(x),
      ]));
    }
    return v;
  };
  return walk(value);
}

// ---------- time helpers ----------
const ago = (iso) => {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return t('just now');
  if (m < 60) return t('{m} min ago', { m });
  if (m < 1440) return t('{n} h ago', { n: Math.round(m / 60) });
  return t('{n} d ago', { n: Math.round(m / 1440) });
};
const kb = (n) => (n == null ? '' : n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
// personal-data fields hidden in flow results (each request's own collection list applies in the request view)
const DEFAULT_MASK = ['fullName', 'firstName', 'lastName', 'name', 'idCard', 'citizenId', 'phone', 'address'];

// ---------- tree + envs ----------
async function loadTree(pickFirst = true) {
  state.tree = await api('/api/tree');
  await renderProjects();
  document.body.classList.toggle('no-project', !!state.tree.noProject);
  if (state.tree.noProject) {
    state.req = null;
    document.body.classList.remove('protected');
    return;
  }
  $('projectName').textContent = state.tree.name;
  document.title = `${state.tree.name} — Hyperion API`;
  const saved = store.get(`env:${state.root}`);
  const hidden = hiddenEnvs();
  // the saved env, unless it was hidden since; else the project's default, else the first one shown
  const shown = state.tree.envs.filter((e) => !hidden.has(e.name));
  const initial = [saved, state.tree.defaultEnv].find((n) => shown.some((e) => e.name === n)) ?? shown[0]?.name ?? state.tree.defaultEnv;
  renderEnvs(initial);
  renderSide();
  await selectEnv(initial, false);
  if (!pickFirst && state.view === 'flow' && state.tree.flows?.some((f) => f.file === state.flowFile)) return openFlow(state.flowFile);
  if (!pickFirst && state.req && state.tree.requests.some((r) => r.file === state.req.file)) return openRequest(state.req.file);
  const want = store.get(`req:${state.root}`);
  const first = state.tree.requests.find((r) => r.file === want) ?? state.tree.requests[0];
  if (first) await openRequest(first.file);
}

const foldedCols = () => {
  try {
    return new Set(JSON.parse(store.get(`folded:${state.root}`) || '[]'));
  } catch {
    return new Set();
  }
};

/**
 * graphql | rest | soap | grpc | websocket: what _collection.yaml says, else what its requests are
 * (all REST → rest, all SOAP → soap, all gRPC → grpc, all WebSocket / Socket.IO → websocket).
 */
function colType(col) {
  if (SECTIONS.includes(col.type)) return col.type;
  const kinds = state.tree.requests.filter((r) => r.collectionDir === col.dir).map((r) => r.kind);
  const all = (...ks) => kinds.length && kinds.every((k) => ks.includes(k));
  if (all('GrpcRequest')) return 'grpc';
  if (all('SoapRequest')) return 'soap';
  if (all('WebSocketRequest', 'SocketIORequest', 'GrpcRequest') || col.type === 'realtime') return 'websocket';
  return all('HttpRequest') ? 'rest' : 'graphql';
}
const SECTIONS = ['graphql', 'rest', 'soap', 'grpc', 'websocket'];
const SECTION_LABEL = { graphql: 'GraphQL', rest: 'REST', soap: 'SOAP', grpc: 'gRPC', websocket: 'WebSocket' };
const COL_TYPES = SECTIONS.map((value) => ({ value, label: SECTION_LABEL[value] }));
// request kinds a new request can be in each collection type
const KINDS_OF = {
  graphql: [['GraphQLRequest', 'GraphQL'], ['HttpRequest', 'REST']],
  rest: [['HttpRequest', 'REST'], ['GraphQLRequest', 'GraphQL']],
  grpc: [['GrpcRequest', 'gRPC']],
  websocket: [['WebSocketRequest', 'WebSocket'], ['SocketIORequest', 'Socket.IO']],
  soap: [['SoapRequest', 'SOAP']],
};

function renderSide() {
  const q = $('filter').value.trim().toLowerCase();
  const tree = $('tree');
  tree.innerHTML = '';
  const cols = state.tree.collections ?? [];
  if (!cols.length) {
    tree.innerHTML = t('<p class="empty">No collections yet — create one, or Import from Postman</p>');
    return renderFlowList(q);
  }
  // one section per type: GraphQL, REST, gRPC, WebSocket (with Socket.IO)
  const ordered = SECTIONS.flatMap((t) => cols.filter((c) => colType(c) === t));
  let section = null;
  for (const col of ordered) {
    const reqs = state.tree.requests.filter((r) => r.collectionDir === col.dir && (!q || `${r.name} ${r.file}`.toLowerCase().includes(q)));
    if (q && !reqs.length) continue;
    if (colType(col) !== section) {
      section = colType(col);
      tree.insertAdjacentHTML('beforeend', `<div class="side-section ${section}">${SECTION_LABEL[section]}</div>`);
    }
    const g = document.createElement('div');
    g.className = 'group';
    // fold / unfold a collection (remembered per project); searching shows matches even in folded ones
    const folded = foldedCols().has(col.dir) && !q;
    g.className = `group${folded ? ' folded' : ''}`;
    g.innerHTML = `<div class="group-head"><button class="col-fold" aria-expanded="${!folded}" title="${t('Collapse / expand {name}', { name: esc(col.name) })}"><h3 title="${esc(col.dir)}">${esc(col.name)}</h3><small>${reqs.length}</small></button><button class="icon-btn col-settings" title="${t('Settings')} — ${t('Name, type, URL, auth, headers and delete for {name}', { name: esc(col.name) })}" aria-label="${t('Settings')}">${ICON.settings}</button><button class="icon-btn col-add" title="${t('Add a request to {name}', { name: esc(col.name) })}" aria-label="+ request">${ICON.add}</button><button class="icon-btn col-export" title="${t('Export')} — ${t('Save {name} (every request, its settings, no secrets) as a .hyperion.json file', { name: esc(col.name) })}" aria-label="${t('Export')}">${ICON.export}</button></div>`;
    g.querySelector('.col-fold').onclick = () => {
      const set = foldedCols();
      set.has(col.dir) ? set.delete(col.dir) : set.add(col.dir);
      store.set(`folded:${state.root}`, JSON.stringify([...set]));
      renderSide();
    };
    g.querySelector('.col-settings').onclick = () => editCollection(col);
    g.querySelector('.col-add').onclick = () => newRequest(col);
    g.querySelector('.col-export').onclick = () => exportFiles([col.dir], col.name);
    if (folded) {
      tree.append(g);
      continue;
    }
    if (!reqs.length) {
      g.insertAdjacentHTML('beforeend', t('<p class="group-empty">Empty — <button>add the first request</button></p>'));
      g.querySelector('.group-empty button').onclick = () => newRequest(col);
    }
    let folder = null;
    for (const r of reqs) {
      const f = r.file.slice(col.dir.length + 1).split('/').slice(0, -1).join('/');
      if (f && f !== folder) {
        const fh = document.createElement('div');
        fh.className = 'folder';
        fh.innerHTML = `<span>${esc(f.replaceAll('/', ' / '))}</span><button class="icon-btn" title="${t('Split this folder into a new collection')}">${t('Split')}</button>`;
        fh.querySelector('button').onclick = () => splitFolder(col, f);
        g.append(fh);
      }
      folder = f;
      const b = document.createElement('button');
      b.className = 'req';
      b.dataset.file = r.file;
      const op = isSoap(r.kind) ? 'SOAP' : r.op;
      b.innerHTML = `<span class="op ${esc(op)}${RT[r.kind] ? ' rt' : ''}">${esc(op === 'mutation' ? 'mut' : op === 'query' ? 'qry' : op)}</span><span>${esc(r.name)}</span>`;
      b.onclick = () => openRequest(r.file);
      if (state.req?.file === r.file) b.setAttribute('aria-current', 'true');
      g.append(b);
    }
    tree.append(g);
  }
  renderFlowList(q);
}

// ---------- projects ----------
async function renderProjects() {
  const p = await api('/api/projects');
  state.root = p.current;
  state.projects = p;
  const list = p.projects.length ? p.projects : p.current ? [{ root: p.current, name: state.tree?.name ?? p.current }] : [];
  if (!p.current) $('projectName').textContent = t('No project open');
  const item = (pr) => `<button role="menuitem" data-root="${esc(pr.root)}"${pr.root === p.current ? ' aria-current="true"' : ''}><span>${esc(pr.name)}</span><small>${esc(pr.root)}</small></button>`;
  $('projectMenu').innerHTML = list.map(item).join('') + (list.length ? '<hr>' : '') +
    `<button role="menuitem" data-act="open"><span>${t('Open folder…')}</span></button><button role="menuitem" data-act="new"><span>${t('New project…')}</span></button><button role="menuitem" data-act="importProject"><span>${t('Import project…')}</span></button>${p.current ? `<button role="menuitem" data-act="exportProject"><span>${t('Export project')}</span></button>` : ''}<hr><button role="menuitem" data-act="about"><span>${t('About Hyperion')}</span></button>`;
  $('recent').innerHTML = p.projects.map((pr) => `<li>${item(pr)}</li>`).join('');
}

function toggleMenu(open = $('projectMenu').hidden) {
  $('projectMenu').hidden = !open;
  $('projectBtn').setAttribute('aria-expanded', String(open));
  if (open) $('projectMenu').querySelector('button')?.focus();
}

// ---------- whole project: export to one *.hyperion.json / import it into a new folder ----------
async function exportProject() {
  toggleMenu(false);
  const bundle = await api('/api/project/export');
  saveAs(fileName(bundle.project), bundle);
  state.logs.push(`${new Date().toLocaleTimeString()}  ${t('Exported project {name}: {n} files → your Downloads folder (no secrets or tokens)', { name: bundle.project, n: bundle.items.length })}`);
  renderLog();
}
const projectPick = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json', hidden: true });
document.body.append(projectPick);
projectPick.onchange = async () => {
  const f = projectPick.files[0];
  projectPick.value = '';
  toggleMenu(false);
  if (!f) return;
  let bundle;
  try {
    bundle = JSON.parse(await f.text());
  } catch {
    return alert(t('Not a Hyperion export file (*.hyperion.json)'));
  }
  const { home = '', sep = '\\' } = state.projects ?? {};
  const name = bundle.project ?? f.name.replace(/\.hyperion\.json$|\.json$/i, '');
  const r = await askForm({
    title: t('Import project'),
    desc: t('{name}: {n} files — secrets and tokens are not in the file; put them in on this computer afterwards', { name, n: bundle.items?.length ?? 0 }),
    fields: [{ name: 'root', label: t('New folder'), value: `${home}${sep}${folderName(name)}`, required: true }],
    submit: t('Import'),
    onSubmit: (v) => api('/api/project/import', { root: v.root, bundle }),
  });
  if (!r) return;
  state.req = null;
  state.result = null;
  await loadTree();
};

async function showAbout() {
  toggleMenu(false);
  const a = await api('/api/about');
  // 1.0.0 → V.01.00.00
  $('aboutVersion').textContent = `V.${a.version.split('.').map((n) => n.padStart(2, '0')).join('.')}`;
  $('aboutDev').textContent = a.dev;
  $('aboutNode').textContent = `Node ${a.node.replace(/^v/, '')}`;
  paintAboutUpdate(lastUpdate);
  $('aboutDlg').showModal();
  $('aboutClose').focus();
}
// ---------- updates: the newest release tag on GitHub; one click (or Settings → Update automatically) installs it ----------
let lastUpdate = null;
const vLabel = (v) => `V.${String(v).split('.').map((n) => n.padStart(2, '0')).join('.')}`;
function paintAboutUpdate(u) {
  const el = $('aboutUpdate');
  if (!u) el.textContent = '';
  else if (u.error) el.textContent = t('Could not check (offline?)');
  else if (u.available) el.textContent = u.blocked ? t('{v} is out — {why}', { v: vLabel(u.latest), why: t(u.blocked) }) : t('{v} is out', { v: vLabel(u.latest) });
  else el.textContent = t('Up to date');
}
function paintUpdate(u) {
  lastUpdate = u;
  const b = $('updateBtn');
  b.hidden = !(u?.available || u?.updating);
  b.disabled = !!u?.updating;
  b.textContent = u?.updating ? t('Updating to {v}…', { v: vLabel(u.updating) }) : u?.available ? t('Update to {v}', { v: vLabel(u.latest) }) : '';
  if ($('aboutDlg').open) paintAboutUpdate(u);
  if (u?.updating) waitForVersion(u.updating);
}
async function checkUpdate(force) {
  const u = await api(`/api/update${force ? '?force=1' : ''}`).catch(() => null);
  if (u) paintUpdate(u);
  return u;
}
// the server restarts on the new version: reload the page once it answers with it
let waiting = false;
async function waitForVersion(v) {
  if (waiting) return;
  waiting = true;
  for (let i = 0; i < 180; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const a = await fetch('/api/about').then((r) => r.json()).catch(() => null);
    if (a?.version === v) return location.reload();
  }
  waiting = false;
  paintUpdate({ ...lastUpdate, updating: null });
  alert(t('The update did not come back — see server.err.log in the Hyperion folder'));
}
async function installUpdate() {
  const u = lastUpdate;
  if (!u?.available) return;
  if (u.blocked) return alert(t("{v} is out, but this copy can't update itself: {why}", { v: vLabel(u.latest), why: t(u.blocked) }) + `
${u.releases}`);
  const r = await askForm({
    title: t('Update to {v}', { v: vLabel(u.latest) }),
    desc: t('Hyperion restarts and this window reloads (about 10 seconds). Your requests are already saved.'),
    fields: [],
    submit: t('Update now'),
    onSubmit: () => api('/api/update', {}),
  });
  if (r) paintUpdate({ ...u, updating: r.to });
}
$('updateBtn').onclick = installUpdate;
$('aboutCheck').onclick = async () => {
  $('aboutUpdate').textContent = t('Checking…');
  paintAboutUpdate(await checkUpdate(true));
};
checkUpdate(false);
setInterval(() => checkUpdate(false), 6 * 3600 * 1000);

// Settings: UI language (the page reloads in the chosen language)
// ---------- fonts: UI font, code font and sizes, kept on this computer and applied at once ----------
const FONT_KEY = 'hyperion.fonts';
const FONT_DEFAULTS = { uiFont: '', uiSize: '100', codeFont: '', codeSize: '13' };
const UI_FONTS = ['Segoe UI Variable Text', 'Segoe UI', 'Leelawadee UI', 'Tahoma', 'Noto Sans Thai', 'IBM Plex Sans Thai', 'Sarabun', 'Prompt', 'Kanit', 'Inter', 'Roboto', 'Arial', 'Calibri', 'Verdana'];
const CODE_FONTS = ['Cascadia Code', 'Cascadia Mono', 'Consolas', 'JetBrains Mono', 'Fira Code', 'Source Code Pro', 'IBM Plex Mono', 'Courier New', 'Lucida Console'];

function fontPrefs() {
  try {
    return { ...FONT_DEFAULTS, ...JSON.parse(localStorage.getItem(FONT_KEY) || '{}') };
  } catch {
    return { ...FONT_DEFAULTS };
  }
}
function applyFonts(p = fontPrefs()) {
  const s = document.documentElement.style;
  // Thai text falls back to a Thai font when the chosen one has no Thai letters
  if (p.uiFont) s.setProperty('--sans', `"${p.uiFont}", "Leelawadee UI", Tahoma, system-ui, sans-serif`);
  else s.removeProperty('--sans');
  if (p.codeFont) s.setProperty('--mono', `"${p.codeFont}", "Cascadia Mono", Consolas, "Leelawadee UI", monospace`);
  else s.removeProperty('--mono');
  s.setProperty('--code-size', `${p.codeSize}px`);
  s.zoom = p.uiSize === '100' ? '' : String(Number(p.uiSize) / 100);
}
applyFonts();

// installed? a font is there when text in it measures differently from both generic fallbacks
const fontCanvas = document.createElement('canvas').getContext('2d');
function fontInstalled(name) {
  const w = (font) => ((fontCanvas.font = `32px ${font}`), fontCanvas.measureText('mmmmmmmmmmlli ก่ข้า 0O').width);
  return ['monospace', 'serif'].some((base) => w(`"${name}", ${base}`) !== w(base));
}

// the top bar says so while SSL certificate verification is off
const paintSsl = (on) => ($('sslOff').hidden = on !== false);
api('/api/settings').then((s) => paintSsl(s.sslVerify)).catch(() => {});

async function showSettings() {
  toggleMenu(false);
  const p = fontPrefs();
  const fontOptions = (list) => [{ value: '', label: t('Default') }, ...list.filter(fontInstalled).map((f) => ({ value: f, label: f, font: f }))]; // each name shown in its own font
  const envList = state.tree?.envs ?? [];
  const hidden = hiddenEnvs();
  const server = await api('/api/settings');
  const result = await askForm({
    title: t('Settings'),
    actions: {
      addEnv: async (v) => {
        const r = await api('/api/env/new', { name: v.newEnv });
        await loadTree(false);
        state.logs.push(`${new Date().toLocaleTimeString()}  ${t('Added env {env} ({file}) — set its URL with Edit env', { env: r.name, file: r.file })}`);
        renderLog();
        return { close: true, value: 'reopen' };
      },
    },
    fields: [
      { name: 'lang', label: t('Language'), type: 'seg', showLabel: true, value: lang, options: [{ value: 'en', label: 'English' }, { value: 'th', label: 'ไทย' }] },
      { name: 'theme', label: t('Theme'), type: 'select', value: currentTheme(), options: THEMES.map((th) => ({ value: th.id, label: th.name })) },
      {
        name: 'sslVerify',
        type: 'check',
        switch: true,
        label: t('SSL certificate verification'),
        hint: [t('Off: self-signed and internal certificates are accepted — only for test servers you trust'), server.globalTlsOff && t('This computer sets NODE_TLS_REJECT_UNAUTHORIZED=0, which turns checks off for every Node program — Hyperion follows this switch instead')].filter(Boolean).join(' · '),
        value: server.sslVerify,
      },
      {
        name: 'autoUpdate',
        type: 'check',
        switch: true,
        label: t('Update automatically'),
        hint: t('A new version found when Hyperion starts is installed right away; off = only the Update button in the top bar'),
        value: server.autoUpdate,
      },
      {
        name: 'timeoutSec',
        label: t('Request timeout'),
        type: 'select',
        hint: t('How long to wait for a response before giving up — for requests and collections that do not set their own (timeoutMs)'),
        value: String(server.timeoutMs / 1000),
        options: [...new Set(['15', '30', '60', '120', '300', '600', String(server.timeoutMs / 1000)])].sort((a, b) => a - b).map((v) => ({ value: v, label: t('{n} seconds', { n: v }) })),
      },
      { name: 'uiFont', label: t('UI font'), type: 'select', value: p.uiFont, options: fontOptions(UI_FONTS) },
      { name: 'uiSize', label: t('Text size'), type: 'seg', showLabel: true, value: p.uiSize, options: ['90', '100', '110', '125'].map((v) => ({ value: v, label: `${v}%` })) },
      { name: 'codeFont', label: t('Code font'), type: 'select', value: p.codeFont, options: fontOptions(CODE_FONTS) },
      { name: 'codeSize', label: t('Code size'), type: 'select', value: p.codeSize, options: ['11', '12', '13', '14', '15', '16', '18', '20'].map((v) => ({ value: v, label: `${v} px` })) },
      // envs of the open project: tick = shown in the top bar; and a new env (localhost first when it is missing)
      ...(envList.length
        ? [
            ...envList.map((e) => ({ name: `envShow_${e.name}`, type: 'check', label: t('Show env {env} in the top bar', { env: e.title ?? e.name }), value: !hidden.has(e.name) })),
            { name: 'newEnv', label: t('Add an env'), value: envList.some((e) => e.name === 'local') ? '' : 'local', placeholder: 'local' },
            { name: 'addEnv', label: t('Add env'), type: 'action' },
          ]
        : []),
    ],
    autosave: true, // one button: Close
    // fonts change as you pick them; a new language reloads the page
    onInput: (form) => {
      const next = { uiFont: form.elements.uiFont.value, uiSize: form.elements.uiSize.value, codeFont: form.elements.codeFont.value, codeSize: form.elements.codeSize.value };
      try {
        localStorage.setItem(FONT_KEY, JSON.stringify(next));
      } catch {
        // storage blocked: still applied for this session
      }
      applyFonts(next);
      if (form.elements.theme.value !== currentTheme()) applyTheme(form.elements.theme.value);
      if (form.elements.sslVerify.checked !== server.sslVerify) {
        server.sslVerify = form.elements.sslVerify.checked;
        api('/api/settings', { sslVerify: server.sslVerify }).then((r) => paintSsl(r.sslVerify));
      }
      if (form.elements.autoUpdate.checked !== server.autoUpdate) {
        server.autoUpdate = form.elements.autoUpdate.checked;
        api('/api/settings', { autoUpdate: server.autoUpdate });
      }
      const ms = Number(form.elements.timeoutSec.value) * 1000;
      if (ms !== server.timeoutMs) {
        server.timeoutMs = ms;
        api('/api/settings', { timeoutMs: ms });
      }
      // env ticks: at least one stays shown
      if (envList.length) {
        const off = envList.filter((e) => !form.elements[`envShow_${e.name}`]?.checked).map((e) => e.name);
        if (off.length === envList.length) form.elements[`envShow_${state.env.name}`].checked = true;
        else {
          store.set(`hiddenEnvs:${state.root}`, JSON.stringify(off));
          renderEnvs();
        }
      }
      const l = form.elements.lang.value;
      if (l && l !== lang) setLang(l);
    },
    onSubmit: () => true,
  });
  if (result === 'reopen') return showSettings(); // a new env: show it in the list
}

// closes from its own button / Esc / a click outside (the dialog's close event is not relied on)
$('aboutClose').onclick = () => $('aboutDlg').close();
$('aboutDlg').addEventListener('click', (e) => e.target === $('aboutDlg') && $('aboutDlg').close());

async function switchProject(root) {
  toggleMenu(false);
  if (root === state.root) return;
  await api('/api/project/open', { root });
  state.req = null;
  state.result = null;
  await loadTree();
}

async function openFolder() {
  toggleMenu(false);
  const r = await askForm({
    title: t('Open project folder'),
    desc: t('Paste the path of a folder that contains hyperion.yaml (e.g. a folder in the project repo)'),
    fields: [{ name: 'root', label: 'Path', value: state.projects?.home ? state.projects.home + state.projects.sep : '', required: true }],
    submit: t('Open'),
    onSubmit: (v) => api('/api/project/open', v),
  });
  if (!r) return;
  state.req = null;
  await loadTree();
}

// folder name from a project name: keep letters (Thai too), drop characters Windows forbids
const folderName = (name) => name.trim().toLowerCase().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '-') || 'my-api';

async function newProject() {
  toggleMenu(false);
  const { home = '', sep = '\\', projects = [] } = state.projects ?? {};
  const taken = new Set(projects.map((p) => p.root.toLowerCase()));
  let name = 'My API';
  for (let i = 2; taken.has(`${home}${sep}${folderName(name)}`.toLowerCase()); i++) name = `My API ${i}`;
  let folderEdited = false;
  const r = await askForm({
    title: t('New project'),
    desc: t('Creates hyperion.yaml, envs dev / test / prod / training and a sample collection — existing files are never overwritten'),
    fields: [
      { name: 'name', label: t('Project name'), value: name, required: true },
      { name: 'root', label: t('Folder'), value: `${home}${sep}${folderName(name)}`, required: true },
    ],
    submit: t('Create project'),
    // the folder follows the name until it is edited by hand
    onInput: (form, e) => {
      if (e.target.name === 'root') folderEdited = true;
      if (e.target.name === 'name' && !folderEdited) form.elements.root.value = `${home}${sep}${folderName(e.target.value)}`;
    },
    onSubmit: (v) => api('/api/project/new', v),
  });
  if (!r) return;
  state.req = null;
  await loadTree();
}

const onProjectClick = (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.root) switchProject(b.dataset.root);
  else if (b.dataset.act === 'open') openFolder();
  else if (b.dataset.act === 'new') newProject();
  else if (b.dataset.act === 'exportProject') exportProject();
  else if (b.dataset.act === 'importProject') projectPick.click();
  else if (b.dataset.act === 'about') showAbout();
};
$('projectMenu').addEventListener('click', onProjectClick);
$('brand').onclick = showAbout;
$('settingsBtn').onclick = showSettings;
$('recent').addEventListener('click', onProjectClick);
$('projectBtn').onclick = (e) => {
  e.stopPropagation();
  toggleMenu();
};
document.addEventListener('click', (e) => {
  if (!$('projectMenu').hidden && !e.target.closest('.project-pick')) toggleMenu(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('projectMenu').hidden) toggleMenu(false);
});
$('welcomeNew').onclick = newProject;
$('welcomeOpen').onclick = openFolder;

// ---------- env editor ----------
const kvRow = (k = '', v = '', focus = false) =>
  `<div class="kv-row"><input class="k" value="${esc(k)}" placeholder="NAME" aria-label="${t('Variable name')}" autocomplete="off" spellcheck="false">` +
  `<input class="v" value="${esc(v)}" placeholder="${t('Value')}" aria-label="${t('Value')}" autocomplete="off" spellcheck="false"${focus ? ' autofocus' : ''}>` +
  `<button type="button" class="icon-btn kv-rm" title="${t('Remove this variable')}">${t('Remove')}</button></div>`;

$('formFields').addEventListener('click', (e) => {
  if (e.target.closest('.kv-rm')) {
    e.target.closest('.kv-row').remove();
    $('formDlgForm').dispatchEvent(new Event('input')); // a removed row is an edit too (autosave)
  }
  if (e.target.closest('.kv-add')) {
    e.target.closest('.kv-add').insertAdjacentHTML('beforebegin', kvRow());
    e.target.closest('.kv-edit').querySelector('.kv-row:last-of-type .k').focus();
  }
});

async function editEnv(focus) {
  if (!state.env) return;
  const e = await api(`/api/env?env=${encodeURIComponent(state.env.name)}`);
  const vars = { ...e.variables };
  if (focus && !Object.hasOwn(vars, focus)) vars[focus] = '';
  const saved = await askForm({
    title: t('Variables of {env}', { env: e.title }),
    desc: t('Saved to {file} · enter the full URL, e.g. https://dev-host/graphql · enter passwords as {{secret:NAME}} and keep the real value in secrets.local.yaml', { file: e.file }),
    fields: [
      { name: 'variables', type: 'kv', value: vars, focus },
      { name: 'protected', type: 'check', label: t('Protected — show a red warning bar: this is real data'), value: e.protected },
    ],
    submit: t('Save env'),
    autosave: true,
    onSubmit: (v) => api('/api/env', { env: e.name, variables: v.variables, protected: v.protected }),
  });
  if (!saved) return;
  await loadTree(false);
}

// ---------- collection settings: URL, auth, headers ----------
const AUTH_TYPES = [
  { value: 'none', label: t('None') },
  { value: 'bearer', label: 'Bearer' },
  { value: 'basic', label: 'Basic' },
  { value: 'apiKey', label: 'API Key' },
  { value: 'keycloak', label: 'Keycloak / OpenID' },
  { value: 'tokenEndpoint', label: t('Other login (JSON)') },
];

let deleteArmed = 0; // time of the first click on "ลบ collection นี้"

async function editCollection(col) {
  deleteArmed = 0;
  const s = await api(`/api/collection/settings?dir=${encodeURIComponent(col.dir)}&env=${encodeURIComponent(state.env.name)}`);
  const cur = typeof s.auth === 'object' && s.auth ? s.auth : { type: 'none' };
  const isKc = cur.type === 'tokenEndpoint' && cur.tokenEndpoint?.kind === 'keycloak';
  const type = isKc ? 'keycloak' : AUTH_TYPES.some((t) => t.value === cur.type) ? cur.type : 'none';
  // each kind prefills from what this env uses now, else from what it used before (switching back keeps the values)
  const pick = (kind) => (type === kind ? cur : s.stash?.[kind] ?? {});
  const bearer = pick('bearer').bearer ?? {};
  const basic = pick('basic').basic ?? {};
  const apiKey = pick('apiKey').apiKey ?? {};
  const te = pick('tokenEndpoint').tokenEndpoint ?? {};
  const kc = await api(`/api/auth/keycloak?env=${encodeURIComponent(state.env.name)}`);
  const envTitle = state.env.title ?? state.env.name;
  const otherEnvs = Object.entries(s.others ?? {})
    .map(([e, k]) => `${e} ${AUTH_TYPES.find((t) => t.value === k)?.label ?? k}`)
    .join(' · ');
  const show = (...types) => ({ field: 'authType', in: types });
  const saved = await askForm({
    title: t('Settings for {name}', { name: s.name }),
    desc: t('Applies to every request in this collection · the selected Auth is for env {envTitle} only{other}', { envTitle, other: otherEnvs ? t(' (other envs: {list})', { list: otherEnvs }) : '' }),
    actions: {
      // current values of the same-named collection in Postman desktop; the dialog reopens to show them
      fromPostman: async () => {
        const r = await api('/api/collection/vars/postman', { dir: col.dir });
        state.logs.push(t('{time}  {name}: pulled {count} variables from Postman{current}{secrets}', { time: new Date().toLocaleTimeString(), name: s.name, count: r.count, current: r.current ? ' (current value)' : '', secrets: r.secrets.length ? t(' · moved to secrets.local.yaml: {list}', { list: r.secrets.join(', ') }) : '' }));
        renderLog();
        return { close: true, value: 'reopen' };
      },
      applyAll: async (v) => {
        await save(v, 'all');
        return { ok: true, text: t('Every env now uses this auth') };
      },
      // log in now with what is in the form (it was just saved) and say how long the token lasts
      testLogin: async () => {
        const r = await api('/api/token', { file: col.dir, env: state.env.name, action: 'login' });
        refreshToken().catch(() => {});
        if (r.kind && r.kind !== 'tokenEndpoint') return { ok: false, text: t('This collection is not set up as a login yet') };
        if (r.error) return { ok: false, text: tr(r.error) };
        const left = r.expiresAt ? Math.round((Date.parse(r.expiresAt) - Date.now()) / 60000) : null;
        return { ok: true, text: t('Got a token{valid}{refresh}', { valid: left != null ? t(' — valid for {left} more min', { left }) : '', refresh: r.hasRefresh ? t(' · has a refresh token (renews itself)') : '' }) };
      },
      // delete asks once more in place: the first click arms it, a second one within 6 s deletes
      deleteCol: async () => {
        const count = state.tree.requests.filter((r) => r.collectionDir === col.dir).length;
        if (!deleteArmed || Date.now() - deleteArmed > 6000) {
          deleteArmed = Date.now();
          return { ok: false, text: t('Click again to confirm — deletes {name} and {count} requests (moved to .hyperion/trash, recoverable)', { name: s.name, count }) };
        }
        const r = await api('/api/collection/delete', { dir: col.dir });
        state.logs.push(t('{time}  deleted collection {name} ({n} requests) → {trash}{flows}', { time: new Date().toLocaleTimeString(), name: s.name, n: r.requests, trash: r.trash, flows: r.flowsUsing.length ? t(' · flows using its requests: {list}', { list: r.flowsUsing.join(', ') }) : '' }));
        renderLog();
        if (state.req && state.req.file.startsWith(`${col.dir}/`)) state.req = null;
        return { close: true, value: 'deleted' };
      },
    },
    fields: [
      { name: 'colName', label: t('Collection name'), value: s.name, required: true },
      { name: 'colType', label: t('Type'), type: 'seg', value: colType({ ...col, type: s.type }), options: COL_TYPES },
      { name: 'url', label: 'URL', value: s.url, placeholder: '{{GQL_URL}}' },
      { name: 'authType', label: 'Auth', type: 'seg', value: type, options: AUTH_TYPES },
      { name: 'bearerToken', label: t('Token (sent as Authorization: Bearer …)'), value: bearer.token ?? '{{TOKEN}}', show: show('bearer') },
      { name: 'basicUser', label: 'Username', value: basic.username ?? '{{APP_USER}}', show: show('basic') },
      { name: 'basicPass', label: 'Password', value: basic.password ?? '{{APP_PASSWORD}}', show: show('basic') },
      { name: 'apiKeyIn', label: t('Send in'), type: 'select', value: apiKey.in ?? 'header', options: [{ value: 'header', label: 'Header' }, { value: 'query', label: 'Query string' }], show: show('apiKey') },
      { name: 'apiKeyName', label: t('Name'), value: apiKey.name ?? 'X-API-Key', show: show('apiKey') },
      { name: 'apiKeyValue', label: t('Value'), value: apiKey.value ?? '{{API_KEY}}', show: show('apiKey') },
      { name: 'kcTokenUrl', label: t('Token URL (for env {envTitle})', { envTitle }), value: kc.tokenUrl, placeholder: 'https://keycloak-…/realms/<realm>/protocol/openid-connect/token', show: show('keycloak') },
      { name: 'kcClientId', label: 'Client ID', value: kc.clientId, show: show('keycloak') },
      { name: 'kcUsername', label: 'Username', value: kc.username, show: show('keycloak') },
      { name: 'kcPassword', label: 'Password', type: 'password', value: '', placeholder: kc.hasPassword ? t('Stored — leave empty to keep it') : t('Stored in secrets.local.yaml (not in Git)'), show: show('keycloak') },
      { name: 'kcClientSecret', label: t('Client secret (if the client has one)'), type: 'password', value: '', placeholder: kc.hasClientSecret ? t('Stored — leave empty to keep it') : t('Optional'), show: show('keycloak') },
      { name: 'testLogin', label: t('Test login'), type: 'action', show: show('keycloak', 'tokenEndpoint') },
      { name: 'loginUrl', label: 'Login URL', value: te.url ?? '{{AUTH_URL}}', show: show('tokenEndpoint') },
      { name: 'loginBody', label: 'Body (JSON)', type: 'textarea', rows: 3, value: JSON.stringify(te.body ?? { username: '{{APP_USER}}', password: '{{APP_PASSWORD}}' }, null, 2), show: show('tokenEndpoint') },
      { name: 'tokenPath', label: t('Response field that holds the token'), value: te.tokenPath ?? 'accessToken', show: show('tokenEndpoint') },
      { name: 'refreshUrl', label: t('Refresh URL (optional)'), value: te.refresh?.url ?? '', placeholder: '{{AUTH_URL}}/refresh', show: show('tokenEndpoint') },
      { name: 'applyAll', label: t('Use this auth for every env'), type: 'action' },
      { name: 'headers', label: t('Headers (sent with every request)'), type: 'kv', value: s.headers, addLabel: '+ Header' },
      { name: 'variables', label: t('Collection variables (use as {{name}} — env values override them)'), type: 'kv', value: s.variables, addLabel: t('+ Variable') },
      { name: 'fromPostman', label: t('Pull values from Postman'), type: 'action' },
      { name: 'deleteCol', label: t('Delete this collection'), type: 'action', danger: true },
    ],
    submit: t('Save'),
    autosave: true,
    onSubmit: (v) => save(v),
  });
  if (saved === 'reopen') return editCollection(col);
  if (!saved) return;
  await loadTree(false);

  // the chosen auth is this env's own; scope 'all' makes every env use it
  async function save(v, scope) {
      const target = { dir: col.dir, env: state.env.name, scope };
      if (v.authType === 'keycloak') {
        // per-env values + secrets go through their own endpoint; the collection gets the Keycloak login
        await api('/api/auth/keycloak', { ...target, tokenUrl: v.kcTokenUrl, clientId: v.kcClientId, username: v.kcUsername, password: v.kcPassword, clientSecret: v.kcClientSecret });
        return api('/api/collection/settings', { dir: col.dir, name: v.colName, type: v.colType, url: v.url, headers: v.headers, variables: v.variables });
      }
      let auth = 'none';
      if (v.authType === 'bearer') auth = { type: 'bearer', bearer: { token: v.bearerToken } };
      if (v.authType === 'basic') auth = { type: 'basic', basic: { username: v.basicUser, password: v.basicPass } };
      if (v.authType === 'apiKey') auth = { type: 'apiKey', apiKey: { in: v.apiKeyIn, name: v.apiKeyName, value: v.apiKeyValue } };
      if (v.authType === 'tokenEndpoint') {
        let body;
        try {
          body = JSON.parse(v.loginBody || '{}');
        } catch {
          throw new Error(t('The Login body must be JSON'));
        }
        // keep settings this form does not show (saveToEnv, skewSeconds, ...)
        const next = { ...te, url: v.loginUrl, body, tokenPath: v.tokenPath || 'accessToken' };
        if (v.refreshUrl.trim()) next.refresh = { ...(te.refresh ?? { body: { refreshToken: '{{REFRESH_TOKEN}}' } }), url: v.refreshUrl.trim() };
        else delete next.refresh;
        auth = { type: 'tokenEndpoint', tokenEndpoint: next };
      }
      return api('/api/collection/settings', { ...target, name: v.colName, type: v.colType, url: v.url, auth, headers: v.headers, variables: v.variables });
  }
}

$('envEdit').onclick = () => editEnv('GQL_URL');
// URL bar autosave: env variable or the request's own URL
let urlTimer;
let urlSyncTimer;
$('execUrl').addEventListener('input', () => isSoap() && paintUrlSrc()); // the ?wsdl warning follows typing
$('execUrl').addEventListener('input', () => {
  clearTimeout(urlTimer);
  $('execUrl').classList.remove('unset');
  urlTimer = setTimeout(saveUrl, 700);
});
$('execUrl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
    clearTimeout(urlTimer);
    saveUrl();
  }
});
async function saveUrl() {
  if (!state.req) return;
  const value = $('execUrl').value.trim();
  const v = state.req.urlVar;
  try {
    if (v) {
      await api('/api/env/var', { env: state.env.name, name: v.name, value });
      v.value = value;
    } else {
      await api('/api/save', { file: state.req.file, url: value });
      state.req.url = value;
    }
    if (!v) state.req.fixedHost = state.req.kind === 'HttpRequest' ? value.match(/^https?:\/\/[^/?#\s]+/i)?.[0] ?? null : null;
    $('urlSrc').textContent = t('Saved');
    setTimeout(paintUrlSrc, 1500);
    // new URL: fetch its schema once typing has settled
    state.req.resolvedUrl = value;
    clearTimeout(urlSyncTimer);
    if (/^https?:\/\/[^<>{}\s]+$/.test(value)) urlSyncTimer = setTimeout(() => autoSyncSchema(true), 1500);
  } catch (err) {
    $('urlSrc').textContent = t('Could not save: {error}', { error: err.message });
  }
}

// the label next to the URL: which env variable it edits, or that a REST host is fixed (does not follow the env)
function paintUrlSrc() {
  const r = state.req;
  const envTitle = state.env.title ?? state.env.name;
  const src = $('urlSrc');
  src.className = 'url-src';
  src.title = '';
  $('hostVar').hidden = !r?.fixedHost;
  if (!r) return;
  // SOAP: …?wsdl is where the description lives, not where requests go
  if (isSoap() && isWsdlUrl($('execUrl').value)) {
    src.textContent = t('WSDL address — remove ?wsdl');
    src.title = t('Requests go to the service address (usually the same URL without ?wsdl). Press Load next to WSDL to set it from the WSDL.');
    src.classList.add('warn');
    return;
  }
  if (r.urlVar) src.textContent = `${r.urlVar.name} · ${envTitle}`;
  else if (r.fixedHost) {
    src.textContent = t('fixed host');
    src.title = t('This URL has the host written in the file — dev / test / prod all go to the same place · click "Use host per env" to split it per env');
    src.classList.add('warn');
  } else if (r.hostVar) {
    // this env's host, and prod's host beside it when another env is picked
    // short machine name: "prod-api:8080" (the full URL is in the tooltip)
    const host = (u) => u.replace(/^[a-z]+:\/\//i, '').replace(/^([^.:/]+)[^:/]*/, '$1').replace(/\/.*$/, '');
    const p = r.hostVar.prod;
    const prodPart = p && !state.env.protected ? ` · ${p.env}: ${p.value ? host(p.value) : t('not set')}` : '';
    src.textContent = `${envTitle}: ${r.hostVar.value ? host(r.hostVar.value) : t('not set')}${prodPart}`;
    src.title = t('{name} = {value}{prod}\nClick to edit the value in env', { name: r.hostVar.name, value: r.hostVar.value || t('(not set)'), prod: p && !state.env.protected ? `\n${p.env}: ${p.value || t('(not set)')}` : '' });
    src.classList.add('link');
    if (!r.hostVar.value) src.classList.add('warn');
  } else src.textContent = t('in the request');
}
$('urlSrc').onclick = () => state.req?.hostVar && !state.req.urlVar && editEnv(state.req.hostVar.name);

// REST host → env variable: every request using that host (and its short / long name) gets {{NAME}}/path
async function hostToVar() {
  const r = state.req;
  const host = r?.fixedHost;
  if (!host) return;
  const { hosts } = await api('/api/hosts');
  const u = new URL(host);
  const first = u.hostname.split('.')[0];
  // the same machine written as "dev-api" and "dev-api.example.org" (same port)
  const same = hosts.filter((h) => {
    try {
      const x = new URL(h.origin);
      return x.protocol === u.protocol && x.port === u.port && x.hostname.split('.')[0] === first;
    } catch {
      return false;
    }
  });
  if (!same.some((h) => h.origin === host)) same.unshift({ origin: host, count: 1 });
  const suggested = `${first}${u.port ? `_${u.port}` : ''}`.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const envTitle = state.env.title ?? state.env.name;
  const looksProd = /(^|[-.])prod/i.test(u.hostname) && !state.env.protected;
  const made = await askForm({
    title: t('Use host per env'),
    desc: t('URLs starting with a ticked host become {{variable}}/path and each env gets its own host — empty envs can be filled in later with Edit env{prod}', { prod: looksProd ? t(' · this host looks like prod, but {env} is selected — make sure the {env} box is right', { env: envTitle }) : '' }),
    fields: [
      { name: 'name', label: t('Variable name'), value: suggested, required: true },
      ...same.map((h, i) => ({ name: `h${i}`, type: 'check', label: `${h.origin} (${h.count} request)`, value: true })),
      ...state.tree.envs.map((e) => ({
        name: `env_${e.name}`,
        label: t('host for {env}{sel}', { env: e.title ?? e.name, sel: e.name === state.env.name ? t(' (selected env)') : '' }),
        value: e.name === state.env.name ? host : '',
        placeholder: t('http://…:8080 (may be empty)'),
      })),
    ],
    submit: t('Change'),
    onSubmit: (v) =>
      api('/api/host/to-var', {
        name: v.name.trim(),
        env: state.env.name,
        value: v[`env_${state.env.name}`],
        hosts: same.filter((_, i) => v[`h${i}`]).map((h) => h.origin),
        values: Object.fromEntries(state.tree.envs.map((e) => [e.name, v[`env_${e.name}`]])),
      }),
  });
  if (!made) return;
  state.logs.push(t('{time}  host → {{{name}}} in {n} requests', { time: new Date().toLocaleTimeString(), name: made.name, n: made.changed }));
  renderLog();
  await loadTree(false);
  await openRequest(r.file);
}
$('hostVar').onclick = hostToVar;

// ---------- small form dialog (resolves from its own buttons) ----------
function askForm({ title, desc = '', fields, submit, onSubmit, onInput, autosave = false, actions = {}, danger = false }) {
  const dlg = $('formDlg');
  $('formTitle').textContent = title;
  $('formDesc').textContent = desc;
  $('formDesc').hidden = !desc;
  $('formOk').textContent = submit;
  $('formError').hidden = true;
  const fieldHtml = (f) => {
      if (f.type === 'select') {
        return `<label>${esc(f.label)}<select name="${f.name}">${f.options.map((o) => `<option value="${esc(o.value)}"${o.value === f.value ? ' selected' : ''}${o.font ? ` style="font-family: &quot;${esc(o.font)}&quot;"` : ''}>${esc(o.label)}</option>`).join('')}</select>${f.hint ? `<small class="hint">${esc(f.hint)}</small>` : ''}</label>`;
      }
      if (f.type === 'seg') {
        return `${f.showLabel ? `<div class="kv-label">${esc(f.label)}</div>` : ''}<div class="seg" role="radiogroup" aria-label="${esc(f.label)}">${f.options.map((o) => `<label><input type="radio" name="${f.name}" value="${esc(o.value)}"${o.value === f.value ? ' checked' : ''}>${esc(o.label)}</label>`).join('')}</div>`;
      }
      if (f.type === 'textarea') {
        return `<label>${esc(f.label)}<textarea name="${f.name}" rows="${f.rows ?? 4}" spellcheck="false">${esc(f.value ?? '')}</textarea></label>`;
      }
      if (f.type === 'check') {
        if (f.switch) return `<label class="switch-row"><span>${esc(f.label)}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</span><input type="checkbox" role="switch" name="${f.name}"${f.value ? ' checked' : ''}></label>`;
        return `<label class="check"><input type="checkbox" name="${f.name}"${f.value ? ' checked' : ''}> ${esc(f.label)}</label>`;
      }
      if (f.type === 'kv') {
        // editable NAME = value rows; collected into values[f.name] on submit
        return `${f.label ? `<div class="kv-label">${esc(f.label)}</div>` : ''}<div class="kv-edit" data-name="${f.name}">${Object.entries(f.value ?? {}).map(([k, v]) => kvRow(k, v, k === f.focus)).join('')}<button type="button" class="ghost small kv-add">${esc(f.addLabel ?? t('+ Variable'))}</button></div>`;
      }
      if (f.type === 'action') {
        // a button inside the form (e.g. "ทดสอบ login") with a line for its result
        return `<div class="form-action${f.danger ? ' danger-zone' : ''}"><button type="button" class="ghost small${f.danger ? ' ghost-danger' : ''}" data-action="${f.name}">${esc(f.label)}</button><span class="action-out" data-out="${f.name}"></span></div>`;
      }
      return `<label>${esc(f.label)}<input name="${f.name}"${f.type === 'password' ? ' type="password"' : ''} value="${esc(f.value ?? '')}" placeholder="${esc(f.placeholder ?? '')}" autocomplete="${f.type === 'password' ? 'new-password' : 'off'}"${f.required ? ' required' : ''}></label>`;
  };
  // f.show = { field, in: [...] }: only visible while that (radio) field has one of those values
  $('formFields').innerHTML = fields
    .map((f) => (f.show ? `<div class="fields" data-show-field="${f.show.field}" data-show-in="${f.show.in.join(',')}">${fieldHtml(f)}</div>` : fieldHtml(f)))
    .join('');
  const applyShow = () => {
    const form = $('formDlgForm');
    for (const el of form.querySelectorAll('[data-show-field]')) {
      el.hidden = !el.dataset.showIn.split(',').includes(form.elements[el.dataset.showField]?.value ?? '');
    }
  };
  applyShow();
  dlg.showModal();
  const first = dlg.querySelector('[autofocus]') ?? dlg.querySelector('input:not([type=radio]):not([type=checkbox]), select');
  first?.focus();
  first?.select?.(); // a prefilled default is replaced by typing
  if (!first) $('formOk').focus(); // a plain question: Enter = the main button
  // a question about real (production) data: red main button
  $('formOk').classList.toggle('danger', !!danger);
  $('formOk').classList.toggle('primary', !danger);
  // autosave dialogs (env, collection settings): every edit is saved; the only button is "ปิด"
  $('formCancel').hidden = !!autosave;
  if (autosave) $('formOk').textContent = t('Close');
  return new Promise((resolve) => {
    const form = $('formDlgForm');
    const collect = () => {
      const values = Object.fromEntries(new FormData(form));
      for (const box of form.querySelectorAll('input[type=checkbox]')) values[box.name] = box.checked;
      for (const kv of form.querySelectorAll('.kv-edit')) {
        values[kv.dataset.name] = Object.fromEntries(
          [...kv.querySelectorAll('.kv-row')].map((r) => [r.querySelector('.k').value.trim(), r.querySelector('.v').value]).filter(([k]) => k),
        );
      }
      return values;
    };
    const status = (text, isError) => {
      $('formError').textContent = text;
      $('formError').classList.toggle('ok', !isError);
      $('formError').hidden = !text;
    };
    let timer;
    let saved = null;
    const autoSave = async () => {
      clearTimeout(timer);
      try {
        saved = await onSubmit(collect());
        status(t('Saved {time}', { time: new Date().toLocaleTimeString() }));
      } catch (err) {
        status(err.message, true);
      }
    };
    form.oninput = (e) => {
      applyShow();
      onInput?.(form, e);
      if (autosave) {
        clearTimeout(timer);
        timer = setTimeout(autoSave, 600);
      }
    };
    // action buttons: save what is in the form first (autosave dialogs), then run the action
    form.onclick = async (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn || !actions[btn.dataset.action]) return;
      const out = form.querySelector(`[data-out="${btn.dataset.action}"]`);
      btn.disabled = true;
      out.className = 'action-out';
      out.textContent = t('Working…');
      try {
        if (autosave) await autoSave();
        const r = await actions[btn.dataset.action](collect());
        if (r?.close) return done(r.value ?? null);
        out.textContent = r?.text ?? t('Done');
        out.classList.add(r?.ok === false ? 'bad' : 'good');
      } catch (err) {
        out.textContent = err.message;
        out.classList.add('bad');
      } finally {
        btn.disabled = false;
      }
    };
    const done = (v) => {
      clearTimeout(timer);
      form.onsubmit = form.oninput = form.onclick = $('formCancel').onclick = dlg.oncancel = null;
      $('formCancel').hidden = false;
      $('formError').classList.remove('ok');
      if (dlg.open) dlg.close();
      resolve(v);
    };
    $('formCancel').onclick = () => done(null);
    dlg.oncancel = async (e) => {
      if (!autosave) return done(null);
      e.preventDefault(); // Esc on an autosave dialog: save what is there, then close
      await autoSave();
      done(saved);
    };
    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        done(await onSubmit(collect()));
      } catch (err) {
        status(err.message, true);
      }
    };
  });
}

const colOptions = (withNone) => [
  ...(withNone ? [{ value: '', label: t('Don\'t copy — start empty') }] : []),
  ...(state.tree.collections ?? []).map((c) => ({ value: c.dir, label: c.name })),
];

async function newCollection() {
  const from = state.req ? state.tree.requests.find((r) => r.file === state.req.file)?.collectionDir : state.tree.collections?.[0]?.dir;
  const made = await askForm({
    title: t('New collection'),
    desc: t('Auth, headers and the schema source can be copied from an existing collection, so the login need not be set up again'),
    fields: [
      { name: 'type', label: t('Type'), type: 'seg', value: 'graphql', options: COL_TYPES },
      { name: 'name', label: t('Name'), placeholder: t('e.g. Pharmacy API'), required: true },
      { name: 'from', label: t('Copy settings from'), type: 'select', options: colOptions(true), value: from ?? '' },
      { name: 'url', label: 'URL', placeholder: t('Empty = the source collection\'s URL, or {{GQL_URL}} / {{BASE_URL}}') },
    ],
    submit: t('Create collection'),
    onSubmit: (v) => api('/api/collection', { name: v.name, type: v.type, from: v.from || undefined, url: v.url || undefined }),
  });
  if (!made) return;
  await loadTree(false);
  await newRequest(made);
}

async function newRequest(col) {
  const made = await askForm({
    title: t('New request in {name}', { name: col.name }),
    fields: [
      { name: 'kind', label: t('Type'), type: 'seg', value: KINDS_OF[colType(col)][0][0], options: KINDS_OF[colType(col)].map(([value, label]) => ({ value, label })) },
      { name: 'name', label: t('Name'), placeholder: t('e.g. Get Lab Results'), required: true },
      { name: 'folder', label: t('Folder (optional)'), placeholder: t('e.g. lab') },
    ],
    submit: t('Create request'),
    onSubmit: (v) => api('/api/request/new', { collection: col.dir, ...v }),
  });
  if (!made) return;
  await loadTree(false);
  await openRequest(made.file);
  $('query').focus();
}

async function moveCurrent() {
  const current = state.tree.requests.find((r) => r.file === state.req.file);
  const others = (state.tree.collections ?? []).filter((c) => c.dir !== current?.collectionDir);
  if (!others.length) return newCollection();
  const moved = await askForm({
    title: t('Move "{name}"', { name: state.req.name }),
    desc: t('The request will use the URL, auth and headers of the target collection'),
    fields: [
      { name: 'collection', label: t('To collection'), type: 'select', options: others.map((c) => ({ value: c.dir, label: c.name })) },
      { name: 'folder', label: t('Folder (optional)'), placeholder: t('e.g. lab') },
    ],
    submit: t('Move'),
    onSubmit: (v) => api('/api/request/move', { file: state.req.file, ...v }),
  });
  if (!moved) return;
  state.req.file = moved.file;
  await loadTree(false);
}

async function splitFolder(col, folder) {
  const count = state.tree.requests.filter((r) => r.file.startsWith(`${col.dir}/${folder}/`)).length;
  const made = await askForm({
    title: t('Split "{folder}" into a new collection', { folder }),
    desc: t('Moves {count} requests out of {col} — the new collection uses the same auth, headers and schema as {col}; you can change them later', { count, col: col.name }),
    fields: [{ name: 'name', label: t('New collection name'), value: `${col.name} ${folder.split('/').at(-1)}`, required: true }],
    submit: t('Split collection'),
    onSubmit: (v) => api('/api/collection/split', { folder: `${col.dir}/${folder}`, name: v.name }),
  });
  if (!made) return;
  const prefix = `${col.dir}/${folder}/`;
  if (state.req?.file.startsWith(prefix)) state.req.file = `${made.dir}/${state.req.file.slice(prefix.length)}`;
  await loadTree(false);
}

// envs hidden from the top bar (Settings), per project on this computer; the files stay
function hiddenEnvs() {
  try {
    return new Set(JSON.parse(store.get(`hiddenEnvs:${state.root}`) || '[]'));
  } catch {
    return new Set();
  }
}
// the env buttons; `keep` stays visible even when hidden (the env in use is never taken away mid-work)
function renderEnvs(keep = state.env?.name) {
  const hidden = hiddenEnvs();
  const envs = $('envs');
  envs.innerHTML = '';
  for (const e of state.tree.envs) {
    if (hidden.has(e.name) && e.name !== keep) continue;
    const b = document.createElement('button');
    b.role = 'radio';
    b.textContent = e.title ?? e.name;
    b.title = e.protected ? t('{name} — protected: a mutation must be confirmed before sending', { name: e.name }) : e.name;
    b.className = e.protected ? 'protected' : '';
    b.dataset.env = e.name;
    b.setAttribute('aria-checked', String(e.name === state.env?.name));
    b.onclick = () => selectEnv(e.name);
    envs.append(b);
  }
}

async function selectEnv(name, reload = true) {
  state.env = state.tree.envs.find((e) => e.name === name) ?? state.tree.envs[0];
  store.set(`env:${state.root}`, state.env.name);
  document.body.classList.toggle('protected', !!state.env.protected);
  for (const b of $('envs').children) b.setAttribute('aria-checked', String(b.dataset.env === state.env.name));
  if (reload && state.req) await openRequest(state.req.file);
}

// ---------- request ----------
function paintMethod(m) {
  $('methodPick').value = m;
  $('methodPick').dataset.m = m;
}
$('methodPick').onchange = async (e) => {
  const r = state.req;
  const m = e.target.value;
  if (r?.kind !== 'HttpRequest') return;
  const before = r.method;
  paintMethod(m);
  try {
    await api('/api/save', { file: r.file, method: m });
    r.method = m;
    $('opBadge').className = `op ${m}`;
    $('opBadge').textContent = m;
    const listed = state.tree?.requests.find((x) => x.file === r.file);
    if (listed) listed.op = m;
    for (const b of document.querySelectorAll(`.req[data-file="${CSS.escape(r.file)}"] .op`)) Object.assign(b, { className: `op ${m}`, textContent: m });
  } catch (err) {
    paintMethod(before);
    alert(err.message);
  }
};

async function openRequest(file) {
  const r = await api(`/api/request?file=${encodeURIComponent(file)}&env=${encodeURIComponent(state.env.name)}`);
  state.req = r;
  state.view = 'request';
  document.body.classList.remove('flow-mode');
  store.set(`req:${state.root}`, file);
  for (const b of document.querySelectorAll('.req')) b.toggleAttribute('aria-current', b.dataset.file === file);
  for (const b of document.querySelectorAll('.req[aria-current]')) b.setAttribute('aria-current', 'true');
  $('reqName').textContent = r.name;
  const op = r.kind === 'HttpRequest' ? r.method : isSoap(r.kind) ? 'SOAP' : RT[r.kind] ?? r.op;
  $('opBadge').hidden = !op;
  $('opBadge').className = `op ${op}${RT[r.kind] ? ' rt' : ''}`;
  $('opBadge').textContent = op === 'mutation' ? 'mutation' : op === 'query' ? 'query' : op;
  $('method').textContent = r.kind === 'HttpRequest' ? r.method : RT[r.kind] ? { WebSocketRequest: 'WS', SocketIORequest: 'SIO', GrpcRequest: 'gRPC' }[r.kind] : 'POST';
  // REST: the badge is a picker, so GET / POST / … is one click away
  $('method').hidden = r.kind === 'HttpRequest';
  $('methodPick').hidden = r.kind !== 'HttpRequest';
  if (r.kind === 'HttpRequest') paintMethod(r.method);
  // URL bar: edits the env variable when the URL is exactly {{VAR}}, otherwise the request's own URL
  const envTitle = state.env.title ?? state.env.name;
  const v = r.urlVar;
  const placeholderUrl = v && (!v.value || /<[^>]+>/.test(v.value)); // still the template's <dev-host>
  $('execUrl').disabled = false;
  $('execUrl').value = v ? (placeholderUrl ? '' : v.value) : r.url ?? '';
  $('execUrl').placeholder = v ? t('Enter the {envTitle} URL, e.g. https://dev-host/graphql', { envTitle }) : 'https://…';
  $('execUrl').title = v ? t('{name} value of env {envTitle} — saved automatically when edited', { name: v.name, envTitle }) : t('URL of this request — saved automatically when edited');
  paintUrlSrc();
  $('execUrl').classList.toggle('unset', !!placeholderUrl);
  $('query').value = r.kind === 'HttpRequest' ? (r.body == null ? '' : typeof r.body === 'string' ? r.body : JSON.stringify(r.body, null, 2)) : isSoap(r.kind) ? r.soap?.envelope ?? '' : RT[r.kind] ? r.rt?.message ?? '' : r.query;
  $('query').setAttribute('aria-label', isSoap(r.kind) ? t('SOAP envelope') : 'GraphQL query');
  $('qTab').textContent = isSoap(r.kind) ? t('Envelope') : 'Query';
  $('vars').value = JSON.stringify(r.variables ?? {}, null, 2);
  fillRt(r);
  fillSoap(r);
  showSnippets();
  paintQuery();
  paintVars();
  $('send').disabled = false;
  $('save').textContent = t('Autosave');
  $('move').disabled = false;
  $('delReq').disabled = false;
  disarmDelete();
  $('sync').disabled = !isGql();
  const s = r.scripts ?? {};
  $('preScript').value = s.beforeRequest ?? '';
  $('postScript').value = s.afterResponse ?? '';
  paintPre();
  paintPost();
  markScripts();
  fillAuth(r.auth, r.inheritedAuth);
  fillHeaders(r.headers, r.inheritedHeaders);
  r.authKey = JSON.stringify([readAuth(), readHeaders()]); // to notice a token change later
  r.env = state.env.name; // the env the form was filled for: a late autosave must not write it into another env
  await Promise.all([refreshSchema(), refreshToken()]);
  resetExplorer();
  validateSoon();
  autoSyncSchema();
}

async function refreshSchema() {
  if (!state.req || !isGql()) {
    $('schemaStatus').textContent = isRt() ? t('{kind} — no GraphQL schema', { kind: RT[state.req.kind] }) : isSoap() ? t('SOAP request — operations come from the WSDL') : t('REST request — no schema');
    return;
  }
  const { meta } = await api(`/api/schema?file=${encodeURIComponent(state.req.file)}&env=${encodeURIComponent(state.env.name)}`);
  state.schema = meta;
  const label = { fallback: 'SCHEMA_URL', target: t('{env} itself', { env: state.env.name }), snapshot: 'Offline snapshot' };
  $('schemaStatus').innerHTML = meta
    ? `<b>${esc(label[meta.source] ?? `env ${meta.source}`)}</b>${meta.borrowed ? t(' (borrowed cache)') : ''} · ${meta.types ?? '?'} types${meta.fetchedAt ? t(' · fetched {ago}', { ago: ago(meta.fetchedAt) }) : ''}${meta.hash ? ` · sha ${esc(meta.hash)}` : ''}${meta.stale ? t(' · <span class="drift">cache expired</span>') : ''}${
        meta.targetRejected && /40[13]/.test(meta.targetRejected)
          ? t(' · <span class="drift">{env} answered {code} — put a token in the Authorization tab and the {env} schema loads by itself</span>', { env: esc(state.env.name), code: esc(meta.targetRejected) })
          : ''
      }`
    : /<[^>]+>|\{\{/.test(state.req.resolvedUrl ?? '<') ? t('No schema yet — enter a URL in the box above and the schema loads by itself') : t('No schema yet');
}

async function refreshToken() {
  const tok = await api(`/api/token?file=${encodeURIComponent(state.req.file)}&env=${encodeURIComponent(state.env.name)}`);
  const box = $('token');
  box.hidden = tok.kind !== 'tokenEndpoint';
  if (box.hidden) return;
  box.classList.remove('warn', 'bad');
  if (!tok.hasToken) {
    $('tokenText').textContent = t('No token yet — will log in when you press Send');
    box.classList.add('warn');
  } else if (tok.expiresAt) {
    const left = Math.round((Date.parse(tok.expiresAt) - Date.now()) / 60000);
    $('tokenText').textContent = left > 0 ? t('token: {left} min left', { left }) : (tok.hasRefresh ? t('token expired — will renew automatically when sending') : t('token expired — will log in again automatically when sending'));
    if (left <= 0) box.classList.add('warn');
  } else $('tokenText').textContent = t('Has a token (expiry unknown)');
  $('tokenText').title = t('Stored in {env}.local.env.yaml → {var}', { env: state.env.name, var: tok.varName });
}

// ---------- validation ----------
let vTimer;
function validateSoon() {
  clearTimeout(vTimer);
  vTimer = setTimeout(validate, 350);
}
async function validate() {
  // keep the explorer's ticks in line with what is typed
  updateSelected().then(() => !$('explorer').hidden && renderExplorer());
  const lint = $('lint');
  lint.innerHTML = '';
  if (!state.req) return;
  const notes = [];
  try {
    JSON.parse($('vars').value || '{}');
  } catch (e) {
    notes.push(t('Variables is not valid JSON: {error}', { error: e.message }));
  }
  let parts = { kind: 'fields', list: [] };
  if (isGql()) {
    const v = await api('/api/validate', { file: state.req.file, env: state.env.name, query: $('query').value });
    notes.push(...v.errors);
    parts = v.parts ?? parts;
  }
  paintRunPick(parts);
  lint.innerHTML = notes.map((n) => `<li>${esc(n)}</li>`).join('');
}

// Run menu next to Send: the whole query or one part of it — an operation, or a root field of the only operation.
// The pick is kept by name while the query is edited.
function paintRunPick({ kind, list }) {
  const sel = $('runPick');
  const keep = sel.value;
  sel.hidden = list.length < 2;
  sel.dataset.kind = kind;
  const all = kind === 'operations' ? t('All {n} operations (one by one)', { n: list.length }) : t('All {n} fields', { n: list.length });
  sel.innerHTML = `<option value="">${esc(all)}</option>${list.map((p) => `<option value="${esc(p.name)}">${esc(p.name)}</option>`).join('')}`;
  sel.value = list.some((p) => p.name === keep) ? keep : '';
}
const runPick = () => ($('runPick').hidden ? null : { kind: $('runPick').dataset.kind, name: $('runPick').value });

// ---------- autocomplete ----------
const ac = { items: [], index: 0, prefix: '' };
function caretXY(ta) {
  const mirror = document.createElement('div');
  const cs = getComputedStyle(ta);
  for (const p of ['font', 'padding', 'border', 'whiteSpace', 'tabSize', 'lineHeight', 'letterSpacing']) mirror.style[p] = cs[p];
  Object.assign(mirror.style, { position: 'absolute', visibility: 'hidden', width: `${ta.clientWidth}px`, whiteSpace: 'pre' });
  mirror.textContent = ta.value.slice(0, ta.selectionStart);
  const mark = document.createElement('span');
  mark.textContent = '\u200b';
  mirror.append(mark);
  document.body.append(mirror);
  const r = { x: mark.offsetLeft - ta.scrollLeft, y: mark.offsetTop - ta.scrollTop + parseFloat(cs.lineHeight) };
  mirror.remove();
  return r;
}

async function openAc(force = false) {
  const ta = $('query');
  if (!state.req || !isGql()) return;
  const res = await api('/api/complete', { file: state.req.file, env: state.env.name, query: ta.value, offset: ta.selectionStart });
  if (!res.items?.length || (!force && !res.prefix)) return closeAc();
  ac.items = res.items;
  ac.index = 0;
  ac.prefix = res.prefix;
  const list = $('ac');
  const src = state.schema ? t('{type} · from {src}', { type: res.type, src: state.schema.source === 'fallback' ? 'Dev' : state.schema.source }) : res.type;
  list.innerHTML = `<li class="ac-src">${esc(src)}</li>` + res.items
    .map((it, i) => `<li role="option" data-i="${i}" class="${it.deprecated ? 'deprecated' : ''}" aria-selected="${i === 0}" title="${esc(it.doc || it.args.join(', '))}"><span>${esc(it.label)}</span><small>${esc(it.detail)}</small></li>`)
    .join('');
  const { x, y } = caretXY(ta);
  Object.assign(list.style, { left: `${Math.min(x, ta.clientWidth - 270)}px`, top: `${y + 4}px` });
  list.hidden = false;
}
function closeAc() {
  $('ac').hidden = true;
  ac.items = [];
}
function pickAc(i = ac.index) {
  const it = ac.items[i];
  if (!it) return;
  const ta = $('query');
  ta.selectionStart -= ac.prefix.length;
  const indent = ta.value.slice(0, ta.selectionStart).split('\n').at(-1).match(/^\s*/)[0];
  if (it.hasSelection) insertText(ta, `${it.label} {\n${indent}  \n${indent}}`, indent.length + 2);
  else insertText(ta, it.label);
  closeAc();
  validateSoon();
}
function moveAc(d) {
  ac.index = (ac.index + d + ac.items.length) % ac.items.length;
  for (const li of $('ac').querySelectorAll('[role=option]')) li.setAttribute('aria-selected', String(Number(li.dataset.i) === ac.index));
  $('ac').querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
}
$('ac').addEventListener('mousedown', (e) => {
  const li = e.target.closest('[role=option]');
  if (li) {
    e.preventDefault();
    pickAc(Number(li.dataset.i));
  }
});
$('query').addEventListener('keydown', (e) => {
  if (!$('ac').hidden) {
    if (e.key === 'ArrowDown') return void (e.preventDefault(), moveAc(1));
    if (e.key === 'ArrowUp') return void (e.preventDefault(), moveAc(-1));
    if (e.key === 'Enter' || e.key === 'Tab') return void (e.preventDefault(), pickAc());
    if (e.key === 'Escape') return void (e.preventDefault(), closeAc());
  }
  if (e.key === ' ' && e.ctrlKey) {
    e.preventDefault();
    openAc(true);
  }
});
let acTimer;
$('query').addEventListener('input', (e) => {
  validateSoon();
  clearTimeout(acTimer);
  if (e.inputType?.startsWith('insert') && /\w$/.test($('query').value.slice(0, $('query').selectionStart))) acTimer = setTimeout(() => openAc(), 120);
  else closeAc();
});
$('query').addEventListener('blur', () => setTimeout(closeAc, 150));
$('vars').addEventListener('input', validateSoon);

// ---------- realtime: WebSocket / Socket.IO / gRPC ----------
// one live connection per request file: { id, kind, log, status, canSend, result?, es }
state.rt = {};
const rtConn = () => (state.req ? state.rt[state.req.file] : null);
const RT_SHORT = { WebSocketRequest: 'ws', SocketIORequest: 'sio', GrpcRequest: 'grpc' };

function fillRt(r) {
  document.body.classList.toggle('rt-mode', !!RT[r.kind]);
  $('rtBar').hidden = !RT[r.kind];
  if (!RT[r.kind]) {
    $('rtClose').hidden = true;
    $('send').innerHTML = 'Send <kbd>Ctrl+Enter</kbd>';
    return;
  }
  for (const el of $('rtBar').querySelectorAll('[data-rt]')) el.hidden = el.dataset.rt !== RT_SHORT[r.kind];
  const x = r.rt ?? {};
  $('rtProtocols').value = [].concat(x.protocols ?? []).join(', ');
  $('rtEvent').value = x.event ?? '';
  $('rtNamespace').value = x.namespace ?? '';
  $('rtAck').checked = !!x.ack;
  $('rtAuthPayload').value = typeof x.authPayload === 'string' ? x.authPayload : x.authPayload ? JSON.stringify(x.authPayload) : '';
  $('rtProto').value = x.proto ?? '';
  $('rtTls').checked = !!x.tls;
  const cur = x.service && x.method ? `${x.service}/${x.method}` : '';
  $('rtMethod').innerHTML = cur ? `<option value="${esc(cur)}">${esc(cur)}</option>` : '';
  $('rtHint').textContent = '';
  if (r.kind === 'GrpcRequest') loadProto();
  rtPaint();
}

function readRt() {
  const out = { message: $('query').value };
  const k = state.req.kind;
  if (k === 'WebSocketRequest') out.protocols = $('rtProtocols').value.trim();
  if (k === 'SocketIORequest') {
    Object.assign(out, { event: $('rtEvent').value.trim(), namespace: $('rtNamespace').value.trim(), ack: $('rtAck').checked, authPayload: $('rtAuthPayload').value.trim() });
  }
  if (k === 'GrpcRequest') {
    // a service name has dots but no "/"
    const [service = '', method = ''] = ($('rtMethod').value || '').split('/');
    Object.assign(out, { proto: $('rtProto').value.trim(), service, method, tls: $('rtTls').checked });
  }
  return out;
}

// services / methods of the .proto, for the Method list (the example message comes from here too)
let protoInfo = [];
async function loadProto(reload = false) {
  const proto = $('rtProto').value.trim();
  protoInfo = [];
  if (!proto) {
    $('rtHint').textContent = t('Enter the .proto file path, then pick a method');
    return;
  }
  try {
    const { services } = await api(`/api/grpc/describe?file=${encodeURIComponent(state.req.file)}&env=${encodeURIComponent(state.env.name)}&proto=${encodeURIComponent(proto)}${reload ? '&reload=1' : ''}`);
    protoInfo = services;
    const cur = $('rtMethod').value;
    const kindOf = (m) => (m.requestStream && m.responseStream ? ' · bidi stream' : m.responseStream ? ' · server stream' : m.requestStream ? ' · client stream' : '');
    $('rtMethod').innerHTML = services
      .flatMap((s) => s.methods.map((m) => [`${s.name}/${m.name}`, kindOf(m)]))
      .map(([v, tag]) => `<option value="${esc(v)}"${v === cur ? ' selected' : ''}>${esc(v)}${esc(tag)}</option>`)
      .join('');
    if (!cur && $('rtMethod').value) scheduleSave();
    $('rtHint').textContent = t('{n} methods in {file}', { n: services.reduce((n, s) => n + s.methods.length, 0), file: proto.split(/[\\/]/).at(-1) });
  } catch (err) {
    $('rtHint').textContent = err.message;
  }
}
const protoMethod = () => {
  const [service, method] = ($('rtMethod').value || '').split('/');
  return protoInfo.find((s) => s.name === service)?.methods.find((m) => m.name === method);
};

async function rtSend() {
  const file = state.req.file;
  const c = rtConn();
  const open = c && (c.status === 'open' || c.status === 'connecting');
  await saveNow();
  selectTab('body');
  try {
    if (open && c.canSend) {
      await api('/api/rt/send', { id: c.id, file, env: state.env.name, message: $('query').value, event: $('rtEvent').value.trim() || 'message', ack: $('rtAck').checked });
      return;
    }
    $('send').disabled = true;
    const r = await api('/api/rt/start', { file, env: state.env.name, auth: readAuth(), headers: readHeaders(), rt: readRt() });
    if (r.result) {
      // gRPC unary / client-streaming: one answer
      const res = r.result;
      state.rt[file] = { kind: state.req.kind, status: 'done', result: res, log: [{ t: Date.now(), dir: res.ok ? 'in' : 'sys', data: res.ok ? res.response : `${res.status}: ${tr(res.error)}`, error: !res.ok }] };
    } else rtFollow(file, r.id, state.req.kind, r.streaming);
  } catch (err) {
    state.rt[file] = { kind: state.req.kind, status: 'closed', log: [...(c?.log ?? []), { t: Date.now(), dir: 'sys', data: err.message, error: true }] };
  } finally {
    $('send').disabled = false;
    rtPaint();
    refreshToken();
  }
}

function rtFollow(file, id, kind, streaming) {
  state.rt[file]?.es?.close();
  const c = { id, kind, log: [], status: 'connecting', canSend: kind !== 'GrpcRequest' || !!streaming?.request };
  state.rt[file] = c;
  c.es = new EventSource(`/api/rt/events?id=${encodeURIComponent(id)}`);
  c.es.onmessage = (m) => {
    const e = JSON.parse(m.data);
    c.log.push(e);
    if (e.state) c.status = e.state;
    if (e.state === 'closed') c.es.close();
    if (state.req?.file === file) rtPaint();
  };
  c.es.onerror = () => {
    c.es.close();
    if (c.status !== 'closed') {
      c.status = 'closed';
      c.log.push({ t: Date.now(), dir: 'sys', data: t('Lost the connection to Hyperion — press Connect again'), error: true });
    }
    if (state.req?.file === file) rtPaint();
  };
}

$('rtClose').onclick = async () => {
  const c = rtConn();
  if (!c?.id) return;
  await api('/api/rt/close', { id: c.id }).catch(() => {});
  if (c.status !== 'closed') {
    c.status = 'closed';
    c.log.push({ t: Date.now(), dir: 'sys', data: t('Disconnected') });
  }
  c.es?.close();
  rtPaint();
};

function rtLine(e) {
  const shown = (v) => ($('unmask').checked ? v : mask(v, state.req?.maskFields ?? DEFAULT_MASK));
  let body;
  if (e.dir === 'sys' && typeof e.data === 'string') e = { ...e, data: tr(e.data) };
  if (typeof e.data === 'string') {
    try {
      const v = JSON.parse(e.data);
      body = v && typeof v === 'object' ? hlJSON(JSON.stringify(shown(v), null, 2)) : esc(e.data);
    } catch {
      body = esc(e.data);
    }
  } else body = hlJSON(JSON.stringify(shown(e.data), null, 2));
  const arrow = { in: '↓', out: '↑' }[e.dir] ?? '·';
  return `<li class="rt-${e.dir}${e.error ? ' err' : ''}"><span class="rt-dir" title="${e.dir === 'in' ? t('Received') : e.dir === 'out' ? t('Sent') : t('Status')}">${arrow}</span><time>${new Date(e.t).toLocaleTimeString()}</time>${e.event ? `<b class="rt-ev">${esc(e.event)}</b>` : ''}<pre>${body}</pre></li>`;
}

function rtPaint() {
  if (!isRt()) return;
  const c = rtConn();
  const grpc = state.req.kind === 'GrpcRequest';
  const open = c && (c.status === 'open' || c.status === 'connecting');
  $('send').innerHTML = `${open && c.canSend ? 'Send' : grpc ? 'Invoke' : 'Connect'} <kbd>Ctrl+Enter</kbd>`;
  $('send').disabled = !!open && !c.canSend; // a server stream is running: nothing to send
  $('rtClose').hidden = !open;
  $('rtClose').textContent = grpc ? t('Stop stream') : 'Disconnect';
  const [cls, text] = !c
    ? ['', grpc ? t('Not invoked yet') : t('Not connected')]
    : c.result
      ? [c.result.ok ? 'ok' : 'err', c.result.status]
      : c.status === 'open'
        ? ['ok', grpc ? 'streaming' : t('Connected')]
        : c.status === 'connecting'
          ? ['', t('Connecting…')]
          : [c.log.some((e) => e.error) ? 'err' : '', t('Closed')];
  $('status').className = `status ${cls}`;
  $('status').textContent = text;
  $('resMeta').textContent = c?.result ? `${c.result.timeMs} ms` : c ? t('{n} messages', { n: c.log.filter((e) => e.dir !== 'sys').length }) : '';
  const empty = grpc ? t('Press Invoke to call the method — the stream shows one message at a time') : t('Press Connect to connect, then Send to send the message in the box above');
  $('tab-body').innerHTML = c ? `<ol class="rt-log">${c.log.map(rtLine).join('')}</ol>` : `<div class="empty">${empty}</div>`;
  $('tab-body').scrollTop = $('tab-body').scrollHeight;
}

$('rtBar').addEventListener('input', scheduleSave);
$('rtBar').addEventListener('change', scheduleSave);
$('rtProto').addEventListener('change', () => loadProto(true));
$('rtExample').onclick = () => {
  const m = protoMethod();
  if (!m) return ($('rtHint').textContent = t('Pick a method first'));
  $('query').value = `${JSON.stringify(m.requestStream ? [m.example] : m.example, null, 2)}\n`;
  $('query').dispatchEvent(new Event('input'));
};

// ---------- SOAP: version, SOAPAction, WSDL operations (the editor is the envelope) ----------
let soapInfo = null; // services of the loaded WSDL: [{ name, ports: [{ name, address, soapVersion, operations: [{ name, action, envelope }] }] }]

const soapVersion = () => document.querySelector('input[name=soapVersion]:checked')?.value ?? '1.1';
function setSoapVersion(v) {
  for (const r of document.querySelectorAll('input[name=soapVersion]')) r.checked = r.value === (v === '1.2' ? '1.2' : '1.1');
}
function soapHint(text = '', bad = false) {
  $('soapHint').textContent = text;
  $('soapHint').classList.toggle('bad', bad);
}

function fillSoap(r) {
  const on = isSoap(r.kind);
  document.body.classList.toggle('soap-mode', on);
  $('soapBar').hidden = !on;
  soapInfo = null;
  if (!on) return;
  const s = r.soap ?? {};
  setSoapVersion(s.soapVersion);
  $('soapAction').value = s.action ?? '';
  $('soapWsdl').value = s.wsdl ?? '';
  // until the WSDL is loaded the list holds just the saved operation
  $('soapOp').innerHTML = s.operation ? `<option value="${esc(s.operation)}" data-name="${esc(s.operation)}">${esc(s.operation)}</option>` : `<option value="">${t('Load the WSDL first')}</option>`;
  soapHint();
  if (s.wsdl) loadWsdl();
}

function readSoap() {
  const opt = $('soapOp').selectedOptions[0];
  return {
    soapVersion: soapVersion(),
    action: $('soapAction').value.trim(),
    envelope: $('query').value,
    wsdl: $('soapWsdl').value.trim(),
    operation: opt?.dataset.name ?? '',
  };
}

// GET /api/soap/wsdl → the Operation list (grouped by port when the WSDL has more than one)
async function loadWsdl() {
  const wsdl = $('soapWsdl').value.trim();
  const file = state.req?.file;
  soapInfo = null;
  if (!wsdl) return soapHint(t('Enter the WSDL URL or file path, then press Load'));
  $('soapLoad').disabled = true;
  soapHint(t('Loading the WSDL…'));
  try {
    const { services = [], notes = [] } = await api(`/api/soap/wsdl?file=${encodeURIComponent(file)}&env=${encodeURIComponent(state.env.name)}&wsdl=${encodeURIComponent(wsdl)}`);
    if (state.req?.file !== file) return;
    soapInfo = services;
    const cur = readSoap();
    const ports = services.flatMap((s, si) => s.ports.map((p, pi) => ({ s, p, si, pi })));
    // the saved operation in the port of the saved version, else the first port that has it
    const want = ports.find(({ p }) => p.soapVersion === cur.soapVersion && p.operations.some((o) => o.name === cur.operation)) ?? ports.find(({ p }) => p.operations.some((o) => o.name === cur.operation));
    const option = ({ p, si, pi }) => p.operations
      .map((o, oi) => `<option value="${esc(o.name)}" data-name="${esc(o.name)}" data-key="${si}.${pi}.${oi}"${want?.p === p && o.name === cur.operation ? ' selected' : ''}>${esc(o.name)}</option>`)
      .join('');
    const list = ports.length > 1
      ? ports.map((x) => `<optgroup label="${esc(`${x.s.name} / ${x.p.name} · SOAP ${x.p.soapVersion}`)}">${option(x)}</optgroup>`).join('')
      : ports.map(option).join('');
    $('soapOp').innerHTML = `<option value=""${want ? '' : ' selected'}>${t('Pick an operation')}</option>${list}`;
    const n = ports.reduce((sum, { p }) => sum + p.operations.length, 0);
    // the address requests go to: the saved operation's port, else the first port of the saved version, else the first
    const port = want?.p ?? ports.find(({ p }) => p.soapVersion === cur.soapVersion)?.p ?? ports[0]?.p;
    const urlSet = await fillSoapUrl(port?.address, wsdl);
    soapHint([
      t('{n} operations in {service}', { n, service: services.map((s) => s.name).join(', ') || wsdl }),
      ...(urlSet ? [t('URL set from the WSDL: {address}', { address: port.address })] : []),
      ...notes.map(tr),
    ].join(' · '));
  } catch (err) {
    if (state.req?.file === file) soapHint(err.message, true);
  } finally {
    $('soapLoad').disabled = false;
  }
}

// a SOAP URL that is still the WSDL's own address (…?wsdl) or empty: requests belong at the service address
const isWsdlUrl = (u) => /\?wsdl\b/i.test(u);
async function fillSoapUrl(address, wsdl) {
  if (!address || !state.req || !isSoap()) return false;
  const now = $('execUrl').value.trim();
  if (now && !isWsdlUrl(now) && now !== wsdl) return false; // a real URL is kept
  $('execUrl').value = address;
  await saveUrl(); // the env variable when the URL is {{SOAP_URL}}, else the request's own URL
  return true;
}

function soapPicked() {
  const key = $('soapOp').selectedOptions[0]?.dataset.key;
  if (!key || !soapInfo) return null;
  const [si, pi, oi] = key.split('.').map(Number);
  const port = soapInfo[si]?.ports[pi];
  const op = port?.operations[oi];
  return op ? { port, op } : null;
}

// the starter envelope (an empty Body) is not worth asking about
const emptyEnvelope = (x) => !x.trim() || /<([\w.-]+:)?Body\b[^>]*?(\/>|>\s*<\/([\w.-]+:)?Body\s*>)/.test(x);

$('soapLoad').onclick = loadWsdl;
$('soapWsdl').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    loadWsdl();
  }
});
$('soapSample').onclick = async () => {
  if (!soapInfo && $('soapWsdl').value.trim()) await loadWsdl();
  const hit = soapPicked();
  if (!hit) return soapHint(soapInfo ? t('Pick an operation first') : t('Load the WSDL and pick an operation first'), true);
  const { port, op } = hit;
  const cur = $('query').value;
  if (!emptyEnvelope(cur) && cur.trim() !== op.envelope.trim()) {
    const ok = await askForm({
      title: t('Replace the envelope?'),
      desc: t('The envelope in the editor is replaced with a sample for {op} — what is there now is lost', { op: op.name }),
      fields: [],
      submit: t('Replace'),
      onSubmit: async () => true,
    });
    if (!ok) return;
  }
  $('query').value = op.envelope.endsWith('\n') ? op.envelope : `${op.envelope}\n`;
  $('soapAction').value = op.action ?? '';
  setSoapVersion(port.soapVersion);
  $('query').dispatchEvent(new Event('input')); // repaint + autosave
  soapHint(t('Sample envelope for {op} (SOAP {v}) — replace the ? values', { op: op.name, v: port.soapVersion }));
};
// picking an operation: SOAPAction and version follow it, and so does the envelope unless it holds your edits
// (still empty / the starter / an untouched sample of any operation) — then Sample envelope replaces it on purpose
const isSampleEnvelope = (x) => (soapInfo ?? []).some((s) => s.ports.some((p) => p.operations.some((o) => o.envelope.trim() === x.trim())));
$('soapOp').addEventListener('change', () => {
  const hit = soapPicked();
  if (!hit) return;
  const { port, op } = hit;
  $('soapAction').value = op.action ?? '';
  setSoapVersion(port.soapVersion);
  const cur = $('query').value;
  if (emptyEnvelope(cur) || isSampleEnvelope(cur)) {
    $('query').value = op.envelope.endsWith('\n') ? op.envelope : `${op.envelope}\n`;
    soapHint(t('Sample envelope for {op} (SOAP {v}) — replace the ? values', { op: op.name, v: port.soapVersion }));
  } else {
    soapHint(t('SOAPAction set for {op} — your edited envelope was kept · press Sample envelope to replace it', { op: op.name }));
  }
  $('query').dispatchEvent(new Event('input')); // repaint + autosave
});
$('soapBar').addEventListener('input', scheduleSave);
$('soapBar').addEventListener('change', scheduleSave);

// ---------- send ----------
function currentOp() {
  const q = $('query').value;
  const m = q.match(/^\s*(?:#[^\n]*\n\s*)*(query|mutation|subscription)\b\s*([A-Za-z_]\w*)?/);
  // the operation written in the query wins over a saved operationName from before the query was edited
  return { type: m?.[1] ?? 'query', name: m?.[2] ?? state.req.operationName ?? state.req.name };
}

async function send() {
  if (!state.req || $('send').disabled) return;
  if (isRt()) return rtSend();
  let variables;
  try {
    variables = JSON.parse($('vars').value || '{}');
  } catch {
    return validate();
  }
  const pick = isGql() ? runPick() : null;
  if (pick?.kind === 'operations' && !pick.name) return sendAll();
  const body = { file: state.req.file, env: state.env.name, variables, auth: readAuth(), headers: readHeaders(), scripts: readScripts() };
  if (isSoap()) body.soap = readSoap();
  else if (state.req.kind === 'HttpRequest') body.body = $('query').value;
  else body.query = $('query').value;
  let op = currentOp();
  if (pick?.name) {
    const split = await api('/api/graphql/split', { query: body.query, variables });
    const part = split[pick.kind].find((p) => p.name === pick.name);
    if (part) {
      Object.assign(body, { query: part.query, variables: part.variables });
      op = { type: part.type, name: part.name };
    }
  }
  // a SOAP call is a POST like a REST write: sent without the mutation question
  const writes = isSoap() || (state.req.kind === 'HttpRequest' ? !['GET', 'HEAD', 'OPTIONS'].includes(state.req.method) : op.type === 'mutation');
  // a GraphQL mutation sent to prod (protected env) asks first: ตกลง / ยกเลิก. Other envs, queries and REST go straight out
  if (state.env.protected && state.req.kind !== 'HttpRequest' && !isSoap() && op.type === 'mutation') {
    const ok = await askForm({
      title: t('Send mutation {name}?', { name: op.name }),
      desc: t('To {env} — real data · the mutation changes data in the system', { env: state.env.title ?? state.env.name }),
      fields: [],
      submit: t('OK'),
      danger: true,
      onSubmit: async () => true,
    });
    if (!ok) return;
  }
  // the server's protected-env guard is for the CLI; in the app the dialog above is the check
  if (state.env.protected && writes) body.confirm = true;
  $('send').disabled = true;
  $('send').classList.add('busy');
  try {
    state.result = await api('/api/run', body);
    renderResult();
  } catch (err) {
    state.result = { error: err.message, tests: [], warnings: [], logs: [] };
    renderResult();
  } finally {
    $('send').disabled = false;
    $('send').classList.remove('busy');
    refreshToken();
  }
}

// GraphQL runs one operation per request: send each in turn, stop at the first that fails (earlier ones stay done)
async function sendAll() {
  if (!state.req || !isGql() || $('send').disabled) return;
  let variables;
  try {
    variables = JSON.parse($('vars').value || '{}');
  } catch {
    return validate();
  }
  const { operations } = await api('/api/graphql/split', { query: $('query').value, variables });
  const mutations = operations.filter((o) => o.type === 'mutation');
  if (state.env.protected && mutations.length) {
    const ok = await askForm({
      title: t('Send {n} operations?', { n: operations.length }),
      desc: t('To {env} — real data · these mutations change data: {list}', { env: state.env.title ?? state.env.name, list: mutations.map((o) => o.name).join(', ') }),
      fields: [],
      submit: t('OK'),
      danger: true,
      onSubmit: async () => true,
    });
    if (!ok) return;
  }
  const base = { file: state.req.file, env: state.env.name, auth: readAuth(), headers: readHeaders(), scripts: readScripts() };
  state.opRuns = operations.map((op) => ({ op, result: null }));
  state.opBusy = true;
  $('send').disabled = $('runPick').disabled = true;
  $('send').classList.add('busy');
  try {
    for (const run of state.opRuns) {
      paintOpRuns();
      const confirm = state.env.protected && run.op.type === 'mutation' ? { confirm: true } : {};
      run.result = await api('/api/run', { ...base, ...confirm, query: run.op.query, variables: run.op.variables }).catch((err) => ({ error: err.message, tests: [], warnings: [], logs: [] }));
      state.result = run.result;
      renderResult();
      if (!resultOk(run.result)) break;
    }
  } finally {
    state.opBusy = false;
    $('send').disabled = $('runPick').disabled = false;
    $('send').classList.remove('busy');
    paintOpRuns();
    refreshToken();
  }
}

// one row per operation of the last send-all; shown while its result is the one on screen
function paintOpRuns() {
  const box = $('opRuns');
  const runs = state.opRuns;
  box.hidden = !(runs && (state.opBusy || runs.some((x) => x.result === state.result)));
  if (box.hidden) return;
  const current = runs.findIndex((x) => !x.result);
  box.innerHTML = runs
    .map(({ op, result: r }, i) => {
      const gqlErrors = r?.response?.json?.errors?.length;
      const [cls, text] = !r
        ? ['wait', !state.opBusy ? t('Not sent') : i === current ? t('Sending…') : t('Waiting')]
        : resultOk(r)
          ? ['ok', [r.status, r.timeMs != null && `${r.timeMs} ms`].filter(Boolean).join(' · ')]
          : ['err', r.blocked ? t('Blocked') : gqlErrors ? `${r.status} · ${t('errors')}` : r.status ?? t('Failed')];
      return `<button type="button" class="op-run" data-i="${i}"${r ? '' : ' disabled'}${r && r === state.result ? ' aria-current="true"' : ''}><span class="op ${esc(op.type)}">${esc(op.type)}</span><span class="op-run-name">${esc(op.name)}</span><span class="op-run-state ${cls}">${esc(text)}</span></button>`;
    })
    .join('');
}
$('opRuns').addEventListener('click', (e) => {
  const run = state.opRuns?.[e.target.closest('.op-run')?.dataset.i];
  if (!run?.result) return;
  state.result = run.result;
  renderResult();
});

const resultOk = (r) => r.status != null && r.status < 400 && !r.error && !r.soapFault && !r.response?.json?.errors?.length;

function renderResult() {
  const r = state.result;
  const ok = resultOk(r);
  paintOpRuns();
  $('status').className = `status ${r.status == null ? 'err' : ok ? 'ok' : 'err'}`;
  $('status').textContent = r.blocked ? t('Blocked') : r.status ?? t('Failed');
  $('resMeta').textContent = [r.timeMs != null && `${r.timeMs} ms`, kb(r.size)].filter(Boolean).join(' · ');

  const banners = [];
  if (r.error) banners.push(`<div class="banner err">${esc(tr(r.error))}</div>`);
  const fault = r.soapFault;
  if (fault) {
    banners.push(`<div class="banner err soap-fault" role="alert"><b>SOAP Fault</b>${fault.code ? ` <code>${esc(fault.code)}</code>` : ''}${fault.string ? ` — ${esc(fault.string)}` : ''}</div>`);
  }
  // the server also writes the fault as a warning line: the red banner above already says it
  for (const w of r.warnings ?? []) if (!(fault && /^SOAP Fault:/.test(w))) banners.push(`<div class="banner warn">${esc(tr(w))}</div>`);
  const resp = r.response;
  const maskFields = state.view === 'flow' ? DEFAULT_MASK : state.req?.maskFields ?? DEFAULT_MASK;
  bodyData = null;
  if (resp?.json !== undefined) {
    const shown = $('unmask').checked ? resp.json : mask(resp.json, maskFields);
    bodyData = { raw: `<pre>${hlJSON(JSON.stringify(shown, null, 2))}</pre>`, rawLabel: 'JSON', tables: findTables(shown) };
  } else if (isXmlBody(resp?.text, resp?.headers)) {
    const shown = $('unmask').checked ? resp.text : maskXML(resp.text, maskFields);
    bodyData = { raw: `<pre class="xml">${hlXML(prettyXML(shown)).trimEnd()}</pre>`, rawLabel: 'XML', tables: xmlTables(shown) };
  } else if (resp?.text) bodyData = { raw: `<pre>${esc(resp.text)}</pre>`, tables: [] };
  if (bodyView.result !== r) Object.assign(bodyView, { result: r, tableIndex: 0, sort: null });
  $('tab-body').innerHTML = banners.join('') + (bodyData ? bodyBar() + '<div id="bodyView"></div>' : banners.length ? '' : t('<div class="empty">No body</div>'));
  if (bodyData) paintBody();

  const tests = r.tests ?? [];
  const failed = tests.filter((t) => !t.pass).length;
  $('testCount').textContent = tests.length ? `${tests.length - failed}/${tests.length}` : '';
  $('testCount').className = failed ? 'fail' : '';
  $('tab-tests').innerHTML = tests.length
    ? `<ul class="tests">${tests.map((t) => `<li class="${t.pass ? 'pass' : 'fail'}">${esc(t.name)}${t.error ? `<small>${esc(tr(t.error))}</small>` : ''}</li>`).join('')}</ul>`
    : `<div class="empty">${t('This request has no tests yet')}<br><button type="button" class="ghost small" data-write-test>${t('Write a test')}</button></div>`;

  // once per response: showing it again (a send-all row, Show patient data) must not repeat its lines
  if (!r.logged) state.logs.push(...(r.logs ?? []).map((l) => `${new Date().toLocaleTimeString()}  ${tr(l)}`));
  r.logged = true;
  renderLog();
  $('tab-headers').innerHTML = resp?.headers
    ? `<table class="kv">${Object.entries(resp.headers).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(v)}</td></tr>`).join('')}</table>`
    : '';
  if (failed && !r.error) selectTab('tests');
  else if (!resp && (r.logs ?? []).length && !r.error) selectTab('log');
  else selectTab('body');
}

// ---------- response body: table or raw view, both searchable ----------
const BODY_KEY = 'hyperion.bodyView';
const ROW_LIMIT = 500;
let bodyData = null; // { raw: highlighted <pre>, rawLabel, tables: findTables() of the masked JSON or XML }
const bodyView = { mode: readBodyMode(), tableIndex: 0, query: '', sort: null, result: null };
function readBodyMode() {
  try {
    return localStorage.getItem(BODY_KEY) === 'table' ? 'table' : 'raw';
  } catch {
    return 'raw';
  }
}
function xmlTables(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  return doc.getElementsByTagName('parsererror').length ? [] : findTables(xmlToObject(doc.documentElement));
}
const bodyMode = () => (bodyView.mode === 'table' && bodyData.tables.length ? 'table' : 'raw');

function bodyBar() {
  const { tables } = bodyData;
  const mode = bodyMode();
  const seg = tables.length
    ? `<div class="seg" role="radiogroup">${[['raw', bodyData.rawLabel], ['table', t('Table')]].map(([v, label]) => `<label><input type="radio" name="bodyMode" value="${v}"${mode === v ? ' checked' : ''}>${label}</label>`).join('')}</div>`
    : '';
  const pick = mode === 'table' && tables.length > 1
    ? `<select id="bodyTable">${tables.map((x, i) => `<option value="${i}"${i === bodyView.tableIndex ? ' selected' : ''}>${esc(x.path)} (${x.rows.length})</option>`).join('')}</select>`
    : '';
  const copy = mode === 'table' ? `<button type="button" class="ghost small" id="bodyCopy" title="${esc(t('Copy the rows on screen (all of them, search applied) — paste into Excel'))}">${t('Copy table')}</button>` : '';
  return `<div class="body-bar">${seg}${pick}<input type="search" id="bodyQuery" placeholder="${esc(t('Search in the response'))}" value="${esc(bodyView.query)}" autocomplete="off" spellcheck="false"><span class="meta" id="bodyCount"></span>${copy}</div>`;
}

// text with every match of q in <mark>; q is already lower-case
function marked(text, q) {
  const low = text.toLocaleLowerCase();
  if (!q || low.length !== text.length) return esc(text);
  let out = '';
  let last = 0;
  for (let i = low.indexOf(q); i !== -1; i = low.indexOf(q, last)) {
    out += `${esc(text.slice(last, i))}<mark>${esc(text.slice(i, i + q.length))}</mark>`;
    last = i + q.length;
  }
  return out + esc(text.slice(last));
}

function paintBody() {
  const q = bodyView.query.trim().toLocaleLowerCase();
  const view = $('bodyView');
  if (bodyMode() === 'raw') {
    view.innerHTML = bodyData.raw;
    const n = q ? markRaw(view.firstElementChild, q) : 0;
    $('bodyCount').textContent = q ? t('{n} matches', { n }) : '';
    const first = view.querySelector('mark');
    first?.classList.add('cur');
    first?.scrollIntoView({ block: 'center' });
    return;
  }
  const table = bodyData.tables[bodyView.tableIndex] ?? bodyData.tables[0];
  table.columns ??= columnsOf(table.rows);
  table.flat ??= table.rows.map((row) => flatRow(row, table.columns));
  const copyBtn = (r, c) => `<button type="button" class="cell-copy" data-r="${r}" data-c="${c}" tabindex="-1" title="${esc(t('Copy value'))}" aria-label="${esc(t('Copy value'))}">${COPY_ICON}</button>`;
  const cell = (text, r, c) => `<td title="${esc(text)}">${copyBtn(r, c)}${marked(text, q)}</td>`;
  if (table.rows.length === 1) {
    const pairs = table.columns.map((c, i) => [c, table.flat[0][i]]);
    const hits = filterRows(pairs, q);
    bodyView.shown = hits;
    $('bodyCount').textContent = t('{n} of {total} fields', { n: hits.length, total: pairs.length });
    view.innerHTML = `<table class="rtable fields-view"><thead><tr><th>${t('Field')}</th><th>${t('Value')}</th></tr></thead><tbody>${hits.map((i) => `<tr><th scope="row">${marked(pairs[i][0], q)}</th>${cell(pairs[i][1], 0, i)}</tr>`).join('')}</tbody></table>`;
    return;
  }
  const { sort } = bodyView;
  const order = sort ? sortRows(table.flat, sort.col, sort.dir) : table.flat.map((_, i) => i);
  const keep = new Set(filterRows(table.flat, q));
  const rows = order.filter((i) => keep.has(i));
  bodyView.shown = rows;
  $('bodyCount').textContent = t('{n} of {total} rows', { n: rows.length, total: table.flat.length });
  const head = table.columns
    .map((c, i) => `<th data-col="${i}"${sort?.col === i ? ` aria-sort="${sort.dir === 'asc' ? 'ascending' : 'descending'}"` : ''}>${esc(c)}${sort?.col === i ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}</th>`)
    .join('');
  const body = rows.slice(0, ROW_LIMIT).map((i) => `<tr><td class="rn">${i + 1}</td>${table.flat[i].map((text, c) => cell(text, i, c)).join('')}</tr>`).join('');
  const more = rows.length > ROW_LIMIT ? `<div class="banner warn">${t('Showing {n} of {total} rows — search to narrow down', { n: ROW_LIMIT, total: rows.length })}</div>` : '';
  view.innerHTML = `<table class="rtable"><thead><tr><th class="rn">#</th>${head}</tr></thead><tbody>${body}</tbody></table>${more}`;
}

const COPY_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';

// Copy: the full value of one cell, or the rows on screen as tab-separated text
async function copyBody(target) {
  const table = bodyData.tables[bodyView.tableIndex] ?? bodyData.tables[0];
  table.copy ??= table.rows.map((row) => copyValues(row, table.columns));
  let text;
  if (target.id === 'bodyCopy') {
    text = table.rows.length === 1
      ? toTsv(bodyView.shown.map((i) => [table.columns[i], table.copy[0][i]]))
      : toTsv([table.columns, ...bodyView.shown.map((i) => table.copy[i])]);
  } else text = table.copy[target.dataset.r][target.dataset.c];
  try {
    await navigator.clipboard.writeText(text);
    target.classList.add('copied');
    setTimeout(() => target.classList.remove('copied'), 1200);
  } catch {
    alert(t('Could not copy — the clipboard is blocked'));
  }
}

// wraps matches inside each text node of the highlighted <pre>; returns the count
function markRaw(pre, q) {
  const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  let n = 0;
  for (const node of nodes) {
    if (!node.data.toLocaleLowerCase().includes(q)) continue;
    const span = document.createElement('span');
    span.innerHTML = marked(node.data, q);
    n += span.querySelectorAll('mark').length;
    node.replaceWith(...span.childNodes);
  }
  return n;
}

function nextMark() {
  const marks = [...$('bodyView').querySelectorAll('mark')];
  if (!marks.length) return;
  const at = marks.findIndex((m) => m.classList.contains('cur'));
  marks[at]?.classList.remove('cur');
  const next = marks[(at + 1) % marks.length];
  next.classList.add('cur');
  next.scrollIntoView({ block: 'center' });
}

let bodyTimer;
const tabBody = $('tab-body');
tabBody.addEventListener('input', (e) => {
  if (e.target.id !== 'bodyQuery') return;
  bodyView.query = e.target.value;
  clearTimeout(bodyTimer);
  bodyTimer = setTimeout(paintBody, 120);
});
tabBody.addEventListener('keydown', (e) => {
  if (e.target.id !== 'bodyQuery' || e.key !== 'Enter' || bodyMode() !== 'raw') return;
  e.preventDefault();
  nextMark();
});
tabBody.addEventListener('change', (e) => {
  if (e.target.name === 'bodyMode') {
    bodyView.mode = e.target.value;
    try {
      localStorage.setItem(BODY_KEY, bodyView.mode);
    } catch {}
  } else if (e.target.id === 'bodyTable') Object.assign(bodyView, { tableIndex: Number(e.target.value), sort: null });
  else return;
  tabBody.querySelector('.body-bar').outerHTML = bodyBar();
  paintBody();
});
tabBody.addEventListener('click', (e) => {
  const copy = e.target.closest('.cell-copy, #bodyCopy');
  if (copy) return void copyBody(copy);
  const th = e.target.closest('th[data-col]');
  if (!th) return;
  const col = Number(th.dataset.col);
  const s = bodyView.sort;
  bodyView.sort = s?.col !== col ? { col, dir: 'asc' } : s.dir === 'asc' ? { col, dir: 'desc' } : null;
  paintBody();
});

function renderLog() {
  $('logCount').textContent = state.logs.length || '';
  $('tab-log').innerHTML = state.logs.length
    ? `<ul class="log">${state.logs.slice(-200).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
    : t('<div class="empty">No log yet — login / token renewal / schema sync show up here</div>');
}

function selectTab(name) {
  for (const b of document.querySelectorAll('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === name));
  for (const t of ['body', 'tests', 'log', 'headers']) $(`tab-${t}`).hidden = t !== name;
}
for (const b of document.querySelectorAll('[data-tab]')) b.onclick = () => selectTab(b.dataset.tab);

// ---------- request tabs: Query / Authorization / Headers / Scripts ----------
// ---------- Scripts tab: pre-request / post-response (tests), autosaved, sent as edited ----------
const readScripts = () => ({ beforeRequest: $('preScript').value, afterResponse: $('postScript').value });
const markScripts = () => ($('scriptsDot').hidden = !$('preScript').value.trim() && !$('postScript').value.trim());

const SNIPPETS = {
  status: () => `$test(${JSON.stringify(t('status is 200'))}, () => {\n  $expect($res.status).toBe(200);\n});\n`,
  noErrors: () => `$test(${JSON.stringify(t('no GraphQL errors'))}, () => {\n  $expect($res.json?.errors).toBeUndefined();\n});\n`,
  hasField: () => `$test(${JSON.stringify(t('data is returned'))}, () => {\n  $expect($res.json?.data).toBeTruthy();\n});\n`,
  time: () => `$test(${JSON.stringify(t('faster than 1 s'))}, () => {\n  $expect($res.timeMs < 1000).toBe(true);\n});\n`,
  save: () => `// ${t('keep a value for the next requests: use it as {{NAME}}')}\n$env.set("NAME", $res.json?.data);\n`,
  // SOAP: $res.xml(name) is the text of the first element with that local name (namespace prefix ignored)
  soapNoFault: () => `$test(${JSON.stringify(t('no SOAP Fault'))}, () => {\n  $expect($res.xml("Fault")).toBeUndefined();\n});\n`,
  soapRead: () => `// ${t('text of the first <TagName> in the response (namespace prefix ignored) — use it as {{NAME}}')}\n$env.set("NAME", $res.xml("TagName"));\n`,
};
// SOAP requests get the XML snippets instead of the JSON / GraphQL ones
function showSnippets() {
  const soap = isSoap();
  for (const b of $('snippets').querySelectorAll('[data-snippet]')) {
    b.hidden = soap ? ['noErrors', 'hasField', 'save'].includes(b.dataset.snippet) : b.dataset.snippet.startsWith('soap');
  }
}
// a snippet goes at the cursor (on its own line) of the post-response box
function addSnippet(key) {
  const ta = $('postScript');
  const before = ta.value.slice(0, ta.selectionStart);
  insertText(ta, `${before && !before.endsWith('\n') ? '\n' : ''}${SNIPPETS[key]()}`);
  ta.focus();
}
$('snippets').addEventListener('click', (e) => {
  const b = e.target.closest('[data-snippet]');
  if (b) addSnippet(b.dataset.snippet);
});
$('tab-tests').addEventListener('click', (e) => {
  if (!e.target.closest('[data-write-test]')) return;
  selectReqTab('scripts');
  const ta = $('postScript');
  ta.selectionStart = ta.selectionEnd = ta.value.length;
  if (!ta.value.trim()) addSnippet(isGql() ? 'noErrors' : isSoap() ? 'soapNoFault' : 'status');
  ta.focus();
});

function selectReqTab(name) {
  for (const b of document.querySelectorAll('[data-rtab]')) b.setAttribute('aria-selected', String(b.dataset.rtab === name));
  for (const t of ['query', 'auth', 'headers', 'scripts']) $(`rtab-${t}`).hidden = t !== name;
}
for (const b of document.querySelectorAll('[data-rtab]')) b.onclick = () => selectReqTab(b.dataset.rtab);

const AUTH_LABEL = { none: t('None'), bearer: 'Bearer Token', basic: 'Basic Auth', apiKey: 'API Key', tokenEndpoint: t('Login (auto-renew)') };

function showAuthFields() {
  const t = $('authType').value;
  for (const el of document.querySelectorAll('[data-auth]')) el.hidden = el.dataset.auth !== t;
  $('authInherit').hidden = t !== 'inherit';
  $('authDot').hidden = t === 'inherit';
}

function fillAuth(auth, inherited) {
  const a = auth && typeof auth === 'object' ? auth : { type: auth === 'none' ? 'none' : 'inherit' };
  // a kind this tab cannot edit (e.g. a request-level login) stays exactly as it is in the file
  $('authType').querySelector('option[value=keep]')?.remove();
  if (!['inherit', 'none', 'bearer', 'basic', 'apiKey'].includes(a.type)) {
    $('authType').insertAdjacentHTML('beforeend', t('<option value="keep">{label} (set in file)</option>', { label: esc(AUTH_LABEL[a.type] ?? a.type) }));
  }
  $('authType').value = $('authType').querySelector(`option[value="${a.type}"]`) ? a.type : 'keep';
  $('bearerToken').value = a.bearer?.token ?? a.token ?? '';
  $('basicUser').value = a.basic?.username ?? '';
  $('basicPass').value = a.basic?.password ?? '';
  $('apiKeyName').value = a.apiKey?.name ?? '';
  $('apiKeyValue').value = a.apiKey?.value ?? '';
  $('apiKeyIn').value = a.apiKey?.in ?? 'header';
  $('authEnv').textContent = t('Saved for env {env} only — other envs keep their own', { env: state.env.title ?? state.env.name });
  $('authInherit').textContent = t('Uses the collection auth: {label} — change it with the collection Settings button', { label: AUTH_LABEL[inherited] ?? inherited });
  showAuthFields();
  showBearerHint();
}

function readAuth() {
  const t = $('authType').value;
  if (t === 'inherit' || t === 'none') return t;
  if (t === 'keep') return state.req.auth;
  if (t === 'bearer') return { type: 'bearer', bearer: { token: $('bearerToken').value.trim() } };
  if (t === 'basic') return { type: 'basic', basic: { username: $('basicUser').value, password: $('basicPass').value } };
  return { type: 'apiKey', apiKey: { in: $('apiKeyIn').value, name: $('apiKeyName').value.trim(), value: $('apiKeyValue').value } };
}

// header names and their usual values, offered in the Headers tab so they need not be typed
const HEADER_HINTS = {
  'Content-Type': ['application/json', 'application/json; charset=utf-8', 'application/x-www-form-urlencoded', 'multipart/form-data', 'text/xml; charset=utf-8', 'application/soap+xml; charset=utf-8', 'text/plain'],
  Accept: ['application/json', '*/*', 'application/xml', 'text/xml', 'text/plain'],
  Authorization: ['Bearer {{BEARER_TOKEN}}', 'Basic '],
  'Accept-Language': ['th-TH', 'th', 'en-US', 'th-TH,en;q=0.8'],
  'Accept-Encoding': ['gzip, deflate, br', 'identity'],
  'Cache-Control': ['no-cache', 'no-store', 'max-age=0'],
  'X-Api-Key': ['{{API_KEY}}'],
  'X-Request-Id': ['{{$uuid}}'],
  'X-Correlation-Id': ['{{$uuid}}'],
  'If-None-Match': [],
  'User-Agent': ['Hyperion'],
  Cookie: [],
  Origin: [],
  Referer: [],
};
$('hdrNames').innerHTML = Object.keys(HEADER_HINTS).map((n) => `<option value="${esc(n)}">`).join('');
// like Postman: no add button, an empty row always waits at the end; the boxes offer the usual names and values
function hintHeaderRows() {
  const box = $('reqHeaders');
  const rows = [...box.querySelectorAll('.kv-row')];
  const last = rows.at(-1);
  if (!last || last.querySelector('.k').value.trim() || last.querySelector('.v').value) box.insertAdjacentHTML('beforeend', kvRow());
  for (const row of box.querySelectorAll('.kv-row')) {
    row.querySelector('.k').setAttribute('list', 'hdrNames');
    row.querySelector('.k').placeholder = t('Header');
    row.querySelector('.v').setAttribute('list', 'hdrValues');
    row.classList.remove('blank');
  }
  box.querySelector('.kv-row:last-child').classList.add('blank');
}
$('reqHeaders').addEventListener('focusin', (e) => {
  if (!e.target.matches('.kv-row .v')) return;
  const name = e.target.closest('.kv-row').querySelector('.k').value.trim().toLowerCase();
  const values = Object.entries(HEADER_HINTS).find(([n]) => n.toLowerCase() === name)?.[1] ?? [];
  $('hdrValues').innerHTML = values.map((v) => `<option value="${esc(v)}">`).join('');
});

function fillHeaders(headers, inherited) {
  const box = $('reqHeaders');
  box.innerHTML = Object.entries(headers ?? {}).map(([k, v]) => kvRow(k, v)).join('');
  const inh = Object.entries(inherited ?? {});
  $('inheritedHeaders').innerHTML = inh.length
    ? `<p class="hint">${t('Also sent, from the collection (a header above with the same name overrides it)')}</p>${inh.map(([k, v]) => `<div class="kv-row inherited"><input class="k" value="${esc(k)}" disabled><input class="v" value="${esc(v)}" disabled><span></span></div>`).join('')}`
    : '';
  $('headersDot').hidden = !Object.keys(headers ?? {}).length;
  hintHeaderRows();
}

function readHeaders() {
  return Object.fromEntries(
    [...$('reqHeaders').querySelectorAll('.kv-row')].map((r) => [r.querySelector('.k').value.trim(), r.querySelector('.v').value]).filter(([k]) => k),
  );
}

$('authType').onchange = showAuthFields;

// a pasted token (not a {{variable}}) never goes into a file that is committed: it is stored for the current env in
// envs/<env>.local.env.yaml and the field becomes {{BEARER_TOKEN}}
const looksLikeToken = (v) => v.length >= 20 && !/\{\{/.test(v) && !/\s/.test(v);
async function stashToken(input, after) {
  const raw = input.value.trim().replace(/^Bearer\s+/i, '');
  if (!looksLikeToken(raw)) return false;
  const r = await api('/api/env/local', { env: state.env.name, name: 'BEARER_TOKEN', value: raw });
  input.value = '{{BEARER_TOKEN}}';
  after?.(t('Stored the {env} token in {file} (not in Git) · paste a new token to replace it', { env: state.env.title ?? state.env.name, file: r.file }));
  return true;
}
async function showBearerHint() {
  if ($('bearerToken').value.trim() !== '{{BEARER_TOKEN}}' || !state.env) return;
  const r = await api(`/api/env/local?env=${encodeURIComponent(state.env.name)}&name=BEARER_TOKEN`).catch(() => null);
  $('bearerHint').textContent = r?.has
    ? t('{env} token: {preview} (stored in envs/{name}.local.env.yaml) · paste a new token to change it', { env: state.env.title ?? state.env.name, preview: r.preview, name: state.env.name })
    : t('env {env} has no token yet — paste a token in this box', { env: state.env.title ?? state.env.name });
}
let tokenTimer;
$('bearerToken').addEventListener('focus', () => $('bearerToken').select());
$('bearerToken').addEventListener('input', () => {
  clearTimeout(tokenTimer);
  tokenTimer = setTimeout(async () => {
    try {
      if (await stashToken($('bearerToken'), (msg) => ($('bearerHint').textContent = msg))) {
        scheduleSave(); // the request file gets {{BEARER_TOKEN}}, not the token
        refreshToken().catch(() => {});
      }
    } catch (err) {
      $('bearerHint').textContent = t('Could not store the token: {error}', { error: err.message });
    }
  }, 300);
});
$('reqHeaders').addEventListener('click', (e) => {
  if (e.target.closest('.kv-rm')) {
    e.target.closest('.kv-row').remove();
    hintHeaderRows();
  }
  $('headersDot').hidden = !Object.keys(readHeaders()).length;
});
$('reqHeaders').addEventListener('input', () => {
  $('headersDot').hidden = !Object.keys(readHeaders()).length;
  hintHeaderRows(); // typing in the empty row opens the next one
});
$('unmask').onchange = () => state.result && renderResult();

// ---------- buttons ----------
$('send').onclick = send;
// request autosave: query, variables, Authorization and Headers are written ~0.8 s after the last edit
let saveTimer;
function scheduleSave() {
  if (!state.req || state.view === 'flow') return;
  clearTimeout(saveTimer);
  $('save').textContent = t('Not saved yet…');
  saveTimer = setTimeout(saveNow, 800);
}
async function saveNow() {
  clearTimeout(saveTimer);
  if (!state.req) return;
  let variables;
  try {
    variables = JSON.parse($('vars').value || '{}');
  } catch {
    $('save').textContent = t('Variables is not JSON — not saved');
    return validate();
  }
  try {
    await api('/api/save', { file: state.req.file, query: isGql() ? $('query').value : undefined, ...(state.req.kind === 'HttpRequest' ? { body: $('query').value } : {}), variables: isRt() || isSoap() ? undefined : variables, rt: isRt() ? readRt() : undefined, soap: isSoap() ? readSoap() : undefined, env: state.req.env, auth: readAuth(), headers: readHeaders(), scripts: readScripts() });
    $('save').textContent = t('Saved {time}', { time: new Date().toLocaleTimeString() });
    // token or headers changed while the schema is not this env's own: try this env's schema again
    const authKey = JSON.stringify([readAuth(), readHeaders()]);
    if (state.req.authKey !== undefined && authKey !== state.req.authKey && state.schema?.source !== 'target') autoSyncSchema(true);
    state.req.authKey = authKey;
  } catch (err) {
    $('save').textContent = t('Could not save: {error}', { error: err.message });
  }
}
$('query').addEventListener('input', scheduleSave);
$('vars').addEventListener('input', scheduleSave);
$('rtab-auth').addEventListener('input', scheduleSave);
$('preScript').addEventListener('input', () => (markScripts(), scheduleSave()));
$('postScript').addEventListener('input', () => (markScripts(), scheduleSave()));
$('rtab-auth').addEventListener('change', scheduleSave);
$('reqHeaders').addEventListener('input', scheduleSave);
$('reqHeaders').addEventListener('click', (e) => e.target.closest('.kv-rm') && scheduleSave());
// schema loads by itself: when a request opens / the env changes and there is none yet (or it is old or borrowed),
// and again after the URL changes. Each collection + env is tried once per session unless forced.
const schemaTried = new Set();
let syncing = null;
async function autoSyncSchema(force = false) {
  if (!state.req || !isGql() || syncing) return syncing;
  const colDir = state.tree.requests.find((r) => r.file === state.req.file)?.collectionDir ?? state.req.file;
  const key = `${state.root}|${colDir}|${state.env.name}`;
  const m = state.schema;
  // a schema taken from another env because this one wanted a token counts as "not this env's yet"
  if (!force && ((m && !m.stale && !m.borrowed && !m.targetRejected) || schemaTried.has(key))) return;
  // the URL is still the template's <dev-host> or an unset {{VAR}}: nothing to fetch yet
  const url = state.req.resolvedUrl ?? '';
  if (!force && (!url || /<[^>]+>|\{\{/.test(url))) return;
  schemaTried.add(key);
  const b = $('sync');
  b.disabled = true;
  b.textContent = t('Loading schema…');
  syncing = (async () => {
    try {
      // the Authorization / Headers tabs as they are now (a token typed there is used to read the schema too)
      const r = await api('/api/schema/sync', { file: state.req.file, env: state.env.name, auth: readAuth(), headers: readHeaders() });
      state.logs.push(...r.logs.map((l) => `${new Date().toLocaleTimeString()}  ${tr(l)}`));
      if (r.error) state.logs.push(`schema: ${tr(r.error)}`);
      renderLog();
      await refreshSchema();
      if (r.error && !state.schema) $('schemaStatus').innerHTML += t(' <span class="drift">— could not load, see the Log tab</span>');
      await resetExplorer();
      validateSoon();
    } catch (err) {
      state.logs.push(`${new Date().toLocaleTimeString()}  schema: ${err.message}`);
      renderLog();
    } finally {
      b.disabled = false;
      b.textContent = t('Sync now');
      syncing = null;
    }
  })();
  return syncing;
}
$('sync').onclick = () => autoSyncSchema(true);
const tokenAction = (action) => async () => {
  const r = await api('/api/token', { file: state.req.file, env: state.env.name, action });
  state.logs.push(...(r.logs ?? []).map((l) => `${new Date().toLocaleTimeString()}  ${tr(l)}`));
  if (r.error) state.logs.push(`✘ ${tr(r.error)}`);
  renderLog();
  if (r.error) selectTab('log');
  refreshToken();
};
$('tokenRefresh').onclick = tokenAction('refresh');
$('tokenClear').onclick = tokenAction('clear');
$('filter').oninput = renderSide;
$('newColBtn').onclick = newCollection;
$('move').onclick = moveCurrent;

// rename: click the request name in the header, type, Enter (Esc cancels); the file name stays the same
$('reqName').title = t('Click to rename');
$('reqName').onclick = () => {
  const h = $('reqName');
  if (!state.req || h.isContentEditable) return;
  h.contentEditable = 'plaintext-only';
  h.focus();
  getSelection().selectAllChildren(h);
};
$('reqName').onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    $('reqName').blur();
  } else if (e.key === 'Escape') {
    $('reqName').textContent = state.req?.name ?? '';
    $('reqName').blur();
  }
};
$('reqName').onblur = async () => {
  const h = $('reqName');
  h.contentEditable = 'false';
  h.scrollLeft = 0;
  const name = h.textContent.replace(/\s+/g, ' ').trim();
  if (!state.req || !name || name === state.req.name) {
    h.textContent = state.req?.name ?? '—';
    return;
  }
  try {
    await api('/api/save', { file: state.req.file, name });
    state.req.name = name;
    const entry = state.tree.requests.find((r) => r.file === state.req.file);
    if (entry) entry.name = name;
    renderSide();
    $('save').textContent = t('Renamed {time}', { time: new Date().toLocaleTimeString() });
  } catch (err) {
    h.textContent = state.req.name;
    $('save').textContent = t('Could not rename: {error}', { error: err.message });
  }
};

// delete asks once more in place: the first click arms the button, a second one within 6 s deletes
let delArmed = 0;
let delTimer;
const disarmDelete = () => {
  delArmed = 0;
  clearTimeout(delTimer);
  $('delReq').textContent = t('Delete');
};
$('delReq').onclick = async () => {
  if (!state.req) return;
  if (!delArmed) {
    delArmed = Date.now();
    $('delReq').textContent = t('Click again to delete');
    delTimer = setTimeout(disarmDelete, 6000);
    return;
  }
  disarmDelete();
  const file = state.req.file;
  clearTimeout(saveTimer); // a pending autosave must not write the file back
  const c = state.rt[file];
  if (c?.id) api('/api/rt/close', { id: c.id }).catch(() => {});
  c?.es?.close();
  delete state.rt[file];
  // open the next request of the same collection afterwards (else the one before, else any)
  const list = state.tree.requests;
  const i = list.findIndex((r) => r.file === file);
  const same = list.filter((r) => r.collectionDir === list[i]?.collectionDir && r.file !== file);
  const next = same.find((r) => list.indexOf(r) > i) ?? same.at(-1) ?? list.find((r) => r.file !== file);
  try {
    const r = await api('/api/request/delete', { file });
    state.logs.push(t('{time}  deleted {name} → {trash}{flows}', { time: new Date().toLocaleTimeString(), name: state.req.name, trash: r.trash, flows: r.flowsUsing.length ? t(' · flows still using this request: {list}', { list: r.flowsUsing.join(', ') }) : '' }));
    renderLog();
    state.req = null;
    await loadTree(false);
    if (next) await openRequest(next.file);
  } catch (err) {
    alert(err.message);
  }
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    state.view === 'flow' ? runCurrentFlow() : send();
  }
  if (e.key === 's' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    if (state.view !== 'flow') saveNow();
  }
});

// ---------- import ----------
$('importBtn').onclick = () => {
  $('importLog').innerHTML = '';
  // paste target: the collection of the open request, else the first one
  const current = state.tree.requests.find((r) => r.file === state.req?.file)?.collectionDir;
  fillPasteCollections(current);
  fillWsdlCollections(current);
  $('importDlg').showModal();
};

// paste target: the collections that fit what is pasted — a GraphQL query (or a cURL sending one) → GraphQL
// collections, any other cURL → REST collections; nothing pasted yet → both, grouped
function pastedKind(text) {
  if (!text.trim()) return null;
  if (/^\s*(query|mutation|subscription|fragment)\b|^\s*\{/.test(text) || /\\?"query\\?"\s*:/.test(text)) return 'graphql';
  return /^\s*curl\b/i.test(text) ? 'rest' : 'graphql';
}
function fillPasteCollections(prefer) {
  const sel = $('pasteCollection');
  const keep = prefer ?? sel.value;
  const kind = pastedKind($('pasteText').value);
  const cols = state.tree.collections ?? [];
  const opt = (c) => `<option value="${esc(c.dir)}"${c.dir === keep ? ' selected' : ''}>${esc(c.name)}</option>`;
  const of = (k) => cols.filter((c) => colType(c) === k);
  sel.innerHTML = kind
    ? (of(kind).length ? of(kind) : cols).map(opt).join('') // none of that kind yet: every collection
    : ['graphql', 'rest'].filter((k) => of(k).length).map((k) => `<optgroup label="${esc(SECTION_LABEL[k])}">${of(k).map(opt).join('')}</optgroup>`).join('');
}
$('pasteText').addEventListener('input', () => {
  const kind = pastedKind($('pasteText').value);
  if (kind !== $('pasteText').dataset.kind) {
    $('pasteText').dataset.kind = kind ?? '';
    fillPasteCollections();
  }
});

// ---------- import a WSDL: one SoapRequest per operation ----------
const NEW_SOAP_COL = ':new-soap'; // not a collection dir (those never start with ":")
function fillWsdlCollections(current) {
  const cols = state.tree.collections ?? [];
  const soap = cols.filter((c) => colType(c) === 'soap');
  const other = cols.filter((c) => colType(c) !== 'soap');
  // the open request's SOAP collection, else the first SOAP one, else a new one
  const pick = soap.find((c) => c.dir === current)?.dir ?? soap[0]?.dir ?? NEW_SOAP_COL;
  const opt = (c) => `<option value="${esc(c.dir)}"${c.dir === pick ? ' selected' : ''}>${esc(c.name)}</option>`;
  $('wsdlCollection').innerHTML =
    (soap.length ? `<optgroup label="SOAP">${soap.map(opt).join('')}</optgroup>` : '') +
    `<option value="${NEW_SOAP_COL}"${pick === NEW_SOAP_COL ? ' selected' : ''}>${t('New SOAP collection…')}</option>` +
    (other.length ? `<optgroup label="${t('Other collections')}">${other.map(opt).join('')}</optgroup>` : '');
  showWsdlNewName();
}
function showWsdlNewName() {
  $('wsdlNewName').hidden = $('wsdlCollection').value !== NEW_SOAP_COL;
}
// "http://host/HospitalService?wsdl" → "HospitalService"
const wsdlTitle = (src) => (src.replace(/[?#].*$/, '').split(/[\\/]/).filter(Boolean).at(-1)?.replace(/\.(wsdl|xml|asmx|svc)$/i, '') || 'SOAP').replace(/^./, (c) => c.toUpperCase());

$('wsdlCollection').onchange = showWsdlNewName;
async function importWsdl() {
  const log = $('importLog');
  const wsdl = $('wsdlSrc').value.trim();
  if (!wsdl) return $('wsdlSrc').focus();
  const btn = $('wsdlGo');
  btn.disabled = true;
  btn.textContent = t('Importing…');
  try {
    let dir = $('wsdlCollection').value;
    // a new collection without a typed name is renamed after the WSDL's service once it is known
    const autoName = dir === NEW_SOAP_COL && !$('wsdlNewName').value.trim();
    if (dir === NEW_SOAP_COL) {
      const made = await api('/api/collection', { name: $('wsdlNewName').value.trim() || wsdlTitle(wsdl), type: 'soap' });
      dir = made.dir;
      log.insertAdjacentHTML('beforeend', `<li>${t('New SOAP collection {name} → {dir}', { name: esc(made.name), dir: esc(made.dir) })}</li>`);
      $('wsdlNewName').value = '';
    }
    const r = await api('/api/soap/import', { collection: dir, wsdl, env: state.env?.name });
    if (autoName && r.service) await api('/api/collection/settings', { dir, name: r.service });
    log.insertAdjacentHTML(
      'beforeend',
      `<li>${t('WSDL {service} → {count} SOAP requests in {dir}{address}', { service: esc(r.service ?? wsdlTitle(wsdl)), count: r.count ?? r.files?.length ?? 0, dir: esc(dir), address: r.address ? ` (${esc(r.address)})` : '' })}</li>` +
        (r.files ?? []).map((f) => `<li>  ${esc(f)}</li>`).join('') +
        (r.notes ?? []).map((n) => `<li>  note: ${esc(tr(n))}</li>`).join(''),
    );
    await loadTree(false);
    fillWsdlCollections(dir);
    if (r.files?.[0]) await openRequest(r.files[0]);
  } catch (err) {
    log.insertAdjacentHTML('beforeend', `<li class="err">${esc(err.message)}</li>`);
  } finally {
    btn.disabled = false;
    btn.textContent = t('Import WSDL');
  }
}
$('wsdlGo').onclick = importWsdl;
// Enter in the WSDL box imports (it would otherwise submit = close the dialog)
for (const id of ['wsdlSrc', 'wsdlNewName']) {
  $(id).addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    importWsdl();
  });
}
// Postman desktop: list its collections (with how many GraphQL requests have their query), import the ticked ones
$('pmScan').onclick = async () => {
  const box = $('pmList');
  $('pmScan').disabled = true;
  box.innerHTML = t('<p class="hint">Reading…</p>');
  try {
    const r = await api('/api/import/postman-desktop');
    if (!r.stores) {
      box.innerHTML = t('<p class="hint">Postman desktop was not found on this computer</p>');
      return;
    }
    if (!r.collections.length) {
      box.innerHTML = t('<p class="hint">No requests found in Postman</p>');
      return;
    }
    box.innerHTML =
      r.collections
        .map(
          (c) => `<label class="check pm-col"><input type="checkbox" value="${esc(c.id)}"${c.requests ? ' checked' : ''}${c.requests ? '' : ' disabled'}>` +
            `<b>${esc(c.name)}</b> <small>${[c.graphql && `GraphQL ${c.graphql}`, c.rest && `REST ${c.rest}`].filter(Boolean).join(' · ') || '0 request'}${c.namesOnly.length ? t(' · {n} more with only a name', { n: c.namesOnly.length }) : ''}</small></label>` +
            (c.namesOnly.length
              ? `<details class="pm-names"><summary>${t('Name only — open them once in Postman, then import again')}</summary><p>${c.namesOnly.map(esc).join(', ')}</p></details>`
              : ''),
        )
        .join('') + '<button type="button" class="primary" id="pmImport">' + t('Import selected collections') + '</button>';
    $('pmImport').onclick = async () => {
      const ids = [...box.querySelectorAll('input[type=checkbox]:checked')].map((i) => i.value);
      if (!ids.length) return;
      $('pmImport').disabled = true;
      $('pmImport').textContent = t('Importing…');
      try {
        const res = await api('/api/import/postman-desktop', { ids, env: state.env?.name });
        const log = $('importLog');
        for (const c of res.report) {
          log.insertAdjacentHTML('beforeend', `<li>${esc(c.collection)} → ${esc(c.dir)}: ${t('new {created}, updated {updated}', { created: c.created, updated: c.updated })}</li>${c.notes.map((n) => `<li>  note: ${esc(tr(n))}</li>`).join('')}`);
        }
        await loadTree(false);
      } catch (err) {
        $('importLog').insertAdjacentHTML('beforeend', `<li class="err">${esc(err.message)}</li>`);
      } finally {
        $('pmImport').disabled = false;
        $('pmImport').textContent = t('Import selected collections');
      }
    };
  } catch (err) {
    box.innerHTML = `<p class="hint err">${esc(err.message)}</p>`;
  } finally {
    $('pmScan').disabled = false;
  }
};

$('pasteGo').onclick = async () => {
  const log = $('importLog');
  try {
    const r = await api('/api/import/paste', { text: $('pasteText').value, collection: $('pasteCollection').value, name: $('pasteName').value, env: state.env?.name });
    log.insertAdjacentHTML('beforeend', `<li>${esc(r.name)} (${r.kind === 'GraphQLRequest' ? 'GraphQL' : 'REST'}) → ${esc(r.file)}</li>${r.notes.map((n) => `<li>  note: ${esc(tr(n))}</li>`).join('')}`);
    $('pasteText').value = '';
    $('pasteName').value = '';
    await loadTree(false);
    await openRequest(r.file);
  } catch (err) {
    log.insertAdjacentHTML('beforeend', `<li class="err">${esc(err.message)}</li>`);
  }
};
async function importFiles(files) {
  const log = $('importLog');
  for (const f of files) {
    try {
      const json = JSON.parse(await f.text());
      // a Hyperion export (request / flow) or a Postman collection / environment
      if (json?.kind === 'HyperionExport') {
        log.insertAdjacentHTML('beforeend', `<li>${esc(f.name)}: ${esc(bundleSummary(await api('/api/import/bundle', { bundle: json })))}</li>`);
        continue;
      }
      const r = await api('/api/import', { name: f.name, json });
      log.insertAdjacentHTML('beforeend', `<li>${esc(f.name)}: ${esc(tr(r.summary))}</li>${(r.notes ?? []).map((n) => `<li>  note: ${esc(tr(n))}</li>`).join('')}`);
    } catch (err) {
      log.insertAdjacentHTML('beforeend', `<li>✘ ${esc(f.name)}: ${esc(err.message)}</li>`);
    }
  }
  await loadTree();
}
$('importFile').onchange = (e) => importFiles([...e.target.files]);

// small stroke icons for the collection row (gear, plus, download)
const ICON = {
  settings: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  add: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  export: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>',
};

// ---------- export / import one file (*.hyperion.json): a request, or a flow with every request it runs ----------
function saveAs(name, data) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const fileName = (name) => `${String(name).trim().replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '-') || 'export'}.hyperion.json`;
async function exportFiles(files, name) {
  const bundle = await api('/api/export', { files });
  saveAs(fileName(name), bundle);
  state.logs.push(`${new Date().toLocaleTimeString()}  ${t('Exported {name}: {n} files → your Downloads folder', { name, n: bundle.items.length })}`);
  renderLog();
}
function bundleSummary(r) {
  const parts = [];
  if (r.flows.length) parts.push(t('{n} flow', { n: r.flows.length }));
  if (r.requests.created.length) parts.push(t('{n} new requests', { n: r.requests.created.length }));
  if (r.requests.same.length) parts.push(t('{n} already here', { n: r.requests.same.length }));
  if (r.requests.renamed.length) parts.push(t('{n} differ from yours — saved alongside as …-imported', { n: r.requests.renamed.length }));
  if (r.collections.length) parts.push(t('new collections: {list}', { list: r.collections.join(', ') }));
  return parts.join(' · ') || t('nothing to import');
}
// Flows → Import: a *.hyperion.json made by Export
const bundlePick = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json', hidden: true });
document.body.append(bundlePick);
bundlePick.onchange = async () => {
  const f = bundlePick.files[0];
  bundlePick.value = '';
  if (!f) return;
  try {
    const r = await api('/api/import/bundle', { bundle: JSON.parse(await f.text()) });
    state.logs.push(`${new Date().toLocaleTimeString()}  ${f.name}: ${bundleSummary(r)}`);
    renderLog();
    await loadTree(false);
    if (r.flows[0]) await openFlow(r.flows[0]);
    else if (r.requests.created[0] ?? r.requests.renamed[0]?.to) await openRequest(r.requests.created[0] ?? r.requests.renamed[0].to);
  } catch (err) {
    alert(tr(err.message));
  }
};
$('flowExport').onclick = () => state.flowFile && exportFiles([state.flowFile], state.flow?.name ?? $('flowName').textContent);
const drop = $('drop');
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
drop.ondragleave = () => drop.classList.remove('over');
drop.ondrop = (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  importFiles([...e.dataTransfer.files]);
};

renderLog();
loadTree().catch((err) => {
  $('tree').innerHTML = `<p class="banner err">${esc(err.message)}</p>`;
});
setInterval(() => state.req && refreshToken().catch(() => {}), 60000);

initVarHints({ api, esc, t, context: () => ({ file: state.view === 'request' ? state.req?.file : null, env: state.env?.name }) });

// ---------- app window lifecycle: the server stops once the last Hyperion window is closed ----------
const PAGE_ID = Math.random().toString(36).slice(2);
const ping = () => fetch(`/api/ping?p=${PAGE_ID}`).catch(() => {});
setInterval(ping, 10000);
ping();
addEventListener('pagehide', () => {
  try {
    fetch('/api/bye', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ p: PAGE_ID }) });
  } catch {}
});
addEventListener('pageshow', (e) => e.persisted && ping()); // back from the back/forward cache

// remember the window's size and position for next time (there is no move event: check now and then)
let lastBounds = '';
const reportBounds = () => {
  const max = screen.availWidth - outerWidth <= 8 && screen.availHeight - outerHeight <= 8;
  const b = { x: screenX, y: screenY, w: outerWidth, h: outerHeight, max };
  const key = JSON.stringify(b);
  if (key === lastBounds || document.hidden) return;
  lastBounds = key;
  fetch('/api/window', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: key }).catch(() => {});
};
let boundsTimer;
addEventListener('resize', () => {
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(reportBounds, 500);
});
setInterval(reportBounds, 3000);
addEventListener('pagehide', reportBounds);
document.addEventListener('visibilitychange', () => !document.hidden && ping());

// ---------- schema explorer: tick fields to build the query (like Postman) ----------
const ex = { cache: new Map(), expanded: new Set(['query:']), selected: new Set(), args: {}, noSchema: false, key: '' };
const exKey = (op, path) => `${op}:${path.join('.')}`;

async function exFields(op, path) {
  const k = exKey(op, path);
  if (!ex.cache.has(k)) {
    const r = await api(`/api/explorer?file=${encodeURIComponent(state.req.file)}&env=${encodeURIComponent(state.env.name)}&op=${op}&path=${encodeURIComponent(path.join('.'))}`);
    ex.noSchema = !!r.noSchema;
    if (r.roots) ex.roots = r.roots;
    ex.cache.set(k, r.fields ?? []);
  }
  return ex.cache.get(k);
}

async function resetExplorer() {
  ex.cache.clear();
  ex.roots = null;
  const k = `${state.req?.file}|${state.env?.name}`;
  if (k !== ex.key) ex.expanded = new Set(['query:']); // a different request starts collapsed again
  ex.key = k;
  await updateSelected();
  await renderExplorer();
}

async function updateSelected() {
  if (!state.req || !isGql()) return;
  const r = await api('/api/explorer/selected', { query: $('query').value }).catch(() => ({ paths: [], args: {} }));
  ex.selected = new Set(r.paths);
  ex.args = r.args ?? {};
  for (const p of r.paths) {
    // keep ticked object fields open, so what is in the query is visible in the tree
    const [op, rest] = p.split(':');
    const parts = rest.split('.');
    for (let i = 1; i < parts.length; i++) ex.expanded.add(`${op}:${parts.slice(0, i).join('.')}`);
    ex.expanded.add(`${op}:`);
  }
}

async function renderExplorer() {
  const box = $('exTree');
  // REST requests have no schema; a collapsed panel keeps only its slim "Schema" bar
  $('explorer').hidden = !state.req || !isGql();
  const collapsed = store.get('explorer') === 'off';
  $('explorer').classList.toggle('collapsed', collapsed);
  const width = Number(store.get('exWidth'));
  if (width) $('explorer').style.setProperty('--ex-w', `${width}px`);
  if ($('explorer').hidden || collapsed) return;
  const roots = await exFields('query', []).catch(() => []);
  if (ex.noSchema) {
    box.innerHTML = t('<p class="hint">No schema yet — enter a URL in the bar above and the fields show up here</p>');
    return;
  }
  const q = $('exSearch').value.trim().toLowerCase();
  const rows = [];
  let vars = {};
  try { vars = JSON.parse($('vars').value || '{}'); } catch {}
  const level = async (op, path, fields, depth) => {
    for (const f of fields) {
      if (depth === 0 && q && !f.name.toLowerCase().includes(q)) continue;
      const p = [...path, f.name];
      const k = exKey(op, p);
      const canOpen = !f.leaf || f.args.length > 0; // a field with arguments opens to show their inputs
      const open = canOpen && ex.expanded.has(k);
      const args = f.args.filter((a) => a.required).map((a) => a.name).join(', ');
      rows.push(
        `<div class="ex-row${f.deprecated ? ' deprecated' : ''}" style="--d:${depth}" data-op="${op}" data-path="${esc(p.join('.'))}" title="${esc(f.description || f.type)}">` +
          (canOpen ? `<button class="ex-chev" aria-expanded="${open}" aria-label="${t('Open {name}', { name: esc(f.name) })}"></button>` : '<span class="ex-chev"></span>') +
          `<label><input type="checkbox"${ex.selected.has(k) ? ' checked' : ''}><span class="ex-name">${esc(f.name)}</span>${args ? `<span class="ex-args">(${esc(args)})</span>` : ''}</label>` +
          `<small>${esc(f.type)}</small>` +
          '</div>',
      );
      if (!open) continue;
      // argument inputs: what is typed goes into Variables
      const used = ex.args[k] ?? {};
      for (const a of f.args) {
        const u = used[a.name];
        const value = u?.var !== undefined ? vars[u.var] : u?.json ?? u?.value;
        const shown = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
        rows.push(
          `<div class="ex-arg" style="--d:${depth + 1}" data-op="${op}" data-path="${esc(p.join('.'))}" data-arg="${esc(a.name)}" data-type="${esc(a.type)}">` +
            `<input type="checkbox" class="ex-argon"${u ? ' checked' : ''}${a.required ? t(' disabled title="Required"') : ''} aria-label="${t('Send {name}', { name: esc(a.name) })}">` +
            `<span class="ex-argname">${esc(a.name)}:</span>` +
            (a.input
              ? u && u.var === undefined && u.json == null
                ? `<small class="ex-argtype" title="${esc(u.value)}">${t('written in the query with $variables inside')}</small>`
                : `<small class="ex-argtype">${esc(a.type)}</small>`
              : `<input class="ex-val" value="${esc(shown)}" placeholder="${esc(a.type)}" spellcheck="false" autocomplete="off"${u && u.var === undefined && u.json == null ? t(' disabled title="The value is written directly in the query"') : ''}>`) +
            `<small>${u?.var ? `$${esc(u.var)}` : ''}</small></div>`,
        );
        // an input object: one row per field, its value kept inside the argument's variable
        // (written in the query: its fields show as they are, and the first edit moves it into Variables)
        if (a.input && !(u && u.var === undefined && u.json == null)) inputRows(rows, { op, path: p, arg: a.name, fields: a.input, value: u?.var !== undefined ? vars[u.var] : u?.json, at: [], depth: depth + 2, key: k });
      }
      if (!f.leaf) {
        const children = await exFields(op, p);
        // first row: tick / untick every plain field below (objects inside have their own row)
        const leaves = children.filter((c) => c.leaf && !c.args.some((a) => a.required));
        const on = leaves.filter((c) => ex.selected.has(exKey(op, [...p, c.name]))).length;
        if (leaves.length) {
          rows.push(
            `<div class="ex-allrow" style="--d:${depth + 1}" data-op="${op}" data-path="${esc(p.join('.'))}">` +
              `<label><input type="checkbox" class="ex-all"${on === leaves.length ? ' checked' : ''}${on > 0 && on < leaves.length ? ' data-partial' : ''}>` +
              `${t('All fields')} <small>(${on}/${leaves.length})</small></label></div>`,
          );
        }
        await level(op, p, children, depth + 1);
      }
    }
  };
  // what the editor already asks for comes first, in its order: the section it is in, then those fields, then the rest
  const inQuery = [...ex.selected].map((k) => k.split(':')).filter(([, p]) => !p.includes('.'));
  const firstOps = [...new Set(inQuery.map(([op]) => op))];
  for (const op of [...firstOps, ...['query', 'mutation'].filter((o) => !firstOps.includes(o))]) {
    if (op === 'mutation' && !ex.roots?.mutation) continue;
    if (op !== 'query' && op !== 'mutation') continue;
    const open = ex.expanded.has(`${op}:`);
    rows.push(`<button class="ex-section" data-op="${op}" aria-expanded="${open}">${op === 'query' ? 'Query' : 'Mutation'}</button>`);
    if (!open) continue;
    const all = op === 'query' ? roots : await exFields(op, []);
    const names = inQuery.filter(([o]) => o === op).map(([, p]) => p);
    const pinned = names.map((n) => all.find((f) => f.name === n)).filter(Boolean);
    await level(op, [], pinned, 0);
    if (pinned.length && !q) rows.push(`<div class="ex-sep" role="separator">${t('Other fields')}</div>`);
    await level(op, [], all.filter((f) => !names.includes(f.name)), 0);
  }
  // redraws must not steal the cursor from an argument box the user is typing in
  const active = document.activeElement?.closest?.('.ex-arg');
  const caret = active && document.activeElement.selectionStart;
  box.innerHTML = rows.join('');
  for (const partial of box.querySelectorAll('.ex-all[data-partial]')) partial.indeterminate = true;
  if (active) {
    const again = box.querySelector(`.ex-arg[data-path="${CSS.escape(active.dataset.path)}"][data-arg="${CSS.escape(active.dataset.arg)}"]${active.dataset.in ? `[data-in="${CSS.escape(active.dataset.in)}"]` : ':not([data-in])'} .ex-val`);
    again?.focus();
    if (again && caret != null) again.setSelectionRange(caret, caret);
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Rows for the fields of an input-object argument: tick = sent, a box (true / false for Boolean), nested objects fold open. */
function inputRows(rows, { op, path, arg, fields, value, at, depth, key }) {
  const obj = isObj(value) ? value : {};
  for (const f of fields) {
    const here = [...at, f.name];
    const has = Object.hasOwn(obj, f.name);
    const v = obj[f.name];
    const foldKey = `${key}#${arg}.${here.join('.')}`;
    const open = f.input && ex.expanded.has(foldKey);
    const base = `data-op="${op}" data-path="${esc(path.join('.'))}" data-arg="${esc(arg)}" data-in="${esc(here.join('.'))}" data-type="${esc(f.type)}"`;
    const bare = f.type.replace(/!/g, '');
    let control = '';
    if (f.input) control = '';
    else if (bare === 'Boolean') {
      control = `<span class="ex-bool">${['true', 'false'].map((b) => `<label><input type="radio" class="ex-boolval" name="${esc(foldKey)}" value="${b}"${has && String(v) === b ? ' checked' : ''}>${b}</label>`).join('')}</span>`;
    } else {
      const shown = !has || v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
      control = `<input class="ex-val" value="${esc(shown)}" placeholder="${esc(t('Enter value'))}" spellcheck="false" autocomplete="off">`;
    }
    rows.push(
      `<div class="ex-arg ex-in${f.required ? ' req' : ''}" style="--d:${depth}" ${base} title="${esc(f.description || f.type)}">` +
        (f.input ? `<button class="ex-chev ex-infold" data-fold="${esc(foldKey)}" aria-expanded="${open}" aria-label="${t('Open {name}', { name: esc(f.name) })}"></button>` : '') +
        `<input type="checkbox" class="ex-inon"${has ? ' checked' : ''} aria-label="${t('Send {name}', { name: esc(f.name) })}">` +
        `<span class="ex-argname">${esc(f.name)}</span><small class="ex-argtype">${esc(f.type)}</small>${control}</div>`,
    );
    if (open) inputRows(rows, { op, path, arg, fields: f.input, value: v, at: here, depth: depth + 1, key });
  }
}

/** Put one field of an input-object argument into Variables (undefined = leave it out), passing the argument first if needed. */
async function setInputField(row, value) {
  const path = row.dataset.path.split('.');
  const k = exKey(row.dataset.op, path);
  const now = ex.args[k]?.[row.dataset.arg];
  let name = now?.var;
  if (!name) {
    // not passed yet → a new $variable; written in the query → the same value moves into Variables
    const r = await exCall(now ? '/api/explorer/arg-var' : '/api/explorer/arg', { op: row.dataset.op, path, arg: row.dataset.arg, on: true });
    await applyBuild(r);
    name = r.varName;
  }
  let vars;
  try { vars = JSON.parse($('vars').value || '{}'); } catch { return explorerError(new Error(t('Fix the Variables JSON first'))); }
  const at = row.dataset.in.split('.');
  let o = (vars[name] = isObj(vars[name]) ? vars[name] : {});
  for (const step of at.slice(0, -1)) o = o[step] = isObj(o[step]) ? o[step] : {};
  if (value === undefined) delete o[at.at(-1)];
  else o[at.at(-1)] = value;
  $('vars').value = JSON.stringify(vars, null, 2);
  paintVars();
  scheduleSave();
}

/** A ticked field with nothing typed yet: an empty value of its type ({} for an input object). */
const emptyOf = (row) => (row.querySelector('.ex-infold') ? {} : typedValue('', row.dataset.type));

$('exTree').addEventListener('click', async (e) => {
  const fold = e.target.closest('.ex-infold');
  if (fold) {
    ex.expanded.has(fold.dataset.fold) ? ex.expanded.delete(fold.dataset.fold) : ex.expanded.add(fold.dataset.fold);
    return renderExplorer();
  }
  const sec = e.target.closest('.ex-section');
  const chev = e.target.closest('button.ex-chev');
  if (sec || chev) {
    const k = sec ? `${sec.dataset.op}:` : exKey(chev.closest('.ex-row').dataset.op, chev.closest('.ex-row').dataset.path.split('.'));
    ex.expanded.has(k) ? ex.expanded.delete(k) : ex.expanded.add(k);
    return renderExplorer();
  }
});

/** Put a builder result into the editor: query, Variables (added / removed / set), ticks and arguments. */
async function applyBuild(r, { expand, setVar } = {}) {
  $('query').value = r.query;
  paintQuery();
  let vars = {};
  try { vars = JSON.parse($('vars').value || '{}'); } catch { vars = null; }
  if (vars) {
    for (const [k, v] of Object.entries(r.added ?? {})) if (!(k in vars)) vars[k] = v;
    for (const k of r.removed ?? []) delete vars[k];
    if (setVar) vars[setVar.name] = setVar.value;
    $('vars').value = JSON.stringify(vars, null, 2);
    paintVars();
  }
  ex.selected = new Set(r.selected ?? r.paths ?? []);
  ex.args = r.args ?? (await api('/api/explorer/selected', { query: r.query }).catch(() => ({ args: {} }))).args ?? {};
  if (expand) ex.expanded.add(expand);
  scheduleSave();
  validateSoon();
  await renderExplorer();
}

function explorerError(err) {
  state.logs.push(`${new Date().toLocaleTimeString()}  explorer: ${err.message}`);
  renderLog();
  $('lint').innerHTML = `<li>${esc(err.message)}</li>`;
}

/** Typed text → the value Variables should hold for this GraphQL type. */
function typedValue(text, type) {
  const t = type.replace(/!/g, '');
  if (text === '') return '';
  if (t.startsWith('[') || t === 'JSON') {
    try { return JSON.parse(text); } catch { return text; }
  }
  if (/^(Int|Float|Long|Short|BigDecimal|BigInteger)$/.test(t) && text.trim() !== '' && !Number.isNaN(Number(text))) return Number(text);
  if (t === 'Boolean' && /^(true|false)$/i.test(text.trim())) return text.trim().toLowerCase() === 'true';
  return text;
}

const exCall = (url, body) => api(url, { file: state.req.file, env: state.env.name, query: $('query').value, ...body });

$('exTree').addEventListener('change', async (e) => {
  // a field's checkbox
  const box = e.target.closest('.ex-row input[type=checkbox]');
  if (box) {
    const row = box.closest('.ex-row');
    const path = row.dataset.path.split('.');
    try {
      const r = await exCall('/api/explorer/toggle', { op: row.dataset.op, path, on: box.checked });
      await applyBuild(r, { expand: box.checked ? exKey(row.dataset.op, path) : null });
    } catch (err) {
      box.checked = !box.checked;
      explorerError(err);
    }
    return;
  }
  // a field of an input-object argument: tick = sent, or a true / false pick
  const inBox = e.target.closest('.ex-inon, .ex-boolval');
  if (inBox) {
    const row = inBox.closest('.ex-in');
    try {
      if (inBox.classList.contains('ex-boolval')) await setInputField(row, inBox.value === 'true');
      else await setInputField(row, inBox.checked ? emptyOf(row) : undefined);
      await renderExplorer();
    } catch (err) {
      explorerError(err);
    }
    return;
  }
  // an optional argument's checkbox
  const argBox = e.target.closest('.ex-argon');
  if (argBox) {
    const row = argBox.closest('.ex-arg');
    try {
      const r = await exCall('/api/explorer/arg', { op: row.dataset.op, path: row.dataset.path.split('.'), arg: row.dataset.arg, on: argBox.checked });
      await applyBuild(r);
    } catch (err) {
      argBox.checked = !argBox.checked;
      explorerError(err);
    }
  }
});

// the panel was redrawn: put the cursor back at the end of the same box
async function refocusExVal(row) {
  await renderExplorer();
  const sel = `.ex-arg[data-path="${CSS.escape(row.dataset.path)}"][data-arg="${CSS.escape(row.dataset.arg)}"]${row.dataset.in ? `[data-in="${CSS.escape(row.dataset.in)}"]` : ':not([data-in])'} .ex-val`;
  const again = $('exTree').querySelector(sel);
  again?.focus();
  again?.setSelectionRange(again.value.length, again.value.length);
}

// typing an argument value: pass the argument (if it is not yet) and put the value in Variables
let exValTimer;
$('exTree').addEventListener('input', (e) => {
  const input = e.target.closest('.ex-val');
  if (!input) return;
  clearTimeout(exValTimer);
  exValTimer = setTimeout(async () => {
    const row = input.closest('.ex-arg');
    if (row.dataset.in) {
      try {
        const had = !!ex.args[exKey(row.dataset.op, row.dataset.path.split('.'))]?.[row.dataset.arg]?.var;
        await setInputField(row, typedValue(input.value, row.dataset.type));
        // this field and the objects it sits in are now sent
        const at = row.dataset.in.split('.');
        for (let i = 1; i <= at.length; i++) {
          const tick = row.parentElement.querySelector(`.ex-in[data-path="${CSS.escape(row.dataset.path)}"][data-arg="${CSS.escape(row.dataset.arg)}"][data-in="${CSS.escape(at.slice(0, i).join('.'))}"] .ex-inon`);
          if (tick) tick.checked = true;
        }
        if (!had) await refocusExVal(row);
      } catch (err) {
        explorerError(err);
      }
      return;
    }
    const k = exKey(row.dataset.op, row.dataset.path.split('.'));
    const value = typedValue(input.value, row.dataset.type);
    const current = ex.args[k]?.[row.dataset.arg]?.var;
    try {
      if (current) {
        // already a variable: only Variables changes — keep typing focus, no re-render
        let vars = {};
        try { vars = JSON.parse($('vars').value || '{}'); } catch { return; }
        vars[current] = value;
        $('vars').value = JSON.stringify(vars, null, 2);
        paintVars();
        scheduleSave();
        return;
      }
      const inline = ex.args[k]?.[row.dataset.arg];
      const r = await exCall(inline ? '/api/explorer/arg-var' : '/api/explorer/arg', { op: row.dataset.op, path: row.dataset.path.split('.'), arg: row.dataset.arg, on: true });
      await applyBuild(r, { setVar: r.varName ? { name: r.varName, value } : null });
      // the panel was redrawn: put the cursor back in the same box
      await refocusExVal(row);
    } catch (err) {
      explorerError(err);
    }
  }, 400);
});

// "ทุก field": tick every plain field under an object (partly ticked → tick the rest), or untick them all
$('exTree').addEventListener('change', async (e) => {
  const box = e.target.closest('.ex-all');
  if (!box) return;
  const row = box.closest('.ex-allrow');
  const op = row.dataset.op;
  const path = row.dataset.path.split('.');
  try {
    const r = await exCall('/api/explorer/toggle-all', { op, path, on: box.checked });
    await applyBuild(r, { expand: exKey(op, path) });
  } catch (err) {
    box.checked = !box.checked;
    explorerError(err);
  }
});

let exSearchTimer;
$('exSearch').addEventListener('input', () => {
  clearTimeout(exSearchTimer);
  exSearchTimer = setTimeout(renderExplorer, 120);
});
// collapse to a slim bar / expand again
$('exCollapse').onclick = () => {
  store.set('explorer', 'off');
  renderExplorer();
};
$('exExpand').onclick = () => {
  store.set('explorer', 'on');
  renderExplorer();
};
// drag the right edge to resize (remembered)
$('exResize').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const panel = $('explorer');
  const startX = e.clientX;
  const startW = panel.getBoundingClientRect().width;
  $('exResize').setPointerCapture(e.pointerId);
  const move = (ev) => {
    const w = Math.min(Math.max(startW + ev.clientX - startX, 180), 600);
    panel.style.setProperty('--ex-w', `${w}px`);
    store.set('exWidth', String(Math.round(w)));
  };
  const up = () => {
    $('exResize').removeEventListener('pointermove', move);
    $('exResize').removeEventListener('pointerup', up);
  };
  $('exResize').addEventListener('pointermove', move);
  $('exResize').addEventListener('pointerup', up);
});
$('exResize').addEventListener('dblclick', () => {
  $('explorer').style.removeProperty('--ex-w');
  store.set('exWidth', '');
});

// drag a handle; onMove gets how far the pointer went (dx, dy) since the press
function dragHandle(handle, onStart, onMove) {
  handle.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    e.preventDefault();
    const start = onStart();
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => onMove(start, ev.clientX - e.clientX, ev.clientY - e.clientY);
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });
}

// request ↔ response: the request pane's right edge; kept as a ratio so it fits any window width
const work = document.querySelector('.work');
if (store.get('edRatio')) work.style.setProperty('--ed-fr', `${store.get('edRatio')}fr`);
dragHandle(
  $('paneResize'),
  () => ({ ed: document.querySelector('.editor').getBoundingClientRect().width, res: document.querySelector('.result').getBoundingClientRect().width }),
  (s, dx) => {
    const ed = Math.min(Math.max(s.ed + dx, 320), s.ed + s.res - 280);
    const ratio = (ed / (s.ed + s.res - ed)).toFixed(3);
    work.style.setProperty('--ed-fr', `${ratio}fr`);
    store.set('edRatio', ratio);
  },
);
$('paneResize').addEventListener('dblclick', () => {
  work.style.removeProperty('--ed-fr');
  store.set('edRatio', '');
});

// Query ↔ Variables: drag the Variables bar up / down; ย่อ folds Variables away
const qMain = document.querySelector('.q-main');
if (store.get('varsH')) qMain.style.setProperty('--vars-h', `${store.get('varsH')}px`);
const setVarsFolded = (folded) => {
  document.body.classList.toggle('vars-folded', folded);
  $('varsFold').textContent = folded ? t('Expand') : t('Collapse');
  store.set('varsFolded', folded ? '1' : '');
};
setVarsFolded(store.get('varsFolded') === '1');
$('varsFold').onclick = () => setVarsFolded(!document.body.classList.contains('vars-folded'));
dragHandle(
  $('varsHead'),
  () => {
    if (document.body.classList.contains('vars-folded')) setVarsFolded(false);
    return { h: document.querySelector('.vars-wrap').getBoundingClientRect().height, max: qMain.getBoundingClientRect().height - 140 };
  },
  (s, dx, dy) => {
    const h = Math.round(Math.min(Math.max(s.h - dy, 40), Math.max(s.max, 60)));
    qMain.style.setProperty('--vars-h', `${h}px`);
    store.set('varsH', String(h));
  },
);
$('varsHead').addEventListener('dblclick', (e) => {
  if (e.target.closest('button')) return;
  qMain.style.removeProperty('--vars-h');
  store.set('varsH', '');
});

// ---------- flows: blocks that run requests in order (like Postman Flows) ----------
function renderFlowList(q = '') {
  const flows = (state.tree.flows ?? []).filter((f) => !q || f.name.toLowerCase().includes(q));
  const g = document.createElement('div');
  g.className = 'group flows-group';
  g.innerHTML = `<div class="group-head"><h3>Flows</h3><button class="icon-btn flow-import" title="${t('Import a flow or collection from a .hyperion.json file')}">${t('Import')}</button><button class="icon-btn flow-new" title="${t('Create a new flow')}">+ Flow</button></div>` +
    (flows.length ? '' : t('<p class="group-empty">No flows yet — <button>create the first flow</button></p>'));
  for (const f of flows) {
    const b = document.createElement('button');
    b.className = 'req';
    b.dataset.flow = f.file;
    b.innerHTML = `<span class="op flow">flow</span><span>${esc(f.name)}</span>`;
    b.onclick = () => openFlow(f.file);
    if (state.view === 'flow' && state.flowFile === f.file) b.setAttribute('aria-current', 'true');
    g.append(b);
  }
  g.querySelector('.flow-new').onclick = newFlow;
  g.querySelector('.flow-import').onclick = () => bundlePick.click();
  g.querySelector('.group-empty button')?.addEventListener('click', newFlow);
  $('tree').append(g);
}

async function newFlow() {
  const made = await askForm({
    title: t('New flow'),
    desc: t('A flow runs requests from any collection in order, passing values along with $flow.set / pm.environment.set'),
    fields: [{ name: 'name', label: t('Flow name'), value: 'My Flow', required: true }],
    submit: t('Create flow'),
    onSubmit: (v) => api('/api/flow/new', v),
  });
  if (!made) return;
  state.view = 'flow';
  state.flowFile = made.file;
  await loadTree(false);
}

async function openFlow(file) {
  const f = await api(`/api/flow?file=${encodeURIComponent(file)}`);
  state.view = 'flow';
  state.flowFile = file;
  state.flow = f;
  state.flowRun = null;
  state.flowPick = null;
  document.body.classList.add('flow-mode');
  for (const b of document.querySelectorAll('.req')) b.toggleAttribute('aria-current', b.dataset.flow === file);
  for (const b of document.querySelectorAll('.req[aria-current]')) b.setAttribute('aria-current', 'true');
  $('flowName').textContent = f.name;
  renderFlow();
}

function flowStatus(i) {
  const run = state.flowRun;
  const r = run?.results.find((x) => x.index === i);
  if (!r) return run && run.stoppedAt != null && i > run.stoppedAt ? t('<span class="fstat idle">Not run</span>') : '';
  if (r.skipped) return t('<span class="fstat idle">Skipped (condition not met)</span>');
  if (r.blocked) return t('<span class="fstat fail">Blocked (protected env)</span>');
  const tests = r.tests?.length ? ` · tests ${r.tests.filter((t) => t.pass).length}/${r.tests.length}` : '';
  return `<span class="fstat ${r.passed ? 'pass' : 'fail'}">${r.passed ? 'PASS' : 'FAIL'} ${r.status ?? ''}${r.timeMs != null ? ` · ${r.timeMs} ms` : ''}${tests}</span>`;
}

function renderFlow() {
  const f = state.flow;
  const opLabel = (op) => (op === 'mutation' ? 'mut' : op === 'query' ? 'qry' : op ?? '?');
  const blocks = f.steps
    .map((s, i) => `
    <div class="fnode${s.missing ? ' missing' : ''}${state.flowPick === i ? ' picked' : ''}" data-i="${i}">
      <button class="fnode-head" title="${t('Show this block\'s result')}">
        <span class="fnum">${i + 1}</span>
        <span class="op ${esc(s.op ?? '')}">${esc(opLabel(s.op))}</span>
        <span class="fname">${esc(s.name)}</span>
        <small>${esc(s.missing ? t('Not found: {request}', { request: s.request }) : s.collection)}</small>
        ${flowStatus(i)}
      </button>
      <div class="fnode-body">
        <label class="fwhen">${t('Condition')}<input value="${esc(s.when ?? '')}" placeholder="${t('Optional, e.g. $flow.get(\'visitId\')')}" spellcheck="false"></label>
        <label class="check"><input type="checkbox" class="fcont"${s.continueOnFail ? ' checked' : ''}> ${t('Continue even if it fails')}</label>
        <span class="fnode-actions">
          <button class="icon-btn" data-act="up" title="${t('Move up')}"${i === 0 ? ' disabled' : ''}>${t('Up')}</button>
          <button class="icon-btn" data-act="down" title="${t('Move down')}"${i === f.steps.length - 1 ? ' disabled' : ''}>${t('Down')}</button>
          <button class="icon-btn" data-act="open" title="${t('Open this request')}"${s.missing ? ' disabled' : ''}>${t('Open')}</button>
          <button class="icon-btn" data-act="rm" title="${t('Remove this block')}">${t('Remove')}</button>
        </span>
      </div>
    </div>`)
    .join('');
  const run = state.flowRun;
  const summary = run
    ? `<p class="frun-sum ${run.passed ? 'pass' : 'fail'}">${run.passed ? t('flow passed') : t('flow stopped at block {n}', { n: (run.stoppedAt ?? Math.max(run.results.length - 1, 0)) + 1 })}</p>`
    : '';
  $('flowCanvas').innerHTML = `<div class="fstart">Start</div>${blocks}<button class="fadd" id="flowAddInline">+ Block</button>${summary}`;
  $('flowAddInline').onclick = addFlowBlock;
}

let flowSaveTimer;
function saveFlowSoon() {
  clearTimeout(flowSaveTimer);
  flowSaveTimer = setTimeout(() => api('/api/flow/save', { file: state.flowFile, steps: state.flow.steps }).catch((err) => alert(err.message)), 500);
}

async function addFlowBlock() {
  const reqs = state.tree.requests;
  if (!reqs.length) return alert(t('No requests in the project yet'));
  const picked = await askForm({
    title: t('Add block'),
    desc: t('Pick the request to run in the flow (from any collection)'),
    fields: [{ name: 'request', label: 'Request', type: 'select', options: reqs.map((r) => ({ value: r.file, label: `${r.collection} / ${r.name}` })) }],
    submit: t('Add'),
    onSubmit: async (v) => v,
  });
  if (!picked) return;
  state.flow.steps.push({ request: picked.request });
  await api('/api/flow/save', { file: state.flowFile, steps: state.flow.steps });
  await loadTree(false);
}

$('flowAdd').onclick = addFlowBlock;
$('flowCanvas').addEventListener('click', async (e) => {
  const node = e.target.closest('.fnode');
  if (!node) return;
  const i = Number(node.dataset.i);
  const steps = state.flow.steps;
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'up' || act === 'down') {
    const j = act === 'up' ? i - 1 : i + 1;
    [steps[i], steps[j]] = [steps[j], steps[i]];
    state.flowRun = null;
    saveFlowSoon();
    return renderFlow();
  }
  if (act === 'rm') {
    steps.splice(i, 1);
    state.flowRun = null;
    saveFlowSoon();
    return renderFlow();
  }
  if (act === 'open') return openRequest(steps[i].request);
  if (e.target.closest('.fnode-head')) {
    // show this block's response in the result pane
    state.flowPick = i;
    const r = state.flowRun?.results.find((x) => x.index === i);
    if (r) {
      state.result = r;
      renderResult();
    }
    renderFlow();
  }
});
$('flowCanvas').addEventListener('input', (e) => {
  const node = e.target.closest('.fnode');
  if (!node) return;
  const s = state.flow.steps[Number(node.dataset.i)];
  if (e.target.closest('.fwhen')) s.when = e.target.value;
  if (e.target.classList.contains('fcont')) s.continueOnFail = e.target.checked;
  saveFlowSoon();
});

async function runCurrentFlow() {
  if (!state.flowFile || $('flowRun').disabled) return;
  clearTimeout(flowSaveTimer);
  await api('/api/flow/save', { file: state.flowFile, steps: state.flow.steps });
  $('flowRun').disabled = true;
  $('flowRun').classList.add('busy');
  try {
    const r = await api('/api/flow/run', { file: state.flowFile, env: state.env.name });
    state.flowRun = r;
    state.logs.push(...(r.logs ?? []).map((l) => `${new Date().toLocaleTimeString()}  ${tr(l)}`));
    renderLog();
    // show the block that failed, otherwise the last one that ran
    const show = r.results.find((x) => !x.passed && !x.skipped) ?? r.results.filter((x) => !x.skipped).at(-1);
    state.flowPick = show?.index;
    if (show) {
      state.result = show;
      renderResult();
    }
  } catch (err) {
    state.flowRun = { results: [], passed: false, stoppedAt: 0 };
    state.logs.push(`${new Date().toLocaleTimeString()}  flow: ${err.message}`);
    renderLog();
    selectTab('log');
  } finally {
    $('flowRun').disabled = false;
    $('flowRun').classList.remove('busy');
    renderFlow();
    refreshToken().catch(() => {});
  }
}
$('flowRun').onclick = runCurrentFlow;
$('flowDelete').onclick = async () => {
  if (!confirm(t('Delete flow "{name}"? (deletes the file {file})', { name: state.flow.name, file: state.flowFile }))) return;
  await api('/api/flow/delete', { file: state.flowFile });
  state.view = 'request';
  state.flowFile = null;
  document.body.classList.remove('flow-mode');
  await loadTree(true);
};
