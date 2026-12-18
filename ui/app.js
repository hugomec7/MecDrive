// MecDrive — interface e fila de downloads. O rclone (rcd) faz as transferências; ver src-tauri/src/main.rs.
'use strict';
const { invoke } = window.__TAURI__.core;
const win = window.__TAURI__.window.getCurrentWindow();
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAX_TENTATIVAS = 7;
const PARADO_MS = 3 * 60 * 1000; // tempo sem receber nada até desistir da conexão e tentar o arquivo de novo
const REPO_URL = 'https://github.com/hugomec7/MecDrive';

const S = {
  info: null,
  cfg: { dest: '', transfers: 4, view: 'details', zoom: 1, openAfter: false },
  email: '',
  links: [], // { url, id, rk, kind: 'folder'|'file', name }
  files: [], // { l (índice do link), src, size, st, bytes, speed, err, path }
  dirs: [], // { l, path } — para mostrar também as pastas vazias
  off: new Set(), // índices de arquivos desmarcados
  closed: new Set(), // pastas recolhidas
  pick: new Set(), // vídeos escolhidos com Ctrl + clique para mover juntos
  dest: { custom: '' }, // pasta escolhida nesta sessão; vazia = a última usada (cfg.dest) ou Downloads\\MecDrive
  dirRen: new Map(), // caminho da pasta na árvore -> novo nome
  cwd: '', // pasta aberta no modo de navegar
  opts: { sub: '', inner: '', prefix: '', suffix: '', keepRoot: true, transfers: 4 }, // cada link na pasta dele: com vários links nada se mistura
  enc: null, // Mec Encoder neste PC: { installed, queueOnly, presets, defaultPreset }
  free: null,
  job: null,
  run: null,
  phase: 'idle', // idle | reading | running | paused | done | error
  history: [],
  update: null,
};
window.DD = { S };

/* ---------------- utilidades ---------------- */
function fmtSize(n) {
  if (n == null || n < 0) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  const d = i === 0 ? 0 : n >= 100 ? 0 : n >= 10 ? 1 : 2;
  return n.toFixed(d).replace('.', ',') + ' ' + u[i];
}
function fmtTime(s) {
  if (!isFinite(s) || s == null || s < 0) return '—';
  s = Math.round(s);
  if (s < 60) return s + ' s';
  const m = Math.floor(s / 60);
  if (m < 60) return m + ' min ' + String(s % 60).padStart(2, '0') + ' s';
  return Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0') + ' min';
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const natCmp = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' }).compare;
const cleanName = (s) => s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '');
const cleanSub = (s) => s.split(/[\\/]+/).map((p) => cleanName(p).trim().replace(/\.+$/, '')).filter(Boolean).join('\\');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const isBusy = () => S.phase === 'running' || S.phase === 'paused';
const canEdit = () => S.phase === 'idle' || S.phase === 'error' || S.phase === 'done';

// O rclone troca os caracteres proibidos no Windows por equivalentes de largura cheia; repetimos a regra
// para saber, antes de baixar, qual vai ser o caminho exato de cada arquivo no disco.
const ENC = { '<': '＜', '>': '＞', ':': '：', '"': '＂', '|': '｜', '?': '？', '*': '＊', '\\': '＼' };
const encSeg = (s) => s.replace(/[<>:"|?*\\]/g, (c) => ENC[c]).replace(/ $/, '␠').replace(/\.$/, '．');
const localPath = (base, rel) => base + '\\' + rel.split('/').map(encSeg).join('\\');
// Troca o que o Windows não aceita em nomes por caracteres permitidos (a mesma regra está em src-tauri/src/shared.rs):
// barras, dois-pontos e barra vertical viram hífen, aspas viram apóstrofo, < > viram parênteses, ? e * somem,
// e espaço ou ponto no fim do nome é cortado. O rclone entrega a barra do Drive como "／".
const CLEAN = { '/': '-', '／': '-', '\\': '-', '＼': '-', ':': '-', '：': '-', '|': '-', '｜': '-', '"': "'", '＂': "'", '<': '(', '＜': '(', '>': ')', '＞': ')', '?': '', '？': '', '*': '', '＊': '' };
const cleanSeg = (p) => p.replace(/[\/／\\＼:：|｜"＂<＜>＞?？*＊]/g, (c) => CLEAN[c]).replace(/[\u0000-\u001f]/g, '').replace(/[ .]+$/, '').replace(/^ +/, '') || '_';
const winTrim = (rel) => rel.split('/').filter(Boolean).map(cleanSeg).join('/');

let toastT;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('show'), ms);
}

function ask(title, msg, buttons, list) {
  return new Promise((resolve) => {
    $('alertTitle').textContent = title;
    $('alertMsg').textContent = msg;
    $('alertList').textContent = (list || []).join('\n');
    const box = $('alertBtns');
    box.innerHTML = '';
    buttons.forEach((b) => {
      const el = document.createElement('button');
      el.textContent = b.label;
      if (b.bold) el.classList.add('bold');
      if (b.red) el.classList.add('red');
      el.onclick = () => { document.body.classList.remove('alert-open'); resolve(b.value); };
      box.appendChild(el);
    });
    document.body.classList.add('alert-open');
  });
}

function setStatus(kind, txt) {
  $('dot').className = 'dot ' + kind;
  $('statusTxt').textContent = txt;
}
function setPhase(p) {
  S.phase = p;
  document.body.className = document.body.className.replace(/\bst-\w+/g, '').trim() + ' st-' + p;
  const busy = isBusy();
  $('left').classList.toggle('locked', busy || p === 'reading');
  $('bGo').classList.toggle('hide', busy || p === 'done');
  $('runBtns').classList.toggle('hide', !busy);
  $('doneBtns').classList.toggle('hide', p !== 'done' && p !== 'error');
  $('bPause').textContent = p === 'paused' ? 'Continuar' : 'Pausar';
  $('bCancel').disabled = $('bPause').disabled = false;
  $('bGoTxt').textContent = p === 'error' ? 'Tentar de novo' : 'Baixar';
  refreshGo();
  refreshStatus();
  refreshClear();
}
function refreshStatus() {
  if (S.phase === 'running') return setStatus('run', 'Baixando…');
  if (S.phase === 'paused') return setStatus('wait', 'Pausado');
  if (S.phase === 'reading') return setStatus('wait', 'Lendo o link…');
  if (!S.info) return setStatus('wait', 'Iniciando…');
  if (!S.info.hasRclone) return setStatus('err', 'rclone.exe não encontrado em bin');
  if (!S.info.hasToken) return setStatus('err', 'Sem login no Google');
  setStatus('ok', S.email ? 'Conectado · ' + S.email : 'Conectado ao Google Drive');
}

/* ---------------- rclone ---------------- */
const rc = (method, params = {}, timeoutSecs = null) => invoke('rc', { method, params, timeoutSecs });

async function driveGet(query, rk) {
  const call = () => invoke('drive_get', { query, resourceKey: rk || null });
  for (let n = 0; ; n++) {
    try {
      return await call();
    } catch (e) {
      const msg = String(e);
      if (msg.startsWith('HTTP 401') && n < 3) {
        // token vencido: qualquer chamada do rclone renova e grava o novo token; a gravação no arquivo
        // pode demorar um pouco, então espera e tenta de novo (era isso que deixava o 1º link sem nome)
        if (n === 0) await rc('operations/about', { fs: 'gdrive:' }, 30).catch(() => {});
        await sleep(700 * (n + 1));
      } else if (/HTTP (403|429|5\d\d)|[rR]ateLimit/.test(msg) && n < 3) {
        await sleep(900 * 2 ** n); // limite de chamadas do Google: espera e tenta de novo
      } else {
        throw e;
      }
    }
  }
}
const srcFs = (l) => `gdrive,root_folder_id=${l.id}${l.rk ? ',resource_key=' + l.rk : ''}:`;

async function connect() {
  S.info = await invoke('app_info');
  $('confPath').textContent = S.info.data + '\\rclone.conf';
  $('verTxt').textContent = $('mVer').textContent = 'Versão ' + S.info.version;
  $('credit').textContent = `MecDrive ${S.info.version} · @hugoeditor_`;
  $('loginBox').classList.toggle('hide', S.info.hasToken || !S.info.hasRclone);
  S.email = '';
  if (S.info.hasRclone && S.info.hasToken) {
    await invoke('rcd_start');
    setTimeout(fixLinkNames, 1500); // nome provisório de um link que entrou com o Google sem responder
    driveGet('about?fields=user(emailAddress)').then((a) => {
      S.email = (a.user && a.user.emailAddress) || '';
      $('accEmail').value = S.email || 'conectado';
      refreshStatus();
    }).catch(() => {});
  }
  $('accEmail').value = S.info.hasToken ? 'conectado' : '';
  $('bAcc').textContent = S.info.hasToken ? 'Sair' : 'Entrar';
  refreshStatus();
  refreshGo();
}

async function login() {
  const b = $('bLogin');
  b.classList.add('busy');
  b.disabled = true;
  $('bLoginTxt').textContent = 'Aguardando você autorizar no navegador…';
  $('bLoginCancel').classList.remove('hide');
  setStatus('wait', 'Aguardando login no navegador…');
  try {
    await invoke('google_login');
    toast('Conta conectada');
  } catch (e) {
    toast('Login não concluído: ' + e, 5000);
  }
  b.classList.remove('busy');
  b.disabled = false;
  $('bLoginTxt').textContent = 'Entrar no Google';
  $('bLoginCancel').classList.add('hide');
  await connect();
  if (S.info.hasToken && $('iLink').value.trim()) addLinks($('iLink').value);
}

/* ---------------- links e árvore ---------------- */
function parseLink(s) {
  s = s.trim();
  const rk = (s.match(/[?&]resourcekey=([\w-]+)/) || [])[1] || '';
  let m;
  if ((m = s.match(/\/folders\/([\w-]{10,})/))) return { url: s, id: m[1], rk };
  if ((m = s.match(/\/d\/([\w-]{10,})/))) return { url: s, id: m[1], rk };
  if ((m = s.match(/[?&]id=([\w-]{10,})/))) return { url: s, id: m[1], rk };
  if (/^[\w-]{15,}$/.test(s)) return { url: 'https://drive.google.com/open?id=' + s, id: s, rk };
  return null;
}
/** Separa vários links colados juntos (um por linha, com espaço, vírgula ou grudados). */
function splitLinks(text) {
  return text.replace(/(https?:\/\/)/g, '\n$1').split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean);
}

function showEmpty(title, text, spin) {
  $('treeHead').classList.add('hide');
  $('tree').classList.add('hide');
  $('empty').classList.remove('hide');
  $('emptyT').textContent = title;
  $('emptyP').textContent = text || '';
  const sv = $('empty').querySelector('svg');
  let sp = $('empty').querySelector('.big-spin');
  if (spin && !sp) { sp = document.createElement('div'); sp.className = 'big-spin'; $('empty').prepend(sp); }
  if (!spin && sp) sp.remove();
  sv.classList.toggle('hide', !!spin);
}
const EMPTY_T = 'Cole um ou vários links do Google Drive';
const EMPTY_P = 'A árvore de pastas aparece aqui com os tamanhos, para você escolher o que baixar. Os nomes e as subpastas ficam exatamente como estão no Drive.';

/* Com mais de um link, cada um ganha uma cor e um número, para saber de longe de qual link é cada arquivo. */
const LINK_COLORS = ['#4d9bff', '#e0a54a', '#4cc38a', '#b48cf2', '#e5707a', '#3fc1c9'];
const linkColor = (i) => LINK_COLORS[i % LINK_COLORS.length];
const linkMark = (i) => (S.links.length > 1 ? `<span class="lno" style="--lc:${linkColor(i)}">${i + 1}</span>` : ICO_LINK);
const TMP_NAME = 'Pasta do Drive';
const driveMeta = (p) => driveGet(`files/${p.id}?fields=id,name,mimeType,size&supportsAllDrives=true`, p.rk ? `${p.id}/${p.rk}` : '');
/** Troca o nome provisório "Pasta do Drive" pelo nome de verdade quando o Google responder. */
let fixingNames = false;
async function fixLinkNames() {
  if (fixingNames || !S.info.hasToken) return;
  fixingNames = true;
  try {
    for (const l of S.links) {
      if (!(l.tmpName || (l.kind === 'folder' && l.name === TMP_NAME))) continue;
      try {
        const m = await driveMeta(l);
        if (m && m.name && S.links.includes(l)) { l.name = m.name; delete l.tmpName; if (S.links.length) renderTree(); refreshPreview(); }
      } catch { /* tenta de novo na próxima vez */ }
    }
  } finally { fixingNames = false; }
}
setInterval(fixLinkNames, 60 * 1000);

async function readOne(p) {
  let meta = null;
  for (let t = 0; t < 3 && !meta; t++) {
    try {
      meta = await driveMeta(p);
    } catch (e) {
      // a consulta do nome falhou (limite de chamadas do Google, por exemplo): se o rclone conseguir listar,
      // é uma pasta e seguimos com um nome provisório, que fixLinkNames troca pelo certo depois
      if (/HTTP 404|notFound/i.test(String(e))) throw e;
      if (t < 2) await sleep(1200);
    }
  }
  const link = { url: p.url, id: p.id, rk: p.rk, name: meta ? meta.name : TMP_NAME, kind: !meta || meta.mimeType === 'application/vnd.google-apps.folder' ? 'folder' : 'file' };
  if (!meta) link.tmpName = true;
  let files, dirs = [];
  if (link.kind === 'folder') {
    const r = await rc('operations/list', { fs: srcFs(link), remote: '', opt: { recurse: true, noModTime: true } });
    dirs = r.list.filter((i) => i.IsDir).map((i) => ({ path: i.Path, id: i.ID || '' }));
    files = r.list.filter((i) => !i.IsDir).map((i) => ({ src: i.Path, size: i.Size, id: i.ID || '' }));
  } else {
    files = [{ src: link.name, size: meta.size != null ? Number(meta.size) : -1, id: link.id }];
  }
  files.sort((a, b) => natCmp(a.src, b.src));
  return { link, files, dirs };
}

/** Lê um ou vários links e soma à lista (não substitui os que já estão lá). */
async function addLinks(text) {
  if (isBusy() || S.phase === 'reading') return;
  const parts = splitLinks(text || '');
  if (!parts.length) return;
  const parsed = parts.map(parseLink).filter(Boolean);
  if (!parsed.length) return toast('Não reconheci nenhum link do Drive');
  if (!S.info.hasToken) return toast('Entre no Google primeiro');
  if (S.phase === 'done' || S.phase === 'error') { S.job = null; $('prog').classList.remove('show'); }
  const fresh = parsed.filter((p, i) => !S.links.some((l) => l.id === p.id) && parsed.findIndex((q) => q.id === p.id) === i);
  if (!fresh.length) return toast('Esse link já está na lista');
  hist.undo.push(snapState()); hist.redo = []; // Ctrl+Z tira de novo o link que entrou
  setPhase('reading');
  if (!S.links.length) showEmpty('Lendo o link…', 'Buscando nomes, subpastas e tamanhos no Drive.', true);
  const errors = [], failed = [];
  for (let n = 0; n < fresh.length; n++) {
    setStatus('wait', fresh.length > 1 ? `Lendo link ${n + 1} de ${fresh.length}…` : 'Lendo o link…');
    try {
      const r = await readOne(fresh[n]);
      const l = S.links.push(r.link) - 1;
      r.dirs.forEach((d) => S.dirs.push({ l, path: d.path, id: d.id }));
      r.files.forEach((f) => S.files.push({ l, ...f }));
      renderTree();
    } catch (e) {
      const msg = String(e);
      failed.push(fresh[n].url);
      errors.push(/HTTP 404|notFound|not found/i.test(msg)
        ? 'O Drive não encontrou esse item para a conta conectada. Confira se o link é público ou se foi compartilhado com você.'
        : /[rR]ateLimit|HTTP 403/.test(msg) ? 'O Google recusou por limite de chamadas. Espere um minuto e tente de novo. (' + msg + ')' : msg);
    }
  }
  $('iLink').value = failed.join('  '); // o link que falhou fica no campo para tentar de novo
  setPhase('idle');
  if (S.links.length) renderTree();
  else showEmpty('Não consegui ler o link', errors[0] || '');
  if (errors.length && S.links.length) ask('Um link não pôde ser lido', errors[0], [{ label: 'OK', value: true, bold: true }]);
  if (S.links.some((l) => l.tmpName)) setTimeout(fixLinkNames, 5000);
  refreshPreview();
  refreshFree();
}

/* Ctrl+Z / Ctrl+Y: desfaz e refaz o que muda a lista antes de baixar (mover, pastas, nomes, tirar links).
   Cada passo guarda uma cópia da lista como estava. */
const hist = { undo: [], redo: [] };
const snapState = () => JSON.stringify({ links: S.links, files: S.files, dirs: S.dirs, off: [...S.off], dirRen: [...S.dirRen], keepRoot: !!S.opts.keepRoot });
/** Roda fn e, se a lista mudou, guarda o estado de antes para o Ctrl+Z. */
function record(fn) {
  const before = snapState();
  const r = fn();
  if (snapState() !== before) { hist.undo.push(before); if (hist.undo.length > 100) hist.undo.shift(); hist.redo = []; }
  return r;
}
function restoreSnap(txt) {
  const o = JSON.parse(txt);
  S.links = o.links; S.files = o.files; S.dirs = o.dirs; S.off = new Set(o.off); S.dirRen = new Map(o.dirRen);
  S.opts.keepRoot = o.keepRoot; $('swRoot').classList.toggle('on', o.keepRoot);
  S.pick = new Set();
  if (S.phase !== 'idle' && S.phase !== 'error') { S.job = null; $('prog').classList.remove('show'); setPhase('idle'); }
  if (S.links.length) renderTree(); else showEmpty(EMPTY_T, EMPTY_P);
  refreshPreview(); refreshFree(); refreshGo();
}
function undoRedo(redo) {
  if (isBusy() || S.phase === 'reading') return;
  const from = redo ? hist.redo : hist.undo, to = redo ? hist.undo : hist.redo;
  if (!from.length) return toast(redo ? 'Nada para refazer' : 'Nada para desfazer', 1400);
  to.push(snapState());
  restoreSnap(from.pop());
  toast(redo ? 'Refeito' : 'Desfeito', 1200);
}
document.addEventListener('keydown', (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  if (e.target.closest && e.target.closest('input,textarea,select')) return; // no campo de texto vale o Ctrl+Z dele
  if (document.body.classList.contains('sheet-on')) return;
  const k = e.key.toLowerCase();
  if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoRedo(false); }
  else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); undoRedo(true); }
});
/** Tira todos os links da lista (nada é apagado do disco). Dá para voltar com Ctrl+Z. */
function clearAll() {
  if (isBusy() || !S.links.length) return;
  record(() => {
    S.job = null;
    $('prog').classList.remove('show');
    keepOnly(() => false);
    if (S.phase !== 'idle') setPhase('idle');
  });
  toast('A lista foi limpa. Ctrl+Z traz de volta.', 3000);
}

/** Tira itens da lista do app (nunca do disco) e reorganiza os índices. */
function keepOnly(keepFile, keepLink = () => true) {
  const offKeys = new Set([...S.off].map((i) => S.files[i]));
  const map = new Map();
  const links = [];
  S.links.forEach((l, i) => {
    if (keepLink(i) && S.files.some((f, k) => f.l === i && keepFile(f, k))) { map.set(i, links.length); links.push(l); }
  });
  const files = S.files.filter((f, k) => map.has(f.l) && keepFile(f, k));
  const holds = (d) => files.some((f) => (f.l === d.l && f.src.startsWith(d.path + '/')) || (placeL(f) === d.l && (placeDir(f) + '/').startsWith(d.path + '/')));
  S.dirs = S.dirs.filter((d) => (d.l === -1 || map.has(d.l)) && (d.nova || holds(d)))
    .map((d) => ({ ...d, l: d.l === -1 ? -1 : map.get(d.l) }));
  files.forEach((f) => {
    f.l = map.get(f.l);
    // o vídeo estava numa pasta de um link que saiu da lista: volta para o lugar dele
    if (f.vl != null && f.vl !== -1) { if (map.has(f.vl)) f.vl = map.get(f.vl); else { delete f.vl; delete f.vdir; } }
  });
  S.links = links;
  S.files = files;
  S.off = new Set(files.map((f, i) => (offKeys.has(f) ? i : -1)).filter((i) => i >= 0));
  S.closed = new Set();
  S.pick = new Set();
  S.cwd = '';
  S.dirRen = new Map([...S.dirRen].filter(([k]) => k.startsWith('N/') || map.has(Number(k.split('/')[0]))).map(([k, v]) => { const i = k.split('/')[0]; return i === 'N' ? [k, v] : [map.get(Number(i)) + k.slice(i.length), v]; }));
  if (S.links.length) renderTree();
  else showEmpty(EMPTY_T, EMPTY_P);
  refreshPreview();
  refreshFree();
  refreshGo();
}
const isDone = (f) => f.st === 'done' || f.st === 'exists';
function clearDownloaded() {
  if (isBusy()) return;
  const n = S.files.filter(isDone).length;
  if (!n) return;
  S.job = null;
  $('prog').classList.remove('show');
  record(() => keepOnly((f) => !isDone(f)));
  if (S.phase !== 'idle') setPhase('idle');
  toast(`${plural(n, 'item saiu', 'itens saíram')} da lista. Os arquivos continuam no disco.`, 3600);
}
function refreshClear() {
  $('bClear').classList.toggle('hide', isBusy() || !S.files.some(isDone));
}

/* Pastas novas: cada arquivo pode ganhar outro lugar (f.vl = link onde fica, -1 = direto no destino; f.vdir = pasta
   dentro dele, com os nomes originais). As pastas criadas no app ficam em S.dirs com nova: true. */
const srcDir = (f) => { const c = f.src.lastIndexOf('/'); return c < 0 ? '' : f.src.slice(0, c); };
const placeL = (f) => (f.vl != null ? f.vl : f.l);
const placeDir = (f) => (f.vdir != null ? f.vdir : srcDir(f));
const keyOf = (l) => (l === -1 ? 'N' : String(l));
const treePath = (f) => { const d = placeDir(f); return `${keyOf(placeL(f))}/${d ? d + '/' : ''}${leafOf(f)}`; };
/** "0/Pasta/Sub" -> { l: 0, dir: 'Pasta/Sub' }; "N/Nova" -> { l: -1, dir: 'Nova' } */
function parseKey(key) {
  const s = key.indexOf('/'), head = s < 0 ? key : key.slice(0, s);
  return { l: head === 'N' ? -1 : Number(head), dir: s < 0 ? '' : key.slice(s + 1) };
}
const extOf = (n) => { const d = n.lastIndexOf('.'); return d > 0 ? n.slice(d) : ''; };
const stemOf = (n) => { const d = n.lastIndexOf('.'); return d > 0 ? n.slice(0, d) : n; };
const leafOf = (f) => f.src.slice(f.src.lastIndexOf('/') + 1);
// nomes como vão ficar no disco: o que a pessoa renomeou na lista vale no lugar do nome do Drive
const fileName = (f) => (f.rn ? f.rn + extOf(leafOf(f)) : leafOf(f));
const dirName = (path, orig) => S.dirRen.get(path) || orig;

function buildTree() {
  const mk = (orig, path, extra) => ({ name: dirName(path, orig), orig, path, dir: true, kids: new Map(), size: 0, files: [], ...extra });
  const root = mk('', '');
  const linkNodes = S.links.map((l, i) => {
    if (l.kind !== 'folder') return null;
    const n = mk(l.name, String(i), { link: i, did: l.id });
    root.kids.set('L' + i, n);
    return n;
  });
  // l = -1: pastas criadas direto no destino, fora de qualquer link
  const dirNode = (l, path) => {
    let n = l === -1 ? root : linkNodes[l];
    if (!path) return n;
    let acc = keyOf(l);
    for (const part of path.split('/')) {
      acc += '/' + part;
      const key = (n === root ? 'N:' : '') + part;
      if (!n.kids.has(key)) n.kids.set(key, mk(part, acc));
      n = n.kids.get(key);
    }
    return n;
  };
  S.dirs.forEach((d) => {
    if (d.l !== -1 && !linkNodes[d.l]) return;
    const n = dirNode(d.l, d.path);
    if (d.id) n.did = d.id;
    if (d.nova) n.nova = true;
  });
  S.files.forEach((f, i) => {
    const pl = placeL(f), dir = placeDir(f), home = f.vl == null && f.vdir == null;
    const node = { name: fileName(f), orig: leafOf(f), dir: false, idx: i, size: f.size, fid: f.id || (S.links[f.l].kind !== 'folder' ? S.links[f.l].id : '') };
    if (!dir && (pl === -1 || S.links[pl].kind !== 'folder')) root.kids.set('F' + i, home ? { ...node, link: f.l } : node);
    else dirNode(pl, dir).kids.set('\u0000' + i, node);
  });
  const fill = (n) => {
    n.size = 0; n.files = [];
    for (const k of n.kids.values()) {
      if (k.dir) { fill(k); n.size += k.size; n.files.push(...k.files); }
      else { n.size += Math.max(0, k.size); n.files.push(k.idx); }
    }
  };
  fill(root);
  return root;
}

const ICO_DIR = '<svg class="fic dir" viewBox="0 0 24 24" fill="currentColor"><path d="M3 7.2A2.2 2.2 0 0 1 5.2 5h3.6c.6 0 1.1.2 1.5.7l1.2 1.5h7.3A2.2 2.2 0 0 1 21 9.4v7.4a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 16.8z"/></svg>';
const ICO_LINK = '<svg class="fic lnk" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2"/></svg>';
const ICO_FILE = '<svg class="fic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="6" width="12.5" height="12" rx="2.5"/><path d="M16 10.5l4.5-2.5v8L16 13.5"/></svg>';
const ICO_DOC = '<svg class="fic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 3.5h7l4 4V19a1.5 1.5 0 0 1-1.5 1.5h-9.5A1.5 1.5 0 0 1 5.5 19V5A1.5 1.5 0 0 1 7 3.5z"/><path d="M14 3.5v4h4"/></svg>';
const CB = '<svg class="ck" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2l2.4 2.4 4.6-5"/></svg><svg class="ds" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h6"/></svg>';
const CHEV = '<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 1.5L7 5 3.5 8.5"/></svg>';
const ICO_X = '<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2 2l6 6M8 2L2 8"/></svg>';
const ICO_OPEN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 5a1.5 1.5 0 0 1 1.5-1.5h2.3l1.4 1.7h5.3A1.5 1.5 0 0 1 14 6.7v4.8a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5z"/></svg>';
const ICO_EDIT = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10.5 3.2l2.300 2.300M3 13l.6-2.900 7.400-7.400a1.200 1.200 0 0 1 1.700 0l.6.6a1.200 1.200 0 0 1 0 1.700L5.900 12.400z"/></svg>';
const ICO_WEB = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M13.5 2.5L7.5 8.5"/><path d="M12 9.5v2.500a1.500 1.500 0 0 1-1.500 1.500h-6A1.500 1.500 0 0 1 3 12V6a1.500 1.500 0 0 1 1.500-1.500H7"/></svg>';
const ICO_COPY = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5"/></svg>';
/** Endereço do item no Drive; igual ao que o open_drive (main.rs) monta. */
function driveUrl(l) {
  const u = l.kind === 'folder' ? `https://drive.google.com/drive/folders/${l.id}` : l.kind === 'file' ? `https://drive.google.com/file/d/${l.id}/view` : `https://drive.google.com/open?id=${l.id}`;
  return l.rk ? u + (u.includes('?') ? '&' : '?') + 'resourcekey=' + l.rk : u;
}
const copyText = (text) => invoke('copy_text', { text });
/** Abre no navegador o link do Drive (pasta ou arquivo). */
function openDrive(l) {
  invoke('open_drive', { id: l.id, kind: l.kind || '', rk: l.rk || null }).catch((e) => toast(String(e)));
}
const isVideo = (n) => /\.(mov|mp4|mxf|avi|mkv|m4v|braw|r3d|mts|webm)$/i.test(n);
const fileIco = (n) => (isVideo(n) ? ICO_FILE : ICO_DOC);

let rowEls = new Map(); // idx -> elemento de status
function checkState(idxs) {
  let on = 0;
  for (const i of idxs) if (!S.off.has(i)) on++;
  return on === 0 ? '' : on === idxs.length ? 'on' : 'mix';
}
function findNode(root, path) {
  // devolve a pasta desse caminho e a trilha até ela
  const trail = [];
  let n = root;
  while (n.path !== path) {
    const next = [...n.kids.values()].find((k) => k.dir && (k.path === path || path.startsWith(k.path + '/')));
    if (!next) return null;
    trail.push(next);
    n = next;
  }
  return { node: n, trail };
}
function renderTree() {
  if (!S.links.length) return;
  const root = buildTree();
  const el = $('tree');
  const scroll = el.scrollTop;
  const html = [];
  const view = S.cfg.view || 'details';
  const canRen = S.phase === 'idle' || S.phase === 'error';
  const ren = (ok) => (ok && canRen ? 'data-name data-ren title="Clique para renomear"' : 'data-name');
  // abrir no Drive e copiar o link em toda linha; tirar da lista só na linha do link. Lugar vazio mantém os tamanhos alinhados.
  const driveBtns = (k) => {
    const id = k.dir ? k.did : k.fid;
    if (!id) return '<span class="hb"></span><span class="hb"></span>';
    const d = `data-id="${esc(id)}" data-kind="${k.dir ? 'folder' : 'file'}" data-rk="${k.link != null ? esc(S.links[k.link].rk || '') : ''}"`;
    return `<button class="hb web" data-web ${d} title="Abrir no Google Drive">${ICO_WEB}</button><button class="hb cp" data-copy ${d} title="Copiar o link">${ICO_COPY}</button>`;
  };
  // mover (vídeo) ou nova pasta aqui (pasta); só antes de baixar
  const orgBtn = (k) => (!canRen ? '<span class="hb"></span>'
    : k.dir ? `<button class="hb mv" data-newin title="Nova pasta aqui dentro">${ICO_NEWDIR}</button>`
    : isDone(S.files[k.idx]) ? '<span class="hb"></span>' : `<button class="hb mv" data-move title="Mover para outra pasta (Ctrl + clique escolhe vários)">${ICO_MOVE}</button>`);
  const rmBtn = (k) => orgBtn(k) + driveBtns(k) + (k.link != null ? `<button class="hb lx" data-rm="${k.link}" title="Tirar este link da lista">${ICO_X}</button>`
    : k.nova && canRen ? `<button class="hb lx" data-rmdir title="Desfazer esta pasta (os vídeos voltam para o lugar deles)">${ICO_X}</button>` : '<span class="hb"></span>');
  // qualquer pasta pode ir para outro lugar, menos a pasta do próprio link e pasta com arquivo já baixado
  const dragDir = (k) => canRen && k.link == null && !k.files.some((i) => isDone(S.files[i]));
  const tip = (k) => esc(k.name === k.orig ? k.name : `${k.name}  (no Drive: ${k.orig})`);
  const fileRow = (k, pad, sub) => `<div class="trow ${S.off.has(k.idx) ? 'off' : ''} ${S.pick.has(k.idx) ? 'picked' : ''}" ${pad} data-file="${k.idx}"${canRen && !isDone(S.files[k.idx]) ? ' data-drag="1"' : ''}>
      <span class="chev none"></span>
      <button class="cb ${S.off.has(k.idx) ? '' : 'on'}" data-chk>${CB}</button>${fileIco(k.name)}
      <span class="nm"><span ${ren(!isDone(S.files[k.idx]))}>${esc(k.name)}</span>${sub ? `<span class="pth">${esc(sub)}</span>` : ''}</span>
      <span class="stt" data-stt></span>${presetSel(k)}
      <span class="sz">${fmtSize(k.size)}</span>${rmBtn(k)}</div>`;
  const dirRow = (k, pad, label, only) => {
    const open = !S.closed.has(k.path);
    const st = checkState(k.files);
    return `<div class="trow dir ${k.link != null ? 'link' : ''} ${st || !k.files.length ? '' : 'off'}" ${pad} data-dir="${esc(k.path)}" data-orig="${esc(k.orig)}" data-cur="${esc(k.name)}" ${only ? 'data-only="1"' : ''}${k.nova ? ' data-nova="1"' : ''}${dragDir(k) && !only ? ' data-drag="1"' : ''}>
      <button class="chev ${open ? 'open' : ''} ${k.kids.size || only ? '' : 'none'}" data-tog>${CHEV}</button>
      <button class="cb ${st}" data-chk>${CB}</button>${k.link != null ? linkMark(k.link) : ICO_DIR}
      <span class="nm"><span ${ren(true)}>${esc(label)}</span>${k.nova ? '<span class="nv">nova</span>' : ''}${k.link != null && !S.opts.keepRoot ? '<span class="nv nr" title="&quot;Manter a pasta raiz do link&quot; está desligado: o conteúdo vai direto para o destino">sem pasta no disco</span>' : ''}</span>
      ${k.files.some((i) => isDone(S.files[i]) && S.files[i].path) ? `<span class="stt"><button class="rv" data-revealdir title="Abrir esta pasta">${ICO_OPEN}</button></span>` : ''}
      ${presetSel(only ? { ...k, files: k.files } : k)}<span class="sz">${k.files.length ? fmtSize(only ? only.size : k.size) : 'vazia'}</span>${rmBtn(k)}</div>`;
  };
  const fileTile = (k) => `<div class="tile ${S.off.has(k.idx) ? 'off' : ''}" data-file="${k.idx}" title="${tip(k)}">
    <div class="th">${fileIco(k.name)}<button class="cb ${S.off.has(k.idx) ? '' : 'on'}" data-chk>${CB}</button><span class="tha">${driveBtns(k)}</span></div>
    <div class="tn"><span ${ren(!isDone(S.files[k.idx]))}>${esc(k.name)}</span></div><div class="ts">${fmtSize(k.size)}</div><span class="stt" data-stt></span></div>`;
  const dirTile = (k) => `<div class="tile ${checkState(k.files) ? '' : 'off'}" data-dir="${esc(k.path)}" data-orig="${esc(k.orig)}" data-cur="${esc(k.name)}" data-enter="1" title="${tip(k)}"${k.nova ? ' data-nova="1"' : ''}${dragDir(k) ? ' data-drag="1"' : ''}>
    <div class="th">${k.link != null ? linkMark(k.link) : ICO_DIR}<button class="cb ${checkState(k.files)}" data-chk>${CB}</button><span class="tha">${driveBtns(k)}</span></div>
    <div class="tn"><span ${ren(true)}>${esc(k.name)}</span></div><div class="ts">${k.files.length ? `${plural(k.files.length, 'arquivo', 'arquivos')} · ${fmtSize(k.size)}` : 'vazia'}</div></div>`;
  const byName = (a, b) => natCmp(a.name, b.name);
  const sorted = (n) => [...n.kids.values()].sort((a, b) => (a.link != null || b.link != null ? 0 : a.dir === b.dir ? byName(a, b) : a.dir ? -1 : 1));
  // "Subpasta dentro da raiz": só aparece na lista, como uma pasta entre a do link e o conteúdo dela
  const innerParts = S.opts.inner ? S.opts.inner.split('\\').filter(Boolean) : [];
  const innerRow = (name, depth) => `<div class="trow dir inner" style="padding-left:${8 + depth * 20}px" title="Subpasta dentro da raiz (Opções avançadas)">
      <span class="chev none"></span><span class="cb ghost"></span>${ICO_DIR}<span class="nm"><span>${esc(name)}</span><span class="nv">subpasta</span></span></div>`;
  // com mais de um link, cada link fica numa caixa própria; o que está fora dos links fica numa caixa à parte
  const many = S.links.length > 1;
  let grp = null;
  const group = (k) => {
    if (!many) return;
    const g = k.link != null ? 'L' + k.link : 'solto';
    if (g === grp && g === 'solto') return;
    if (grp) html.push('</div>');
    html.push(k.link != null ? `<div class="lgrp" style="--lc:${linkColor(k.link)}">` : '<div class="lgrp solto">');
    grp = g;
  };
  const endGroup = () => { if (grp) html.push('</div>'); grp = null; };
  if (view === 'details') {
    const walk = (n, depth) => {
      for (const k of sorted(n)) {
        if (n === root) group(k);
        const pad = `style="padding-left:${8 + depth * 20}px"`;
        if (k.dir) {
          html.push(dirRow(k, pad, k.name));
          if (S.closed.has(k.path)) continue;
          let d = depth + 1;
          if (k.link != null) innerParts.forEach((p) => html.push(innerRow(p, d++)));
          walk(k, d);
        }
        else html.push(fileRow(k, pad));
      }
    };
    walk(root, 0);
    endGroup();
  } else if (view === 'browse') {
    // navegar como no Drive: uma pasta por vez, clique para entrar, trilha para voltar
    let found = S.cwd ? findNode(root, S.cwd) : null;
    if (!found) { S.cwd = ''; found = { node: root, trail: [] }; }
    const crumbs = [{ path: '', name: 'Início' }, ...found.trail.map((t) => ({ path: t.path, name: t.name }))];
    html.push(`<div class="crumbs">${crumbs.map((c, i) => `<button data-cwd="${esc(c.path)}" class="${i === crumbs.length - 1 ? 'cur' : ''}">${esc(c.name)}</button>`).join('<i>›</i>')}</div>`);
    const kids = sorted(found.node);
    html.push(kids.length ? `<div class="tiles flat">${kids.map((k) => (k.dir ? dirTile(k) : fileTile(k))).join('')}</div>` : '<div class="nothing">Pasta vazia</div>');
  } else {
    // lista e grade: por link, as pastas viram cabeçalhos com o caminho completo
    for (const top of sorted(root)) {
      group(top);
      if (!top.dir) {
        html.push(view === 'list' ? fileRow(top, '') : `<div class="tiles flat">${fileTile(top)}</div>`);
        continue;
      }
      html.push(dirRow(top, '', top.name));
      if (S.closed.has(top.path)) continue;
      const groups = [];
      const collect = (n, label) => {
        const own = [...n.kids.values()].filter((k) => !k.dir).sort(byName);
        if (own.length) groups.push({ node: n, label, own });
        [...n.kids.values()].filter((k) => k.dir).sort(byName).forEach((k) => collect(k, label ? label + ' › ' + k.name : k.name));
      };
      collect(top, '');
      for (const g of groups) {
        if (view === 'list') {
          g.own.forEach((k) => html.push(fileRow(k, 'style="padding-left:28px"', g.label)));
        } else {
          const open = !S.closed.has(g.node.path) || g.node === top;
          if (g.node !== top) {
            const idxs = g.own.map((k) => k.idx);
            html.push(dirRow({ ...g.node, files: idxs }, 'style="padding-left:28px"', g.label, { size: g.own.reduce((a, k) => a + Math.max(0, k.size), 0) }));
          }
          if (open) html.push(`<div class="tiles">${g.own.map(fileTile).join('')}</div>`);
        }
      }
    }
    endGroup();
  }
  el.innerHTML = html.join('');
  document.querySelectorAll('#vSeg button').forEach((b) => b.classList.toggle('active', b.dataset.v === view));
  rowEls = new Map();
  el.querySelectorAll('[data-file]').forEach((r) => rowEls.set(Number(r.dataset.file), r.querySelector('[data-stt]')));
  S.files.forEach((f, i) => paintRow(i));
  $('empty').classList.add('hide');
  $('treeHead').classList.remove('hide');
  el.classList.remove('hide');
  el.scrollTop = scroll;
  $('treeName').textContent = S.links.length === 1 ? dirName('0', S.links[0].name) : `${S.links.length} links`;
  $('bNewDir').classList.toggle('hide', !canRen);
  $('bClearAll').classList.toggle('hide', isBusy());
  refreshSummary();
  saveSession();
}
function refreshSummary() {
  const sel = S.files.filter((_, i) => !S.off.has(i));
  const bytes = sel.reduce((a, f) => a + Math.max(0, f.size), 0);
  const total = S.files.reduce((a, f) => a + Math.max(0, f.size), 0);
  const nd = S.dirs.length;
  $('treeSum').textContent = sel.length === S.files.length
    ? `${plural(S.files.length, 'arquivo', 'arquivos')}${nd ? ` em ${plural(nd, 'pasta', 'pastas')}` : ''} · ${fmtSize(total)}`
    : `${sel.length} de ${S.files.length} arquivos marcados · ${fmtSize(bytes)} de ${fmtSize(total)}`;
  $('cbAll').className = 'cb ' + checkState(S.files.map((_, i) => i));
  refreshGo();
  refreshClear();
  paintFree();
}
function refreshGo() {
  const ok = S.links.length && S.files.some((f, i) => !S.off.has(i) && !isDone(f)) && (S.phase === 'idle' || S.phase === 'error') && finalBase();
  $('bGo').disabled = !ok;
}

const ST_TXT = { queued: 'na fila', conflict: 'tamanho diferente, não tocado', retry: 'tentando de novo…' };
const CHECK = '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2l2.4 2.4 4.6-5"/></svg>';
const ICO_RESTART = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.8 8a5.2 5.2 0 1 0 1.6-3.8"/><path d="M2.5 2.300v2.400h2.400"/></svg>';
const RESTART_BTN = `<button class="rv rs" data-restart title="Recomeçar este vídeo do zero">${ICO_RESTART}</button>`;
/** O botão de recomeçar aparece em quem está baixando, esperando nova tentativa ou com erro. */
const canRestart = (f) => !!S.job && (isBusy() ? ['active', 'retry', 'error'].includes(f.st) : S.phase === 'error' && f.st === 'error');
function paintRow(i) {
  const el = rowEls.get(i);
  if (!el) return;
  const f = S.files[i];
  const st = f.st || '';
  const key = st + (canRestart(f) ? '+r' : '');
  if (el.dataset.st === key && st !== 'active') return;
  el.dataset.st = key;
  el.className = 'stt ' + st;
  el.title = '';
  if (st === 'active') {
    const p = f.size > 0 ? Math.min(1, (f.bytes || 0) / f.size) : 0;
    let bar = el.querySelector('.mb');
    if (!bar) { el.innerHTML = '<span data-t></span><span class="mb"><i></i></span>' + RESTART_BTN; bar = el.querySelector('.mb'); }
    bar.firstChild.style.setProperty('--p', p.toFixed(4));
    el.querySelector('[data-t]').textContent = `${Math.floor(p * 100)}%${f.speed ? ' · ' + fmtSize(f.speed) + '/s' : ''}`;
  } else if (isDone(f)) {
    el.innerHTML = `${CHECK}<span>${st === 'done' ? 'baixado' : 'já estava na pasta'}</span><button class="rv" data-reveal title="Mostrar o arquivo na pasta">${ICO_OPEN}</button>`;
  } else if (st === 'error') {
    el.innerHTML = '<span>erro</span>' + (canRestart(f) ? RESTART_BTN : '');
    el.title = f.err || '';
  } else {
    el.innerHTML = esc(ST_TXT[st] || '') + (canRestart(f) ? RESTART_BTN : '');
  }
}

/** Renomear na própria linha: vale só para o nome no disco, o Drive não é alterado. */
function startRename(row) {
  const holder = row.querySelector('[data-name]');
  if (!holder || holder.querySelector('input')) return;
  const isDir = row.dataset.dir != null;
  const f = isDir ? null : S.files[Number(row.dataset.file)];
  const input = document.createElement('input');
  input.className = 'rn';
  input.spellcheck = false;
  input.value = isDir ? row.dataset.cur : stemOf(fileName(f));
  holder.textContent = '';
  holder.appendChild(input);
  input.focus();
  input.select();
  let closed = false;
  const finish = (save) => {
    if (closed) return;
    closed = true;
    const v = cleanSeg(input.value.trim());
    if (save && input.value.trim()) record(() => {
      if (isDir && row.dataset.nova) {
        renameNewDir(row.dataset.dir, v);
      } else if (isDir) {
        const path = row.dataset.dir;
        v === row.dataset.orig ? S.dirRen.delete(path) : S.dirRen.set(path, v);
        if (!path.includes('/') && S.dirRen.has(path) && !S.opts.keepRoot) {
          // o nome da pasta do link só aparece no disco se ela for mantida
          S.opts.keepRoot = true;
          $('swRoot').classList.add('on');
          toast('Liguei “Manter a pasta raiz do link” para usar esse nome');
        }
      } else {
        f.rn = v === stemOf(leafOf(f)) ? undefined : v;
      }
    });
    renderTree();
    refreshPreview();
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

$('tree').addEventListener('change', (e) => {
  const sel = e.target.closest('.psel');
  if (!sel || sel.value === '*') return;
  const row = sel.closest('[data-file],[data-dir]');
  const v = sel.value || undefined;
  if (sel.hasAttribute('data-preset')) S.files[Number(row.dataset.file)].preset = v;
  else {
    // na grade o cabeçalho vale só para os arquivos daquela pasta; na árvore, para a pasta inteira
    const path = row.dataset.dir;
    const inDir = (f) => { const tp = treePath(f); return row.dataset.only ? tp.slice(0, tp.lastIndexOf('/')) === path : tp.startsWith(path + '/'); };
    S.files.forEach((f) => { if (inDir(f) && isVideo(leafOf(f)) && !f.sent) f.preset = v; });
  }
  renderTree();
});
$('tree').addEventListener('click', (e) => {
  if (skipClick) return;
  if (e.target.closest('.psel')) return;
  if (e.target.closest('.rn')) return;
  const crumb = e.target.closest('[data-cwd]');
  if (crumb) { S.cwd = crumb.dataset.cwd; return swapTree(); }
  if (e.target.closest('[data-restart]')) {
    const r = e.target.closest('[data-file]');
    if (r) restartFile(Number(r.dataset.file));
    return;
  }
  const web = e.target.closest('[data-web],[data-copy]');
  if (web) {
    const l = { id: web.dataset.id, kind: web.dataset.kind, rk: web.dataset.rk };
    if (web.hasAttribute('data-web')) return openDrive(l);
    return copyText(driveUrl(l)).then(() => toast('Link copiado'), () => toast('Não consegui copiar o link'));
  }
  const rm = e.target.closest('[data-rm]');
  if (rm) {
    if (!canEdit()) return;
    const l = Number(rm.dataset.rm);
    return record(() => {
      if (S.phase !== 'idle') { S.job = null; $('prog').classList.remove('show'); setPhase('idle'); }
      keepOnly(() => true, (i) => i !== l);
    });
  }
  const row = e.target.closest('[data-file],[data-dir]');
  if (!row) return;
  if (canEdit()) {
    const mv = e.target.closest('[data-move]');
    if (mv) { e.stopPropagation(); return openMoveMenu(mv, pickFor(Number(row.dataset.file))); }
    if (e.target.closest('[data-newin]')) return newFolder(row.dataset.dir, [...S.pick]);
    if (e.target.closest('[data-rmdir]')) return removeNewDir(row.dataset.dir);
    // Ctrl + clique: escolhe vários vídeos para mover de uma vez
    if ((e.ctrlKey || e.metaKey) && row.dataset.file != null && !e.target.closest('[data-chk]')) {
      const i = Number(row.dataset.file);
      if (!isDone(S.files[i])) { S.pick.has(i) ? S.pick.delete(i) : S.pick.add(i); renderTree(); }
      return;
    }
  }
  if (e.target.closest('[data-ren]')) return startRename(row);
  if (e.target.closest('[data-reveal]')) {
    const f = S.files[Number(row.dataset.file)];
    if (f && f.path) invoke('reveal', { path: f.path }).catch((err) => toast(String(err)));
    return;
  }
  const editable = S.phase === 'idle' || S.phase === 'error';
  if (row.dataset.dir != null) {
    const path = row.dataset.dir;
    if (e.target.closest('[data-revealdir]')) {
      // a pasta no disco sai do caminho de um arquivo já baixado, tirando os níveis que ficam abaixo desta linha
      const f = S.files.find((x) => isDone(x) && x.path && treePath(x).startsWith(path + '/'));
      if (!f) return;
      const up = treePath(f).split('/').length - path.split('/').length;
      invoke('open_folder', { path: f.path.split('\\').slice(0, -up).join('\\') }).catch((err) => toast(String(err)));
      return;
    }
    if (e.target.closest('[data-chk]')) {
      if (!editable) return;
      // na grade cada cabeçalho representa só os arquivos daquela pasta; na árvore, a pasta inteira
      const inDir = (f) => { const tp = treePath(f); return row.dataset.only ? tp.slice(0, tp.lastIndexOf('/')) === path : tp.startsWith(path + '/'); };
      const idxs = S.files.map((f, i) => (inDir(f) ? i : -1)).filter((i) => i >= 0);
      const turnOff = checkState(idxs) === 'on';
      idxs.forEach((i) => (turnOff ? S.off.add(i) : S.off.delete(i)));
    } else if (row.dataset.enter) {
      S.cwd = path;
      return swapTree();
    } else {
      S.closed.has(path) ? S.closed.delete(path) : S.closed.add(path);
    }
    renderTree();
  } else if (editable) {
    const i = Number(row.dataset.file);
    if (isDone(S.files[i])) return;
    S.off.has(i) ? S.off.delete(i) : S.off.add(i);
    renderTree();
  }
  refreshPreview();
});
$('cbAll').onclick = () => {
  if (S.phase !== 'idle' && S.phase !== 'error') return;
  if (S.off.size) S.off.clear();
  else S.files.forEach((_, i) => S.off.add(i));
  renderTree();
};

/* ---------------- pastas novas e mover vídeos (só muda o lugar no disco) ---------------- */
const ICO_MOVE = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 5a1.5 1.5 0 0 1 1.5-1.5h2.3l1.4 1.700h5.300A1.500 1.500 0 0 1 14 6.700v4.800a1.500 1.500 0 0 1-1.500 1.500h-9A1.500 1.500 0 0 1 2 11.500z"/><path d="M6 9.200h4.500M8.800 7.500l1.700 1.700-1.700 1.700"/></svg>';
const ICO_NEWDIR = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 5a1.5 1.5 0 0 1 1.5-1.5h2.3l1.4 1.700h5.300A1.500 1.500 0 0 1 14 6.700v4.800a1.500 1.500 0 0 1-1.500 1.500h-9A1.500 1.500 0 0 1 2 11.500z"/><path d="M8 7v4.400M5.800 9.200h4.400"/></svg>';
const pickFor = (i) => (S.pick.has(i) ? [...S.pick] : [i]);
/** Todas as pastas da árvore (do Drive e novas), na ordem em que aparecem, para escolher o destino. */
function folderList() {
  const out = [], root = buildTree();
  const hasFolderLink = S.links.some((l) => l.kind === 'folder');
  // "direto no destino" só faz diferença se não há pasta de link ou se a pasta do link é mantida
  if (!hasFolderLink || S.opts.keepRoot) out.push({ key: 'N', name: 'Direto na pasta de destino', depth: 0 });
  const walk = (n, depth) => [...n.kids.values()].filter((k) => k.dir).sort((a, b) => (a.link != null || b.link != null ? 0 : natCmp(a.name, b.name)))
    .forEach((k) => { out.push({ key: k.path, name: k.name, depth, nova: k.nova }); walk(k, depth + 1); });
  walk(root, 0);
  return out;
}
/** Muda o lugar dos vídeos; voltar para a pasta original apaga a mudança. */
function moveTo(idxs, key) { record(() => moveTo0(idxs, key)); }
function moveTo0(idxs, key) {
  const { l, dir } = parseKey(key);
  idxs.forEach((i) => {
    const f = S.files[i];
    if (!f || isDone(f)) return;
    const home = (l === f.l && dir === srcDir(f)) || (l === -1 && !dir && S.links[f.l].kind !== 'folder');
    if (home) { delete f.vl; delete f.vdir; } else { f.vl = l; f.vdir = dir; }
  });
  S.pick = new Set();
  S.closed.delete(key);
  renderTree();
  refreshPreview();
}
/** Desfaz uma pasta nova (e as novas de dentro): os vídeos voltam para o lugar de origem. */
function removeNewDir(key) { record(() => removeNewDir0(key)); }
function removeNewDir0(key) {
  const { l, dir } = parseKey(key), under = (p) => p === dir || p.startsWith(dir + '/');
  S.dirs = S.dirs.filter((d) => !(d.nova && d.l === l && under(d.path)));
  S.files.forEach((f) => { if (f.vdir != null && placeL(f) === l && under(placeDir(f))) { delete f.vl; delete f.vdir; } });
  S.dirRen = new Map([...S.dirRen].filter(([k]) => !(k === key || k.startsWith(key + '/'))));
  renderTree();
  refreshPreview();
}
function openMoveMenu(anchor, idxs, at) {
  const m = $('moveMenu'), cur = new Set(idxs.map((i) => { const f = S.files[i], d = placeDir(f); return keyOf(placeL(f)) + (d ? '/' + d : ''); }));
  m.innerHTML = `<div class="mk">${idxs.length > 1 ? `Mover ${idxs.length} vídeos para` : 'Mover para'}</div>`
    + folderList().map((x) => `<button data-to="${esc(x.key)}" class="${cur.size === 1 && cur.has(x.key) ? 'cur' : ''}" style="padding-left:${8 + x.depth * 16}px">${x.key === 'N' ? ICO_OPEN : ICO_DIR.replace('class="fic dir"', '')}<span>${esc(x.name)}</span></button>`).join('')
    + `<hr><button data-to="*">${ICO_NEWDIR}<span>Nova pasta…</span></button>`;
  m.onclick = (e) => {
    e.stopPropagation();
    const b = e.target.closest('[data-to]');
    if (!b) return;
    m.classList.remove('open');
    if (b.dataset.to === '*') return newFolder(keyOfFile(S.files[idxs[0]]), idxs);
    moveTo(idxs, b.dataset.to);
  };
  if (at) return placeMenu(m, at.x, at.y);
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(r.right - 280, window.innerWidth - 288)) + 'px';
  m.style.top = '0px';
  m.classList.add('open');
  const h = m.offsetHeight;
  m.style.top = (r.bottom + 4 + h > window.innerHeight - 8 ? Math.max(8, r.top - 4 - h) : r.bottom + 4) + 'px';
}
/** Abre um menu no ponto do mouse, sem sair da janela. */
function placeMenu(m, x, y) {
  m.style.left = '0px'; m.style.top = '0px';
  m.classList.add('open');
  const w = m.offsetWidth, h = m.offsetHeight;
  m.style.left = Math.max(8, Math.min(x, window.innerWidth - w - 8)) + 'px';
  m.style.top = Math.max(8, y + h > window.innerHeight - 8 ? y - h : y) + 'px';
}
/* botão direito na lista: criar pasta, mover, renomear, abrir e copiar o link */
$('tree').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  $('moveMenu').classList.remove('open');
  const row = e.target.closest('[data-file],[data-dir]');
  const ed = canEdit() && S.links.length;
  const items = [];
  let idxs = [];
  if (row && row.dataset.file != null) {
    const i = Number(row.dataset.file), f = S.files[i];
    idxs = S.pick.has(i) ? [...S.pick] : [i];
    // botão direito fora da seleção vale só para este vídeo (sem redesenhar: a linha precisa continuar na tela)
    if (!S.pick.has(i) && S.pick.size) { S.pick = new Set(); document.querySelectorAll('#tree .picked').forEach((x) => x.classList.remove('picked')); }
    const n = idxs.length > 1 ? `com ${idxs.length} vídeos` : 'com este vídeo';
    if (ed && !isDone(f)) items.push(['newwith', ICO_NEWDIR, `Nova pasta ${n}`], ['move', ICO_MOVE, idxs.length > 1 ? `Mover ${idxs.length} vídeos para…` : 'Mover para…']);
    if (ed && !isDone(f) && idxs.length === 1) items.push(['ren', ICO_EDIT, 'Renomear']);
    if (isDone(f) && f.path) items.push(['reveal', ICO_OPEN, 'Mostrar na pasta']);
  } else if (row) {
    if (ed) items.push(['newin', ICO_NEWDIR, 'Nova pasta aqui dentro']);
    if (ed && !row.dataset.only) items.push(['ren', ICO_EDIT, 'Renomear']);
    if (ed && row.querySelector('[data-rmdir]')) items.push(['rmdir', ICO_X, 'Desfazer esta pasta']);
  } else if (ed) {
    items.push(['new', ICO_NEWDIR, 'Nova pasta']);
  }
  const web = row && row.querySelector('[data-web]');
  if (web) items.push(['-'], ['web', ICO_WEB, 'Abrir no Google Drive'], ['copy', ICO_COPY, 'Copiar o link']);
  if (!items.length) return;
  const m = $('ctxMenu');
  m.innerHTML = items.map(([k, ico, txt]) => (k === '-' ? (items[0][0] === '-' ? '' : '<hr>') : `<button data-c="${k}">${ico}<span>${esc(txt)}</span></button>`)).join('');
  m.onclick = (ev) => {
    ev.stopPropagation();
    const b = ev.target.closest('[data-c]');
    if (!b) return;
    m.classList.remove('open');
    const c = b.dataset.c;
    if (c === 'new') return newFolder(defaultKey(), [...S.pick]);
    if (c === 'newwith') return newFolder(keyOfFile(S.files[idxs[0]]), idxs);
    if (c === 'move') return openMoveMenu(null, idxs, { x: e.clientX, y: e.clientY });
    if (c === 'newin') return newFolder(row.dataset.dir, [...S.pick]);
    if (c === 'rmdir') return removeNewDir(row.dataset.dir);
    if (c === 'ren') return startRename(row);
    if (c === 'reveal') return invoke('reveal', { path: S.files[idxs[0]].path }).catch((err) => toast(String(err)));
    if (c === 'web' || c === 'copy') { const l = { id: web.dataset.id, kind: web.dataset.kind, rk: web.dataset.rk }; return c === 'web' ? openDrive(l) : copyText(driveUrl(l)).then(() => toast('Link copiado'), () => toast('Não consegui copiar o link')); }
  };
  placeMenu(m, e.clientX, e.clientY);
});
document.addEventListener('click', (e) => { if (e.button === 0 && !e.target.closest('#ctxMenu')) $('ctxMenu').classList.remove('open'); });
document.addEventListener('mousedown', (e) => { if (e.button === 0 && !e.target.closest('#ctxMenu')) $('ctxMenu').classList.remove('open'); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('ctxMenu').classList.remove('open'); });
/* Nova pasta como no Windows: aparece na hora com o nome "Nova pasta" pronto para trocar; depois é só arrastar. */
/** Onde nasce a pasta quando não há outro lugar: dentro do único link de pasta, ou direto no destino. */
const defaultKey = () => (S.links.length === 1 && S.links[0].kind === 'folder' ? '0' : 'N');
const keyOfFile = (f) => { const d = placeDir(f); return keyOf(placeL(f)) + (d ? '/' + d : ''); };
/** Nome que ainda não existe nesse lugar: "Nova pasta", "Nova pasta (2)"… */
function freeName(l, parent, base) {
  const taken = (n) => S.dirs.some((d) => d.l === l && d.path === (parent ? parent + '/' + n : n));
  let n = base, k = 1;
  while (taken(n)) n = `${base} (${++k})`;
  return n;
}
/** Abre as pastas de cima para a nova aparecer na lista. */
function openPath(key) {
  const parts = key.split('/');
  for (let i = 1; i < parts.length; i++) S.closed.delete(parts.slice(0, i).join('/'));
}
/** Cria a pasta nova em "inKey" (com os vídeos idxs dentro) e já deixa o nome em edição. */
function newFolder(inKey = defaultKey(), idxs = []) {
  if (!canEdit() || !S.links.length) return;
  hist.undo.push(snapState()); hist.redo = [];
  const { l, dir } = parseKey(inKey);
  const name = freeName(l, dir, 'Nova pasta');
  const path = dir ? dir + '/' + name : name;
  S.dirs.push({ l, path, nova: true });
  const key = keyOf(l) + '/' + path;
  openPath(key);
  if (S.cfg.view === 'browse') S.cwd = inKey === 'N' ? '' : inKey;
  moveTo0(idxs, key); // redesenha a lista
  const row = document.querySelector(`#tree [data-dir="${CSS.escape(key)}"]`);
  if (row) { row.scrollIntoView({ block: 'nearest' }); startRename(row); }
}
/** Leva uma pasta (nova ou do Drive, com tudo dentro) de um lugar para outro, ou troca o nome dela. */
function reprefix(fromKey, toKey) {
  const a = parseKey(fromKey), b = parseKey(toKey);
  const under = (p) => p === a.dir || p.startsWith(a.dir + '/');
  const swap = (p) => b.dir + p.slice(a.dir.length);
  S.dirs.forEach((d) => { if (d.l === a.l && under(d.path)) { d.l = b.l; d.path = swap(d.path); } });
  S.files.forEach((f) => {
    if (placeL(f) !== a.l || !under(placeDir(f))) return;
    f.vl = b.l; f.vdir = swap(placeDir(f));
    if (f.vl === f.l && f.vdir === srcDir(f)) { delete f.vl; delete f.vdir; }
  });
  const rekey = (k) => (k === fromKey || k.startsWith(fromKey + '/') ? toKey + k.slice(fromKey.length) : k);
  S.dirRen = new Map([...S.dirRen].map(([k, v]) => [rekey(k), v]));
  S.closed = new Set([...S.closed].map(rekey));
}
function renameNewDir(key, name) {
  const { l, dir } = parseKey(key);
  const cut = dir.lastIndexOf('/'), parent = cut < 0 ? '' : dir.slice(0, cut);
  if ((cut < 0 ? dir : dir.slice(cut + 1)) === name) return;
  const n = freeName(l, parent, name);
  reprefix(key, keyOf(l) + '/' + (parent ? parent + '/' + n : n));
}
function moveNewDir(fromKey, toKey) { record(() => moveNewDir0(fromKey, toKey)); }
function moveNewDir0(fromKey, toKey) {
  if (toKey === fromKey || toKey.startsWith(fromKey + '/')) return; // não cabe dentro dela mesma
  const a = parseKey(fromKey), b = parseKey(toKey);
  const name = a.dir.slice(a.dir.lastIndexOf('/') + 1);
  const parent = a.dir.includes('/') ? a.dir.slice(0, a.dir.lastIndexOf('/')) : '';
  if (a.l === b.l && parent === b.dir) return; // já está aí
  const n = freeName(b.l, b.dir, name);
  const to = keyOf(b.l) + '/' + (b.dir ? b.dir + '/' + n : n);
  reprefix(fromKey, to);
  openPath(to);
  renderTree();
  refreshPreview();
}
$('bNewDir').onclick = () => newFolder(defaultKey(), [...S.pick]);
document.addEventListener('click', (e) => { if (!e.target.closest('#moveMenu')) $('moveMenu').classList.remove('open'); });
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  $('moveMenu').classList.remove('open');
  if (S.pick.size && !document.body.classList.contains('sheet-on')) { S.pick = new Set(); renderTree(); }
});
// arrastar vídeos para cima de uma pasta
// arrastar com o mouse (apertar, mover, soltar): vídeos e pastas novas; soltar numa pasta ou no espaço vazio da lista
let drag = null, skipClick = false;
const clearDrop = () => { $('tree').classList.remove('drop'); document.querySelectorAll('#tree .drop').forEach((x) => x.classList.remove('drop')); };
$('tree').addEventListener('mousedown', (e) => {
  if (e.button !== 0 || !canEdit()) return;
  const r = e.target.closest('[data-drag]');
  if (!r || e.target.closest('button,input,select,.rn')) return;
  drag = { r, x: e.clientX, y: e.clientY, on: false };
});
function dropTarget(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el || !el.closest('#tree')) return null;
  const d = el.closest('[data-dir]');
  if (d && drag.dir && (d.dataset.dir === drag.dir || d.dataset.dir.startsWith(drag.dir + '/'))) return null; // não cabe dentro dela mesma
  return d || $('tree');
}
document.addEventListener('mousemove', (e) => {
  if (!drag) return;
  if (!drag.on) {
    if (Math.abs(e.clientX - drag.x) + Math.abs(e.clientY - drag.y) < 6) return;
    drag.on = true;
    if (drag.r.dataset.file != null) drag.idx = pickFor(Number(drag.r.dataset.file)); else drag.dir = drag.r.dataset.dir;
    const g = (drag.ghost = document.createElement('div'));
    g.className = 'dghost';
    g.textContent = drag.idx ? (drag.idx.length > 1 ? `${drag.idx.length} vídeos` : fileName(S.files[drag.idx[0]])) : drag.r.dataset.cur;
    document.body.appendChild(g);
    document.body.classList.add('dragging');
  }
  drag.ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 8}px)`;
  clearDrop();
  const t = dropTarget(e.clientX, e.clientY);
  if (t) t.classList.add('drop');
});
document.addEventListener('mouseup', (e) => {
  if (!drag) return;
  const d = drag;
  drag = null;
  if (!d.on) return;
  d.ghost.remove();
  document.body.classList.remove('dragging');
  clearDrop();
  skipClick = true; // o clique que vem junto com o soltar não marca nem desmarca nada
  setTimeout(() => (skipClick = false), 0);
  drag = d;
  const t = dropTarget(e.clientX, e.clientY);
  drag = null;
  if (!t) return;
  const fr = document.elementFromPoint(e.clientX, e.clientY)?.closest('#tree [data-file]');
  const to = t.dataset && t.dataset.dir != null ? t.dataset.dir : fr ? keyOfFile(S.files[Number(fr.dataset.file)]) : defaultKey();
  if (d.dir) moveNewDir(d.dir, to); else moveTo(d.idx, to);
});

/* ---------------- visualização: modos e zoom suave ---------------- */
const ZMIN = 0.7, ZMAX = 2.2;
let zCur = 1, zRaf = 0, zSave;
function setZoom(target) {
  S.cfg.zoom = Math.max(ZMIN, Math.min(ZMAX, target));
  clearTimeout(zSave);
  zSave = setTimeout(saveCfg, 600);
  if (!zRaf) zRaf = requestAnimationFrame(zoomStep);
}
function zoomStep() {
  const el = $('tree');
  const d = S.cfg.zoom - zCur;
  // aproxima do alvo a cada quadro: o movimento desacelera no fim, sem salto
  zCur = Math.abs(d) < 0.002 ? S.cfg.zoom : zCur + d * 0.22;
  el.style.zoom = zCur.toFixed(4);
  $('zLbl').textContent = Math.round(S.cfg.zoom * 100) + '%';
  zRaf = zCur === S.cfg.zoom ? 0 : requestAnimationFrame(zoomStep);
}
/** Troca o conteúdo da lista com uma transição curta (mudar de modo, entrar ou sair de uma pasta). */
function swapTree() {
  $('tree').scrollTop = 0;
  if (document.startViewTransition) document.startViewTransition(() => renderTree());
  else renderTree();
}
function setView(v) {
  if (S.cfg.view === v) return;
  S.cfg.view = v;
  saveCfg();
  swapTree();
}

/* ---------------- salvar em ---------------- */
const defaultDest = () => S.cfg.dest || (S.info && S.info.downloads) || '';
const destRoot = () => S.dest.custom || defaultDest();
function finalBase() {
  const root = destRoot();
  if (!root) return '';
  return S.opts.sub ? root + '\\' + S.opts.sub : root;
}
const wb = (p) => esc(p).replace(/\\/g, '\\<wbr>');
function renderDest() {
  const pl = placeOf(destRoot());
  $('destK').innerHTML = 'Salvar em' + (pl ? `<em>${esc(pl.name)}</em>` : '');
  renderPlaces();
  $('destPath').innerHTML = wb(destRoot()) + (S.opts.sub ? `\\<wbr><b>${esc(S.opts.sub)}</b>` : '');
  refreshGo();
  refreshFree();
  saveSession();
}
/* ---------------- locais de salvamento (salvos com nome e recentes) ---------------- */
const samePath = (a, b) => !!a && !!b && a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
const placeOf = (p) => (S.cfg.places || []).find((x) => samePath(x.path, p));
const leafName = (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
/** Guarda a pasta entre as recentes (as 6 últimas). */
function pushRecent(p) {
  if (!p) return;
  S.cfg.recent = [p, ...(S.cfg.recent || []).filter((x) => !samePath(x, p))].slice(0, 6);
  saveCfg();
}
/** Troca o destino; a pasta escolhida vira a padrão das próximas vezes. */
function useDest(p) {
  S.dest.custom = S.cfg.dest = p.replace(/[\\/]+$/, '');
  pushRecent(S.cfg.dest);
  renderDest();
}
const ICO_PLUS = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>';
let placeEdit = null; // { kind: 'new' | 'ren', path }
function renderPlaces() {
  const el = $('places'), cur = destRoot(), saved = S.cfg.places || [];
  const recent = (S.cfg.recent || []).filter((p) => !placeOf(p)).slice(0, 4);
  // nome curto da pasta recente; se dois terminarem igual, mostra também a pasta de cima
  const tail = (p, n) => p.replace(/[\\/]+$/, '').split(/[\\/]/).slice(-n).join('\\');
  const short = (p) => (recent.filter((q) => samePath(tail(q, 1), tail(p, 1))).length > 1 ? tail(p, 2) : tail(p, 1));
  let h = '<div class="chips">';
  h += saved.map((x, i) => `<button class="chip${samePath(x.path, cur) ? ' cur' : ''}" data-p="${esc(x.path)}" data-i="${i}" title="${esc(x.path)}\nClique duplo para renomear"><b>${esc(x.name)}</b><span class="cx" data-pa="del" data-i="${i}" title="Tirar dos salvos">${ICO_X}</span></button>`).join('');
  h += `<button class="chip add" data-pa="new" title="${placeOf(cur) ? 'Escolher uma pasta e salvar com um nome' : 'Salvar a pasta atual com um nome'}">${ICO_PLUS}Salvar local</button></div>`;
  if (placeEdit) {
    h += `<div class="pe"><input id="placeName" value="${esc(placeEdit.kind === 'ren' ? placeOf(placeEdit.path).name : leafName(placeEdit.path))}" placeholder="Nome do local" maxlength="40" spellcheck="false" title="${esc(placeEdit.path)}">
      <button class="mini" data-pa="ok">Salvar</button><button class="mini" data-pa="no">Cancelar</button></div>`;
  }
  if (recent.length) {
    h += '<div class="chips"><span class="ck">Recentes</span>' + recent.map((p) => `<button class="chip rec${samePath(p, cur) ? ' cur' : ''}" data-p="${esc(p)}" title="${esc(p)}"><b>${esc(short(p))}</b></button>`).join('') + '</div>';
  }
  el.innerHTML = h;
  const inp = $('placeName');
  if (inp && document.activeElement !== inp) { inp.focus(); inp.select(); }
}
function savePlaceName() {
  const name = ($('placeName').value || '').trim().slice(0, 40);
  if (!name || !placeEdit) return;
  const list = (S.cfg.places = S.cfg.places || []);
  const old = list.find((x) => samePath(x.path, placeEdit.path));
  if (old) old.name = name; else list.push({ name, path: placeEdit.path });
  placeEdit = null;
  saveCfg();
  renderDest();
}
function bindPlaces() {
  const el = $('places');
  el.addEventListener('click', async (e) => {
    const a = e.target.closest('[data-pa]');
    if (a) {
      e.stopPropagation();
      const act = a.dataset.pa, list = S.cfg.places || [];
      if (act === 'ok') return savePlaceName();
      if (act === 'no') { placeEdit = null; return renderPlaces(); }
      if (act === 'del') { const [x] = list.splice(Number(a.dataset.i), 1); placeEdit = null; saveCfg(); pushRecent(x.path); return renderDest(); }
      if (act === 'new') {
        // pasta atual ainda sem nome: salva ela; se já está salva, escolhe outra pasta primeiro
        let p = destRoot();
        if (!p || placeOf(p)) {
          p = await invoke('pick_folder', { start: destRoot() });
          if (!p) return;
          useDest(p);
          p = destRoot();
          if (placeOf(p)) return toast(`Essa pasta já está salva como “${placeOf(p).name}”`);
        }
        placeEdit = { kind: 'new', path: p };
        return renderPlaces();
      }
      return;
    }
    const b = e.target.closest('[data-p]');
    if (b && !samePath(b.dataset.p, destRoot())) { placeEdit = null; useDest(b.dataset.p); }
  });
  el.addEventListener('dblclick', (e) => {
    const b = e.target.closest('.chip[data-i]');
    if (!b || e.target.closest('[data-pa]')) return;
    placeEdit = { kind: 'ren', path: b.dataset.p };
    renderPlaces();
  });
  el.addEventListener('keydown', (e) => {
    if (e.target.id !== 'placeName') return;
    if (e.key === 'Enter') savePlaceName();
    if (e.key === 'Escape') { e.stopPropagation(); placeEdit = null; renderPlaces(); }
  });
  $('bPick').onclick = async () => {
    const p = await invoke('pick_folder', { start: destRoot() });
    if (p) useDest(p);
  };
}

/** Espaço livre no disco do destino, comparado com o que está marcado para baixar. */
async function refreshFree() {
  const base = finalBase();
  S.free = base ? await invoke('disk_free', { path: base }).catch(() => null) : null;
  paintFree();
}
function paintFree() {
  const el = $('freeTxt');
  const base = finalBase();
  if (S.free == null || !base) { el.textContent = base ? 'Não consegui medir o espaço desse disco' : ''; return; }
  const disk = /^[A-Za-z]:/.test(base) ? base.slice(0, 2).toUpperCase() : 'no destino';
  const need = S.files.reduce((a, f, i) => a + (S.off.has(i) || isDone(f) ? 0 : Math.max(0, f.size)), 0);
  if (!need) el.innerHTML = `<b>${fmtSize(S.free)}</b> livres em ${disk}`;
  else if (need > S.free) el.innerHTML = `<span class="bad">Não cabe em ${disk}: faltam ${fmtSize(need - S.free)}</span><i>·</i>livre ${fmtSize(S.free)}<i>·</i>precisa ${fmtSize(need)}`;
  else el.innerHTML = `<b>${fmtSize(S.free)}</b> livres em ${disk}<i>·</i>este download usa ${fmtSize(need)}<i>·</i>sobram ${fmtSize(S.free - need)}`;
}

/* ---------------- opções ---------------- */
function rename(name) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  return S.opts.prefix + stem + S.opts.suffix + ext;
}
function dstRel(f) {
  const pl = placeL(f), dir = placeDir(f);
  const link = pl === -1 ? null : S.links[pl];
  let acc = keyOf(pl);
  const dirs = (dir ? dir.split('/') : []).map((seg) => { acc += '/' + seg; return cleanSeg(dirName(acc, seg)); });
  const isFolder = !!link && link.kind === 'folder';
  const root = isFolder && S.opts.keepRoot ? [cleanSeg(dirName(String(pl), link.name))] : [];
  // subpasta dentro da raiz: fica entre a pasta do link e o conteúdo dela
  const inner = isFolder && S.opts.inner ? S.opts.inner.split('\\') : [];
  return [...root, ...inner, ...dirs, cleanSeg(rename(fileName(f)))].join('/');
}
function refreshPreview() {
  const f = S.files.find((_, k) => !S.off.has(k));
  const leaf = f ? fileName(f) : 'IMG_0001.MOV';
  const el = $('preview');
  if (S.opts.prefix || S.opts.suffix) el.innerHTML = `Prévia: ${esc(leaf)} → <b>${esc(rename(leaf))}</b>`;
  else el.textContent = 'Os nomes ficam como estão no Drive. O sufixo entra antes da extensão.';
  if (f) el.innerHTML += `<br>Vai ficar em: <b>…\\${esc(dstRel(f).replace(/\//g, '\\'))}</b>`;
  saveSession();
}
function bindOpts() {
  const upd = () => {
    S.opts.sub = cleanSub($('iSub').value);
    S.opts.inner = cleanSub($('iInner').value);
    S.opts.prefix = cleanName($('iPre').value);
    S.opts.suffix = cleanName($('iSuf').value);
    renderDest();
    if (S.links.length) renderTree();
    refreshPreview();
  };
  ['iSub', 'iInner', 'iPre', 'iSuf'].forEach((id) => ($(id).oninput = upd));
  $('swRoot').onclick = () => { S.opts.keepRoot = !S.opts.keepRoot; $('swRoot').classList.toggle('on', S.opts.keepRoot); if (S.links.length) renderTree(); refreshPreview(); };
  $('swEnc').onclick = () => { S.cfg.encSend = !S.cfg.encSend; paintEnc(); saveCfg(); renderTree(); };
  $('selEnc').onchange = () => { S.cfg.encPreset = $('selEnc').value; saveCfg(); renderTree(); };
  $('selEncMode').onchange = () => { S.cfg.encAuto = $('selEncMode').value === 'auto'; saveCfg(); };
  $('swOpen').onclick = () => { S.cfg.openAfter = !S.cfg.openAfter; $('swOpen').classList.toggle('on', S.cfg.openAfter); saveCfg(); };
  const setN = (n) => { S.opts.transfers = Math.max(1, Math.min(8, n)); $('nTransfers').textContent = S.opts.transfers; S.cfg.transfers = S.opts.transfers; saveCfg(); };
  $('bLess').onclick = () => setN(S.opts.transfers - 1);
  $('bMore').onclick = () => setN(S.opts.transfers + 1);
  $('bAdv').onclick = () => { $('bAdv').classList.toggle('open'); $('adv').classList.toggle('open'); };
}
const saveCfg = () => invoke('write_json', { name: 'config', value: S.cfg }).catch(() => {});

/* ---------------- Mec Encoder: predefinição por vídeo, envio assim que cada um termina ---------------- */
const encOn = () => !!(S.cfg.encSend && S.enc && S.enc.installed && S.enc.queueOnly && S.enc.presets.length);
function paintEnc() {
  $('encBox').classList.toggle('on', !!S.cfg.encSend);
  $('swEnc').classList.toggle('on', !!S.cfg.encSend);
}
/** Predefinição que vale para o vídeo: a dele, se ainda existir no Mec Encoder, senão a padrão. */
const presetOf = (f) => (f.preset && S.enc && S.enc.presets.includes(f.preset) ? f.preset : S.cfg.encPreset || S.enc.defaultPreset || 'RAW');
/** Seletor da linha: no vídeo escolhe a dele; na pasta aplica a todos os vídeos de dentro. */
function presetSel(k) {
  if (!encOn()) return '';
  // a padrão aparece só com o nome (valor vazio, segue a padrão se ela mudar); as outras logo abaixo
  const opts = (cur) => S.enc.presets.filter((n) => n !== S.cfg.encPreset).map((n) => `<option value="${esc(n)}" ${n === cur ? 'selected' : ''}>${esc(n)}</option>`).join('');
  if (!k.dir) {
    if (!isVideo(k.orig)) return '';
    const f = S.files[k.idx];
    if (f.sent) return `<span class="psel set" title="Já foi para o Mec Encoder">${esc(presetOf(f))}</span>`;
    const own = f.preset && f.preset !== S.cfg.encPreset && S.enc.presets.includes(f.preset);
    return `<select class="psel${own ? ' set' : ''}" data-preset title="Predefinição do Mec Encoder para este vídeo"><option value="">${esc(S.cfg.encPreset)}</option>${opts(own ? f.preset : '')}</select>`;
  }
  const vids = k.files.filter((i) => isVideo(leafOf(S.files[i])) && !S.files[i].sent);
  if (!vids.length) return '';
  const set = new Set(vids.map((i) => { const p = S.files[i].preset; return p && p !== S.cfg.encPreset ? p : ''; }));
  const cur = set.size === 1 ? [...set][0] : '*';
  return `<select class="psel${cur && cur !== '*' ? ' set' : ''}" data-preset-dir title="Predefinição para todos os vídeos desta pasta">${cur === '*' ? '<option value="*" selected>Várias</option>' : ''}<option value="">${esc(S.cfg.encPreset)}</option>${opts(cur)}</select>`;
}
/** Manda um vídeo que acabou de baixar: fila parada ou conversão na hora, com a predefinição dele. */
function sendToEnc(f) {
  if (!encOn() || f.sent || !f.path || !isVideo(f.path)) return;
  f.sent = true;
  invoke('mecenc_send', { files: [f.path], preset: presetOf(f), start: !!S.cfg.encAuto })
    .then(() => { if (S.run) S.run.encSent = (S.run.encSent || 0) + 1; })
    .catch((e) => { f.sent = false; toast('Mec Encoder: ' + e, 5000); });
}

/* ---------------- histórico ---------------- */
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
async function pushHistory(entry) {
  S.history = [entry, ...S.history.filter((h) => !(sameSet(h.links || [], entry.links) && h.dest === entry.dest))].slice(0, 20);
  await invoke('write_json', { name: 'history', value: S.history }).catch(() => {});
}
const H_ST = { running: 'em andamento', done: 'concluído', canceled: 'cancelado', error: 'com erros' };
function renderHistory() {
  const el = $('hList');
  if (!S.history.length) { el.innerHTML = '<div class="row"><span class="caption" style="margin:0">Nenhum download ainda.</span></div>'; return; }
  el.innerHTML = S.history.map((h, i) => `<div class="row h-row" data-h="${i}">
    <div class="n"><span>${esc(h.name)}</span><em>${esc(new Date(h.when).toLocaleDateString('pt-BR'))} · ${fmtSize(h.bytes)} · ${H_ST[h.status] || ''}</em></div>
    <div class="d">${esc(h.dest)}</div>${(h.links || []).map((u) => `<button class="l" data-url="${esc(u)}" title="Abrir no Google Drive">${ICO_WEB}<span>${esc(u)}</span></button>`).join('')}</div>`).join('');
}
$('hList').addEventListener('click', (e) => {
  const u = e.target.closest('[data-url]');
  if (u) {
    const l = parseLink(u.dataset.url);
    if (l) openDrive({ ...l, kind: /\/folders\//.test(l.url) ? 'folder' : /\/file\/d\//.test(l.url) ? 'file' : '' });
    return;
  }
  const r = e.target.closest('[data-h]');
  if (!r || isBusy()) return;
  const h = S.history[Number(r.dataset.h)];
  closeSheets();
  resetAll();
  S.dest.custom = h.root || h.dest;
  if (h.opts) applyOpts(h.opts);
  renderDest();
  addLinks((h.links || []).join('\n'));
});
function applyOpts(o) {
  Object.assign(S.opts, o);
  $('iSub').value = S.opts.sub; $('iInner').value = S.opts.inner || ''; $('iPre').value = S.opts.prefix; $('iSuf').value = S.opts.suffix;
  $('swRoot').classList.toggle('on', S.opts.keepRoot);
  $('nTransfers').textContent = S.opts.transfers;
}

/* ---------------- download ---------------- */
async function startDownload(resume, only = null) {
  hist.undo = []; hist.redo = []; // depois de baixar, voltar a lista para trás não faz sentido
  if (isBusy()) return;
  let job;
  if (resume) {
    job = S.job;
  } else {
    const base = finalBase();
    if (!/^([A-Za-z]:\\|\\\\)/.test(base)) return toast('O destino precisa ser um caminho completo');
    const picked = S.files.map((f, i) => ({ f, i })).filter((x) => !S.off.has(x.i) && !isDone(x.f));
    if (!picked.length) return;
    job = {
      v: 2, id: Date.now(), links: S.links, base, root: destRoot(),
      opts: { ...S.opts }, state: 'running', when: new Date().toISOString(),
      dirs: S.dirs, all: S.files.map((f) => ({ l: f.l, src: f.src, size: f.size, rn: f.rn, id: f.id, preset: f.preset, sent: f.sent, vl: f.vl, vdir: f.vdir })), off: [...S.off], dirRen: [...S.dirRen],
      items: picked.map((x) => ({ i: x.i, dst: dstRel(x.f) })),
    };
    // dois itens do Drive nunca podem cair no mesmo arquivo do disco
    const seen = new Set();
    for (const it of job.items) {
      let n = 1, d = it.dst;
      while (seen.has(d.toLowerCase())) { const dot = it.dst.lastIndexOf('.'), sl = it.dst.lastIndexOf('/'); d = dot > sl + 1 ? `${it.dst.slice(0, dot)} (${++n})${it.dst.slice(dot)}` : `${it.dst} (${++n})`; }
      seen.add(d.toLowerCase()); it.dst = d;
    }
  }
  const inJob = new Set(job.items.map((it) => it.i));
  // "only": recomeçar um vídeo só; os outros com erro continuam como estão
  const skip = (i) => only != null && i !== only;
  S.files.forEach((f, i) => { if ((inJob.has(i) || !isDone(f)) && !skip(i)) { f.st = ''; f.bytes = 0; f.speed = 0; f.err = ''; } });

  // 1) o que já existe no destino: mesmo tamanho é pulado, tamanho diferente nunca é tocado
  const paths = job.items.map((it) => localPath(job.base, it.dst));
  const sizes = await invoke('stat_files', { paths });
  const queue = [], conflicts = [];
  job.items.forEach((it, k) => {
    const f = S.files[it.i];
    f.path = paths[k];
    if (skip(it.i)) return;
    if (sizes[k] === -1) { f.st = 'queued'; queue.push(k); }
    else if (sizes[k] === f.size || f.size < 0) f.st = 'exists';
    else { f.st = 'conflict'; conflicts.push(paths[k] + `  (no disco ${fmtSize(sizes[k])}, no Drive ${fmtSize(f.size)})`); }
  });
  S.files.forEach((_, i) => paintRow(i));
  const abort = () => { S.files.forEach((f, i) => { if (f.st === 'queued') f.st = ''; paintRow(i); }); refreshGo(); refreshClear(); };
  if (conflicts.length && !resume) {
    invoke('alerta', { color: 'red' });
    const one = conflicts.length === 1;
    const go = await ask('Arquivos com tamanho diferente',
      `${one ? '1 arquivo já existe' : conflicts.length + ' arquivos já existem'} no destino com outro tamanho. O MecDrive não sobrescreve nem apaga nada: ${one ? 'ele fica como está' : 'eles ficam como estão'}.`,
      [{ label: 'Cancelar', value: false }, { label: queue.length ? 'Baixar o resto' : 'OK', value: queue.length > 0, bold: true }], conflicts);
    if (!go) return abort();
  }
  if (!queue.length && !conflicts.length) toast('Tudo isso já está na pasta de destino');

  // 2) espaço em disco
  const need = queue.reduce((a, k) => a + Math.max(0, S.files[job.items[k].i].size), 0);
  if (!resume && need > 0) {
    const free = await invoke('disk_free', { path: job.base }).catch(() => null);
    if (free != null && free < need + 512 * 1024 * 1024) {
      invoke('alerta', { color: 'red' });
      const go = await ask('Pouco espaço em disco', `O download precisa de ${fmtSize(need)} e o disco ${job.base.slice(0, 2)} tem ${fmtSize(free)} livres.`,
        [{ label: 'Cancelar', value: false, bold: true }, { label: 'Baixar assim mesmo', value: true, red: true }]);
      if (!go) return abort();
    }
  }

  // 3) temporários de um download interrompido à força (só os .partial do próprio rclone)
  await invoke('clean_partials', { files: queue.map((k) => paths[k]) }).catch(() => 0);

  S.job = job;
  if (!resume) pushRecent(job.root);
  job.state = 'running';
  await invoke('write_json', { name: 'job', value: job });
  const names = job.links.map((l) => l.name);
  await pushHistory({ id: job.id, links: job.links.map((l) => l.url), name: names.length > 2 ? `${names[0]} + ${names.length - 1} links` : names.join(' + '), dest: job.base, root: job.root, opts: job.opts, when: job.when, bytes: job.items.reduce((a, it) => a + Math.max(0, S.files[it.i].size), 0), files: job.items.length, status: 'running' });

  S.run = {
    group: 'dd' + Date.now(), queue, paths, active: new Map(), retry: [], attempts: {}, busy: false, stop: false, started: Date.now(),
    total: job.items.reduce((a, it) => a + (['conflict', 'error'].includes(S.files[it.i].st) ? 0 : Math.max(0, S.files[it.i].size)), 0), speed: 0,
  };
  $('prog').classList.add('show');
  $('pNote').classList.add('hide');
  $('pTitle').textContent = job.base;
  setPhase('running');
  paintProgress();
  loop();
}

async function launch(k) {
  const R = S.run, job = S.job, it = job.items[k], f = S.files[it.i], link = job.links[f.l];
  // cada tentativa de cada arquivo tem o seu grupo de estatísticas: progresso e velocidade exatos por arquivo
  const group = `${R.group}_${k}_${R.attempts[k] || 0}`;
  const common = { _async: true, _group: group, _config: { IgnoreExisting: true } };
  const baseFwd = job.base.replace(/\\/g, '/');
  // garantia extra contra sobrescrita: confere de novo no momento de começar
  const [now] = await invoke('stat_files', { paths: [R.paths[k]] });
  if (now !== -1) { f.st = now === f.size ? 'exists' : 'conflict'; paintRow(it.i); return; }
  try {
    const r = link.kind === 'file'
      ? await rc('backend/command', { command: 'copyid', fs: `gdrive${link.rk ? ',resource_key=' + link.rk : ''}:`, arg: [link.id, baseFwd + '/' + it.dst], ...common })
      : await rc('operations/copyfile', { srcFs: srcFs(link), srcRemote: f.src, dstFs: baseFwd, dstRemote: it.dst, ...common });
    R.active.set(k, { jobid: r.jobid, group });
    f.st = 'active'; f.bytes = 0; f.speed = 0;
  } catch (e) {
    failed(k, String(e));
  }
  paintRow(it.i);
}
function failed(k, err) {
  const R = S.run, f = S.files[S.job.items[k].i];
  R.attempts[k] = (R.attempts[k] || 0) + 1;
  f.err = err; f.bytes = 0; f.speed = 0;
  if (R.attempts[k] < MAX_TENTATIVAS && !/cannotDownloadAbusiveFile|notFound/i.test(err)) {
    f.st = 'retry';
    R.retry.push({ k, at: Date.now() + Math.min(60, 5 * 2 ** (R.attempts[k] - 1)) * 1000 });
  } else {
    f.st = 'error';
  }
}

async function tick() {
  const R = S.run, job = S.job;
  let speed = 0;
  for (const [k, a] of [...R.active]) {
    const f = S.files[job.items[k].i];
    const stats = await rc('core/stats', { group: a.group }, 20).catch(() => null);
    if (stats) {
      // a velocidade que o rclone informa sai errada nos arquivos grandes (baixados em várias partes ao mesmo tempo):
      // calculamos pela quantidade de bytes que chegou desde a última leitura, suavizada
      const b = stats.bytes || 0, t = Date.now();
      if (a.t && b >= a.b) {
        const inst = ((b - a.b) * 1000) / Math.max(1, t - a.t);
        a.v = a.v == null ? inst : a.v * 0.8 + inst * 0.2;
      } else if (a.t && b < a.b) {
        a.v = 0; // o rclone recomeçou o arquivo do zero
      }
      // leituras com mais de 10 s de intervalo = o download estava pausado: o relógio de "parado" recomeça
      if (!a.moved || b > a.b || t - a.t > 10000) a.moved = t;
      a.b = b; a.t = t;
      f.bytes = b; f.speed = a.v || 0; speed += f.speed;
      // o Google às vezes segura a conexão aberta sem mandar nada e o rclone fica esperando para sempre:
      // depois de 3 min sem avançar, interrompe e tenta o arquivo de novo
      if (!a.stalled && t - a.moved > PARADO_MS) {
        a.stalled = t;
        await rc('job/stop', { jobid: a.jobid }, 10).catch(() => {});
      }
    }
    const st = await rc('job/status', { jobid: a.jobid }, 20).catch((e) => ({ finished: true, success: false, error: String(e) }));
    if (!st.finished) {
      // às vezes o rclone nem consegue interromper a conexão presa: aí reiniciamos o rclone inteiro
      const since = a.stalled || a.restart;
      if (since && Date.now() - since > 30000) return restartRclone();
      continue;
    }
    R.active.delete(k);
    if (R.stop) { f.st = 'queued'; f.bytes = 0; continue; }
    if (a.restart) {
      // recomeçar a pedido: só o temporário .partial deste arquivo, e ele volta para a frente da fila
      await invoke('clean_partials', { files: [R.paths[k]] }).catch(() => 0);
      f.st = 'queued'; f.bytes = 0; f.speed = 0;
      R.queue.unshift(k);
      continue;
    }
    if (a.stalled) {
      // só o temporário .partial deste arquivo; o arquivo final nunca chegou a existir
      await invoke('clean_partials', { files: [R.paths[k]] }).catch(() => 0);
      failed(k, 'o download ficou parado por 3 minutos');
      continue;
    }
    if (st.success) {
      const [sz] = await invoke('stat_files', { paths: [R.paths[k]] });
      if (sz >= 0 && (sz === f.size || f.size < 0)) { f.st = 'done'; f.bytes = Math.max(0, f.size); f.speed = 0; R.dirty = true; sendToEnc(f); }
      else failed(k, sz === -1 ? 'o arquivo não apareceu no destino' : 'tamanho final diferente do Drive');
    } else {
      failed(k, st.error || 'falhou');
    }
  }
  R.speed = speed;
  if (R.stop) return;
  // novas tentativas e próximos da fila
  const nowT = Date.now();
  R.retry = R.retry.filter((r) => { if (r.at <= nowT) { R.queue.unshift(r.k); return false; } return true; });
  while (R.active.size < job.opts.transfers && R.queue.length) await launch(R.queue.shift());
}

// Reinicia o rclone quando uma transferência presa não obedece ao pedido de parar. Isso derruba todas as
// transferências em andamento: a presa conta como uma tentativa com falha, as outras voltam para o começo da fila.
async function restartRclone() {
  const R = S.run, job = S.job, ks = [...R.active.keys()];
  await invoke('rcd_start').catch((e) => console.error(e));
  // os arquivos finais nunca chegaram a existir: só os temporários .partial dessas transferências
  await invoke('clean_partials', { files: ks.map((k) => R.paths[k]) }).catch(() => 0);
  for (const k of ks) {
    const a = R.active.get(k), f = S.files[job.items[k].i];
    R.active.delete(k);
    if (a.stalled) failed(k, 'o download ficou parado por 3 minutos');
    else { f.st = 'queued'; f.bytes = 0; f.speed = 0; R.queue.unshift(k); }
    paintRow(job.items[k].i);
  }
}

/** Recomeça um vídeo do zero: interrompe se estiver baixando, apaga só o .partial dele e põe na frente da fila. */
async function restartFile(i) {
  const job = S.job, R = S.run, f = S.files[i];
  if (!job || !canRestart(f)) return;
  const k = job.items.findIndex((it) => it.i === i);
  if (k < 0) return;
  if (!R) return startDownload(true, i); // download já terminou com erro: baixa só este
  R.attempts[k] = 0;
  R.retry = R.retry.filter((r) => r.k !== k);
  R.queue = R.queue.filter((q) => q !== k);
  f.err = '';
  const a = R.active.get(k);
  if (a) {
    if (S.phase === 'paused') return toast('Continue o download para recomeçar este vídeo');
    if (a.restart) return;
    a.restart = Date.now(); // o tick termina o serviço quando o rclone confirmar que parou
    f.speed = 0;
    await rc('job/stop', { jobid: a.jobid }, 10).catch(() => {});
  } else {
    f.st = 'queued'; f.bytes = 0; f.speed = 0;
    R.queue.unshift(k);
  }
  paintRow(i);
  toast(`Recomeçando ${fileName(f)}`);
}

async function loop() {
  const R = S.run;
  while (S.run === R && !R.stop) {
    if (S.phase === 'running') {
      R.busy = true;
      try { await tick(); } catch (e) { console.error(e); }
      R.busy = false;
      if (R.stop) return;
      if (R.dirty) { R.dirty = false; renderTree(); }
      paintProgress();
      if (!R.active.size && !R.queue.length && !R.retry.length) return finish();
    }
    await sleep(1000);
  }
}

function paintProgress() {
  const R = S.run, job = S.job;
  let got = 0, okN = 0, n = 0;
  job.items.forEach((it) => {
    const f = S.files[it.i];
    if (f.st !== 'conflict') n++;
    if (isDone(f)) { got += Math.max(0, f.size); okN++; }
    else if (f.st === 'active') got += Math.min(f.bytes || 0, Math.max(0, f.size));
    paintRow(it.i);
  });
  const p = R.total > 0 ? Math.min(1, got / R.total) : okN / Math.max(1, n);
  $('pPct').textContent = Math.floor(p * 100);
  $('pBar').style.setProperty('--p', p.toFixed(4));
  const live = S.phase === 'running' && R.active.size;
  $('pSpeed').textContent = live ? fmtSize(R.speed) + '/s' : '—';
  // com a conexão parada a conta dá milhões de horas: abaixo de 50 KB/s ou acima de 4 dias, não mostra
  const eta = live && R.speed > 50 * 1024 ? (R.total - got) / R.speed : -1;
  $('pEta').textContent = eta >= 0 && eta < 4 * 86400 ? fmtTime(eta) : live ? 'aguardando o Drive…' : '—';
  $('pBytes').textContent = `${fmtSize(got)} / ${fmtSize(R.total)}`;
  $('pFiles').textContent = `${okN} de ${n}`;
  $('pEtaK').textContent = 'Tempo restante';
  const waiting = R.retry.length;
  if (waiting && S.phase === 'running') {
    $('pNote').className = 'note';
    $('pNote').textContent = `${plural(waiting, 'arquivo', 'arquivos')} com falha de conexão, tentando de novo sozinho…`;
  } else if (S.phase === 'running') $('pNote').classList.add('hide');
}

async function finish() {
  const job = S.job, R = S.run;
  const count = (st) => job.items.filter((it) => S.files[it.i].st === st).length;
  const done = count('done'), exists = count('exists'), conflict = count('conflict'), errors = count('error');
  job.state = errors ? 'error' : 'done';
  await invoke('write_json', { name: 'job', value: job });
  const h = S.history.find((x) => x.id === job.id);
  if (h) { h.status = job.state; await invoke('write_json', { name: 'history', value: S.history }); }
  S.run = null;
  const parts = [plural(done, 'baixado', 'baixados')];
  if (exists) parts.push(`${exists} já ${exists === 1 ? 'estava' : 'estavam'} na pasta`);
  if (conflict) parts.push(`${conflict} com tamanho diferente (não ${conflict === 1 ? 'tocado' : 'tocados'})`);
  if (errors) parts.push(`${errors} com erro`);
  const note = $('pNote');
  note.className = 'note' + (errors ? ' err' : '') + (!conflict && !errors ? ' hide' : '');
  if (errors) {
    const first = job.items.map((it) => S.files[it.i]).find((f) => f.st === 'error');
    note.textContent = `${plural(errors, 'arquivo não baixou', 'arquivos não baixaram')}. ${explain(first.err)} Clique em “Tentar de novo” para continuar de onde parou.`;
  } else if (conflict) {
    note.textContent = `${conflict === 1 ? '1 arquivo já existia com tamanho diferente e ficou como estava' : conflict + ' arquivos já existiam com tamanho diferente e ficaram como estavam'} (em amarelo na lista).`;
  }
  setPhase(errors ? 'error' : 'done');
  $('pTitle').textContent = (errors ? 'Terminou com erros · ' : 'Concluído · ') + parts.join(' · ');
  $('pSpeed').textContent = '—';
  $('pEtaK').textContent = 'Tempo total';
  $('pEta').textContent = fmtTime((Date.now() - R.started) / 1000);
  renderTree();
  refreshFree();
  if (!errors) clearSession(); // com erro a lista fica guardada para tentar de novo depois
  invoke('notify', { title: errors ? 'MecDrive: terminou com erros' : 'MecDrive: download concluído', body: `${job.links.map((l) => l.name).join(', ')}\n${parts.join(' · ')}` });
  invoke('alerta', { color: errors || conflict ? 'red' : 'green' });
  if (S.cfg.openAfter && done) invoke('open_folder', { path: job.base });
  // cada vídeo já foi mandado ao terminar; aqui só o resumo
  if (R.encSent) toast(`${plural(R.encSent, 'vídeo foi', 'vídeos foram')} para o Mec Encoder${S.cfg.encAuto ? ' converter' : ', na fila'}`, 4000);
}
function explain(err) {
  err = String(err || '');
  if (/downloadQuotaExceeded|quota/i.test(err)) return 'O Google bloqueou por cota de download desse arquivo (muita gente baixando); costuma liberar em até 24 h.';
  if (/dial tcp|no such host|timeout|connection|EOF|network/i.test(err)) return 'A conexão caiu e não voltou a tempo.';
  return 'Motivo: ' + err.slice(0, 160);
}

async function stopJobs() {
  const R = S.run;
  if (!R) return;
  R.stop = true;
  if (S.phase === 'paused') await invoke('rcd_pause', { pause: false }).catch(() => {});
  while (R.busy) await sleep(50);
  // parar pelo rclone faz ele mesmo remover os temporários das transferências em andamento
  for (const a of R.active.values()) await rc('job/stop', { jobid: a.jobid }, 10).catch(() => {});
  const t0 = Date.now();
  while (R.active.size && Date.now() - t0 < 15000) {
    for (const [k, a] of [...R.active]) {
      const st = await rc('job/status', { jobid: a.jobid }, 10).catch(() => ({ finished: true }));
      if (st.finished) R.active.delete(k);
    }
    if (R.active.size) await sleep(250);
  }
}

let toggling = false;
async function togglePause() {
  const R = S.run;
  if (!R || toggling) return;
  toggling = true;
  try {
    if (S.phase === 'running') {
      setPhase('paused');
      while (R.busy) await sleep(50);
      await invoke('rcd_pause', { pause: true }).catch((e) => toast(String(e)));
      paintProgress();
    } else if (S.phase === 'paused') {
      await invoke('rcd_pause', { pause: false }).catch((e) => toast(String(e)));
      setPhase('running');
    }
  } finally { toggling = false; }
}

async function cancelDownload() {
  if (!S.run) return;
  const ok = await ask('Cancelar o download?', 'Os arquivos já baixados ficam na pasta. Os que estavam pela metade são descartados.',
    [{ label: 'Continuar baixando', value: false, bold: true }, { label: 'Cancelar download', value: true, red: true }]);
  if (!ok || !S.run) return;
  $('bCancel').disabled = $('bPause').disabled = true;
  setStatus('wait', 'Cancelando…');
  await stopJobs();
  const job = S.job;
  job.state = 'canceled';
  await invoke('write_json', { name: 'job', value: job });
  const h = S.history.find((x) => x.id === job.id);
  if (h) { h.status = 'canceled'; await invoke('write_json', { name: 'history', value: S.history }); }
  S.run = null;
  S.files.forEach((f, i) => { if (!isDone(f) && f.st !== 'conflict') f.st = ''; f.bytes = 0; paintRow(i); });
  $('prog').classList.remove('show');
  setPhase('idle');
  refreshFree();
  toast('Download cancelado');
}

function resetAll() {
  hist.undo = []; hist.redo = [];
  S.links = []; S.files = []; S.dirs = []; S.off = new Set(); S.closed = new Set(); S.pick = new Set(); S.dirRen = new Map(); S.cwd = ''; S.job = null; S.run = null;
  $('iLink').value = '';
  $('prog').classList.remove('show');
  showEmpty(EMPTY_T, EMPTY_P);
  S.dest.custom = '';
  setPhase('idle');
  renderDest();
  saveSession();
}

/* ---------------- sessão: o que está na tela volta igual se o app fechar ---------------- */
let sessT = 0, sessReady = false; // só grava depois de ler a sessão anterior, senão a tela vazia da abertura apagaria ela
/** Grava (com um pequeno atraso, para juntar várias mudanças) tudo o que está na tela em session.json. */
function saveSession() {
  if (!sessReady) return;
  clearTimeout(sessT);
  sessT = setTimeout(() => {
    const value = !S.links.length ? null : {
      v: 2, links: S.links, dirs: S.dirs, link: $('iLink').value,
      files: S.files.map((f) => ({ l: f.l, src: f.src, size: f.size, rn: f.rn, id: f.id, preset: f.preset, sent: f.sent, vl: f.vl, vdir: f.vdir, ...(isDone(f) && f.path ? { st: f.st, path: f.path } : {}) })),
      off: [...S.off], closed: [...S.closed], dirRen: [...S.dirRen], cwd: S.cwd, opts: { ...S.opts }, dest: S.dest.custom,
    };
    invoke('write_json', { name: 'session', value }).catch(() => {});
  }, 400);
}
/** Download concluído sem erro: a próxima abertura começa limpa. */
function clearSession() {
  clearTimeout(sessT);
  invoke('write_json', { name: 'session', value: null }).catch(() => {});
}
/** Ao abrir sem download para retomar: volta a lista, as marcações, os nomes e as opções de antes de fechar. */
async function restoreSession() {
  const s = await invoke('read_json', { name: 'session' }).catch(() => null);
  if (!s || (s.v !== 1 && s.v !== 2) || !Array.isArray(s.links) || !s.links.length) return;
  S.links = s.links;
  S.dirs = s.dirs || [];
  S.files = (s.files || []).map((f) => ({ ...f }));
  S.off = new Set(s.off || []);
  S.closed = new Set(s.closed || []);
  S.pick = new Set();
  S.dirRen = new Map(s.dirRen || []);
  S.cwd = s.cwd || '';
  // até a 1.2.2 "manter a pasta raiz" vinha desligado sem ninguém escolher: a lista antiga volta com ele ligado
  if (s.opts) applyOpts({ ...s.opts, transfers: S.opts.transfers, ...(s.v === 1 ? { keepRoot: true } : {}) });
  if (s.dest) S.dest.custom = s.dest;
  $('iLink').value = s.link || '';
  renderDest();
  renderTree();
  refreshPreview();
  toast('A lista de antes de fechar voltou', 3000);
  setTimeout(fixLinkNames, 3000);
}

/** Ao abrir: se o app fechou no meio de um download, continua de onde parou. */
async function restoreJob() {
  const job = await invoke('read_json', { name: 'job' });
  if (!job || job.v !== 2 || !job.items || (job.state !== 'running' && job.state !== 'error')) return false;
  S.job = job;
  S.links = job.links;
  S.dirs = job.dirs || [];
  S.files = job.all.map((f) => ({ ...f }));
  S.dirRen = new Map(job.dirRen || []);
  S.off = new Set(job.off || []);
  applyOpts(job.opts);
  S.dest.custom = job.root;
  renderDest();
  renderTree();
  refreshPreview();
  if (!S.info.hasToken) return true;
  toast('Continuando o download de onde parou…', 4000);
  await startDownload(true);
  return true;
}

/* ---------------- atualização ---------------- */
async function checkUpdate(manual) {
  try {
    const u = await invoke('check_update');
    S.update = u;
    $('bUpdate').classList.toggle('hide', !u.newer);
    if (u.newer && !updating && !updReady) $('updTxt').textContent = `Atualizar para ${verTxt(u.latest)}`;
    if (manual) { if (u.newer) { if (!updReady) runUpdate(); } else toast(u.latest ? 'Você já está na versão mais recente' : 'Ainda não há versões publicadas no GitHub'); }
  } catch (e) {
    if (manual) toast('Não consegui consultar o GitHub: ' + e, 4000);
  }
}

/** Atualização em dois cliques: o 1º baixa na hora (barra no próprio botão), o 2º fecha, instala e abre de novo. */
let updating = false, updReady = false;
const verTxt = (v) => String(v || '').replace(/^v/i, '');
function updBar(pct) { $('bUpdate').style.setProperty('--p', pct + '%'); }
async function runUpdate() {
  if (!S.update?.newer) return;
  if (updReady) return applyUpdate();
  if (updating) return;
  updating = true;
  const b = $('bUpdate'), txt = $('updTxt');
  b.classList.add('dl');
  b.disabled = true;
  updBar(0);
  txt.textContent = 'Baixando 0%';
  const un = await window.__TAURI__.event.listen('upd-progress', (e) => {
    const { done, total } = e.payload || {};
    if (!total) return;
    const pct = Math.min(100, Math.floor((done / total) * 100));
    updBar(pct);
    txt.textContent = `Baixando ${pct}%`;
  });
  try {
    await invoke('update_download');
    updReady = true;
    b.classList.remove('dl');
    b.classList.add('ready');
    b.title = 'Fecha, instala e abre o MecDrive de novo';
    txt.textContent = 'Reiniciar e atualizar';
  } catch (e) {
    toast('Não deu para baixar a atualização: ' + e, 6000);
    b.classList.remove('dl');
    txt.textContent = `Atualizar para ${verTxt(S.update.latest)}`;
  } finally {
    b.disabled = false;
    updating = false;
    un();
  }
}
async function applyUpdate() {
  if (S.run) {
    const ok = await ask('Reiniciar com download em andamento?', 'O MecDrive fecha, instala e abre de novo sozinho, e o download continua de onde parou.',
      [{ label: 'Depois', value: false }, { label: 'Reiniciar', value: true, bold: true }]);
    if (!ok) return;
    await stopJobs(); // job.state continua "running": é isso que faz retomar depois de abrir
  } else saveSession();
  $('updTxt').textContent = 'Reiniciando…';
  $('bUpdate').disabled = true;
  await new Promise((r) => setTimeout(r, 500)); // deixa a sessão terminar de gravar
  try { await invoke('update_install'); } catch (e) {
    toast('Não deu para instalar: ' + e, 6000);
    $('bUpdate').disabled = false;
    $('updTxt').textContent = 'Reiniciar e atualizar';
  }
}

/* ---------------- folhas e janela ---------------- */
function openSheet(id) { $(id).classList.add('open'); document.body.classList.add('sheet-on'); }
function closeSheets() { document.querySelectorAll('.sheet').forEach((s) => s.classList.remove('open')); document.body.classList.remove('sheet-on'); }

async function closeApp() {
  if (S.run) {
    const ok = await ask('Fechar com download em andamento?', 'Ao abrir o MecDrive de novo ele continua de onde parou: o que já baixou é pulado e os arquivos que estavam pela metade recomeçam.',
      [{ label: 'Voltar', value: false }, { label: 'Fechar', value: true, bold: true }]);
    if (!ok) return;
    await stopJobs(); // job.state continua "running": é isso que faz retomar na próxima abertura
  }
  win.destroy();
}

async function init() {
  $('bClose').onclick = closeApp;
  $('bMin').onclick = () => win.minimize();
  $('bMax').onclick = () => win.toggleMaximize();
  win.onCloseRequested((e) => { if (S.run) { e.preventDefault(); closeApp(); } });
  // menu suspenso no nome do app
  const menu = $('menu'), bMenu = $('bMenu');
  const setMenu = (open) => { menu.classList.toggle('open', open); bMenu.classList.toggle('open', open); };
  bMenu.onclick = (e) => { e.stopPropagation(); setMenu(!menu.classList.contains('open')); };
  document.addEventListener('click', () => setMenu(false));
  $('mCheck').onclick = () => checkUpdate(true);
  $('bHistory').onclick = () => { renderHistory(); openSheet('shHistory'); };
  $('bSettings').onclick = () => openSheet('shSettings');
  $('bAbout').onclick = () => openSheet('shAbout');
  $('bRepo').onclick = () => invoke('open_url', { url: REPO_URL }).catch((e) => toast(String(e)));
  $('repoTxt').value = REPO_URL.replace('https://', '');
  $('backdrop').onclick = closeSheets;
  document.querySelectorAll('[data-close]').forEach((b) => (b.onclick = closeSheets));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSheets(); setMenu(false); } });
  document.addEventListener('contextmenu', (e) => { if (e.target.tagName !== 'INPUT') e.preventDefault(); });

  $('bLogin').onclick = login;
  $('bLoginCancel').onclick = () => invoke('google_login_cancel');
  $('bAcc').onclick = async () => {
    closeSheets();
    if (S.info.hasToken) {
      if (S.run) return toast('Termine ou cancele o download antes');
      const ok = await ask('Sair da conta Google?', 'O token guardado na pasta do app é apagado. Para baixar de novo será preciso entrar outra vez.',
        [{ label: 'Voltar', value: false, bold: true }, { label: 'Sair', value: true, red: true }]);
      if (!ok) return;
      await invoke('google_logout');
      await connect();
    } else login();
  };
  $('bAppDir').onclick = () => invoke('open_folder', { path: S.info.root });
  $('bCheck').onclick = () => checkUpdate(true);
  $('bUpdate').onclick = runUpdate;

  $('bRead').onclick = () => addLinks($('iLink').value);
  $('iLink').addEventListener('keydown', (e) => { if (e.key === 'Enter') addLinks($('iLink').value); });
  // colar: lemos o texto inteiro da área de transferência para aceitar vários links, um por linha
  $('iLink').addEventListener('paste', (e) => {
    const text = (e.clipboardData || window.clipboardData).getData('text');
    if (!splitLinks(text).some(parseLink)) return;
    e.preventDefault();
    $('iLink').value = splitLinks(text).join('  ');
    addLinks(text);
  });
  bindPlaces();
  $('bOpenDest').onclick = () => invoke('open_folder', { path: finalBase() }).catch((e) => toast(String(e)));
  bindOpts();

  $('zOut').onclick = () => setZoom(S.cfg.zoom / 1.15);
  $('zIn').onclick = () => setZoom(S.cfg.zoom * 1.15);
  $('zLbl').ondblclick = () => setZoom(1);
  // Ctrl + roda do mouse sobre a lista: aumenta ou diminui de forma contínua
  $('tree').addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    setZoom(S.cfg.zoom * Math.exp(-e.deltaY * 0.001));
  }, { passive: false });
  // roda do mouse direto em cima do controle de tamanho, sem Ctrl
  $('zCtl').addEventListener('wheel', (e) => {
    e.preventDefault();
    setZoom(S.cfg.zoom * Math.exp(-e.deltaY * 0.001));
  }, { passive: false });
  $('vSeg').addEventListener('click', (e) => { const b = e.target.closest('[data-v]'); if (b) setView(b.dataset.v); });
  $('bClear').onclick = clearDownloaded;
  $('bClearAll').onclick = clearAll;

  $('bGo').onclick = () => startDownload(S.phase === 'error' && !!S.job);
  $('bPause').onclick = togglePause;
  $('bCancel').onclick = cancelDownload;
  $('bOpen').onclick = () => invoke('open_folder', { path: S.job ? S.job.base : finalBase() });
  $('bNew').onclick = resetAll;

  S.info = await invoke('app_info');
  const cfg = await invoke('read_json', { name: 'config' });
  if (cfg) Object.assign(S.cfg, cfg);
  // quem vem de uma versão sem locais recentes começa com a última pasta usada
  if (!S.cfg.recent && S.cfg.dest) S.cfg.recent = [S.cfg.dest];
  S.cfg.zoom = Math.max(ZMIN, Math.min(ZMAX, Number(S.cfg.zoom) || 1));
  zCur = S.cfg.zoom;
  $('tree').style.zoom = zCur;
  $('zLbl').textContent = Math.round(zCur * 100) + '%';
  $('swOpen').classList.toggle('on', !!S.cfg.openAfter);
  // a opção só aparece em quem tem um Mec Encoder que sabe enfileirar sem converter
  S.enc = await invoke('mecenc_info').catch(() => null);
  const hasEnc = !!(S.enc && S.enc.installed && S.enc.queueOnly && S.enc.presets.length);
  $('encBox').classList.toggle('hide', !hasEnc);
  if (hasEnc) {
    if (!S.enc.presets.includes(S.cfg.encPreset)) S.cfg.encPreset = S.enc.presets.includes(S.enc.defaultPreset) ? S.enc.defaultPreset : S.enc.presets[0];
    $('selEnc').innerHTML = S.enc.presets.map((n) => `<option ${n === S.cfg.encPreset ? 'selected' : ''}>${esc(n)}</option>`).join('');
    $('selEncMode').value = S.cfg.encAuto ? 'auto' : 'queue';
    paintEnc();
  }
  S.opts.transfers = S.cfg.transfers || 4;
  $('nTransfers').textContent = S.opts.transfers;
  S.history = ((await invoke('read_json', { name: 'history' })) || []).filter((h) => Array.isArray(h.links));
  renderDest();
  setPhase('idle');
  try {
    await connect();
  } catch (e) {
    setStatus('err', String(e));
  }
  if (!(await restoreJob())) await restoreSession().catch(() => {});
  sessReady = true;
  saveSession();
  checkUpdate(false);
  setInterval(() => checkUpdate(false), 6 * 3600 * 1000);
}
Object.assign(window.DD, { addLinks, startDownload, togglePause, cancelDownload, stopJobs, renderDest, resetAll, setZoom, setView, clearDownloaded });
init();
