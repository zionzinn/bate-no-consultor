// Descompressão Infinita: servidor do jogo (Render, plano grátis). Sem dependências: só Node 18+.
// Cada jogador entra com nome + PIN e tem o próprio save. Ranking e sugestões ficam no servidor.
// Os dados ficam num repositório privado do GitHub (o Render grátis não tem disco fixo),
// do mesmo jeito que o B.O.N.E. Sem as variáveis do GitHub, grava em ./dados (para testar no PC).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const VERSAO = '0.6';
const PORTA = process.env.PORT || 3000;
const GH_TOKEN = process.env.GH_TOKEN || '';
const GH_REPO = process.env.GH_REPO || '';            // ex.: zionzinn/bate-no-consultor-dados
const GH_PATH = process.env.GH_PATH || 'jogo.json';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'dados');
const ADMINS = (process.env.ADMINS || 'Zion').split(',').map(s => norm(s)).filter(Boolean);
const ADMIN_PIN = process.env.ADMIN_PIN || '';

function norm(s) { return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim(); }
function agora() { return new Date().toISOString(); }
function log(...a) { console.log('[jogo]', ...a); }

/* ---------------- dados ---------------- */
let db = { jogadores: {}, sugestoes: [], sessoes: {}, avisos: [], migracoes: {} };
let sha = null, sujo = false, gravando = false;

// No GitHub o arquivo vai comprimido (gzip): 5 a 10 vezes menor, então cada gravação gasta bem menos banda.
// Quem lê aceita os dois formatos (JSON puro de antes e gzip), então nada se perde na troca.
function desempacotar(buf) { return (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) ? zlib.gunzipSync(buf).toString('utf8') : buf.toString('utf8'); }
async function gh(metodo, extra) {
  const url = 'https://api.github.com/repos/' + GH_REPO + '/contents/' + encodeURI(GH_PATH);
  const r = await fetch(url, Object.assign({ method: metodo, headers: Object.assign({
    Authorization: 'Bearer ' + GH_TOKEN, 'User-Agent': 'bate-no-consultor', 'X-GitHub-Api-Version': '2022-11-28',
    Accept: 'application/vnd.github+json' }, (extra && extra.headers) || {}) }, extra && extra.body ? { body: extra.body } : {}));
  return r;
}
async function carregar() {
  if (GH_TOKEN && GH_REPO) {
    const r = await gh('GET');
    if (r.status === 404) { log('GitHub: arquivo ainda não existe, começando vazio.'); return; }
    if (!r.ok) throw new Error('GitHub GET ' + r.status + ' ' + (await r.text()).slice(0, 200));
    const j = await r.json(); sha = j.sha;
    let txt;
    if (j.encoding === 'base64' && j.content) txt = desempacotar(Buffer.from(j.content, 'base64'));
    else { const r2 = await gh('GET', { headers: { Accept: 'application/vnd.github.raw' } }); txt = desempacotar(Buffer.from(await r2.arrayBuffer())); }
    db = Object.assign(db, JSON.parse(txt || '{}'));
    log('dados restaurados do GitHub:', Object.keys(db.jogadores).length, 'jogadores,', db.sugestoes.length, 'sugestões.');
  } else {
    const f = path.join(DATA_DIR, GH_PATH);
    if (fs.existsSync(f)) db = Object.assign(db, JSON.parse(fs.readFileSync(f, 'utf8')));
    log('dados locais em', f, ':', Object.keys(db.jogadores).length, 'jogadores.');
  }
}
async function gravar() {
  if (!sujo || gravando) return;
  gravando = true; sujo = false;
  const lim = Date.now() - 30 * 86400000; for (const k of Object.keys(db.sessoes)) if (Date.parse(db.sessoes[k].em) < lim) delete db.sessoes[k];
  const txt = JSON.stringify(db);
  try {
    if (GH_TOKEN && GH_REPO) {
      for (let tentativa = 0; tentativa < 2; tentativa++) {
        const body = JSON.stringify({ message: 'jogo ' + agora(), content: zlib.gzipSync(Buffer.from(txt)).toString('base64'), ...(sha ? { sha } : {}) });
        const r = await gh('PUT', { body, headers: { 'Content-Type': 'application/json' } });
        if (r.ok) { sha = (await r.json()).content.sha; break; }
        if ((r.status === 409 || r.status === 422) && tentativa === 0) {
          const g = await gh('GET'); if (g.ok) sha = (await g.json()).sha; continue;
        }
        throw new Error('GitHub PUT ' + r.status + ' ' + (await r.text()).slice(0, 200));
      }
    } else {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const f = path.join(DATA_DIR, GH_PATH);
      fs.writeFileSync(f + '.tmp', txt); fs.renameSync(f + '.tmp', f);
    }
  } catch (e) { sujo = true; log('falha ao gravar:', e.message); }
  gravando = false;
}
function mudou() { sujo = true; }
setInterval(gravar, 600000);

/* ---------------- contas ---------------- */
function hashPin(pin, sal) { return crypto.scryptSync(String(pin), sal, 32).toString('hex'); }
function hashToken(t) { return crypto.createHash('sha256').update(t).digest('hex'); }
const tentativas = new Map(); // nome normalizado -> {falhas, ate}
function ehAdmin(j) { return ADMINS.includes(j.chave); }
function publico(j) { return { id: j.id, nome: j.nome, admin: ehAdmin(j), rodada: j.rodada || 0 }; }
function novaSessao(j) {
  const t = crypto.randomBytes(24).toString('hex');
  db.sessoes[hashToken(t)] = { id: j.id, em: agora() };
  const minhas = Object.entries(db.sessoes).filter(([, s]) => s.id === j.id).sort((a, b) => a[1].em.localeCompare(b[1].em));
  while (minhas.length > 8) delete db.sessoes[minhas.shift()[0]];
  mudou(); return t;
}
function quem(req) {
  const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!t) return null; const s = db.sessoes[hashToken(t)]; if (!s) return null;
  return db.jogadores[s.id] || null;
}

/* ---------------- escritório (memória, não grava) ---------------- */
const visto = new Map();      // id -> ms
const feed = [];              // {nome, txt, em}
const ultimoEvt = new Map();  // id -> ms
function online() { const agora = Date.now(); let n = 0; for (const t of visto.values()) if (agora - t < 90000) n++; return n; }

/* ---------------- http ---------------- */
let pagina = null, paginaGz = null, etagPagina = '';
function lerPagina() { const a = path.join(__dirname, 'public', 'index.html'); pagina = fs.readFileSync(fs.existsSync(a) ? a : path.join(__dirname, 'index.html')); paginaGz = zlib.gzipSync(pagina); etagPagina = '"' + crypto.createHash('sha1').update(pagina).digest('hex').slice(0, 20) + '"'; }
lerPagina();
function json(res, cod, obj) { const b = JSON.stringify(obj); res.writeHead(cod, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b); }
function corpo(req) {
  return new Promise((ok, erro) => { let n = 0; const partes = [];
    req.on('data', c => { n += c.length; if (n > 400000) { erro(new Error('grande')); req.destroy(); } else partes.push(c); });
    req.on('end', () => { try { ok(partes.length ? JSON.parse(Buffer.concat(partes).toString('utf8')) : {}); } catch (e) { erro(e); } });
    req.on('error', erro); });
}

const rotas = {
  'GET /api/ping': async () => [200, { ok: true, versao: VERSAO }],

  'POST /api/entrar': async (req, b) => {
    const nome = String(b.nome || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    const pin = String(b.pin || '').trim(); const chave = norm(nome);
    if (nome.length < 2) return [400, { erro: 'Escreva seu nome (pelo menos 2 letras).' }];
    if (!/^\d{4,6}$/.test(pin)) return [400, { erro: 'O PIN tem que ter de 4 a 6 números.' }];
    const t = tentativas.get(chave);
    if (t && t.ate > Date.now()) return [429, { erro: 'Muitas tentativas erradas. Espere uns minutos.' }];
    let j = Object.values(db.jogadores).find(x => x.chave === chave);
    const admin = ADMINS.includes(chave);
    if (admin && ADMIN_PIN && pin !== ADMIN_PIN) { j = null; }
    else if (!j) {
      const id = crypto.randomBytes(8).toString('hex'), sal = crypto.randomBytes(12).toString('hex');
      j = db.jogadores[id] = { id, nome, chave, sal, pin: hashPin(pin, sal), criado: agora(), estado: null, total: 0, nivel: 1, cobrados: 0, em: null };
      mudou(); log('jogador novo:', nome);
      return [200, { token: novaSessao(j), eu: publico(j), estado: null, novo: true }];
    } else if (!j.pin) { // o Zion zerou o PIN: o próximo vira o novo
      j.sal = crypto.randomBytes(12).toString('hex'); j.pin = hashPin(pin, j.sal); mudou();
    } else if (hashPin(pin, j.sal) !== j.pin && !(admin && ADMIN_PIN)) { j = null; }
    if (!j) {
      const f = (t && t.ate <= Date.now() ? 0 : (t ? t.falhas : 0)) + 1;
      tentativas.set(chave, { falhas: f, ate: f >= 5 ? Date.now() + 10 * 60000 : 0 });
      return [401, { erro: 'Esse nome já está em uso e o PIN não confere. Se for você, confira o PIN; se esqueceu, peça ao Zion pra zerar.' }];
    }
    tentativas.delete(chave);
    return [200, { token: novaSessao(j), eu: publico(j), estado: j.estado, novo: false }];
  },

  'GET /api/eu': async (req) => { const j = quem(req); if (!j) return [401, { erro: 'sessão' }]; return [200, { eu: publico(j), estado: j.estado }]; },

  'POST /api/sair': async (req) => {
    const h = req.headers.authorization || ''; const t = h.startsWith('Bearer ') ? h.slice(7) : '';
    if (t && db.sessoes[hashToken(t)]) { delete db.sessoes[hashToken(t)]; mudou(); } return [200, { ok: true }];
  },

  'POST /api/salvar': async (req, b) => {
    const j = quem(req); if (!j) return [401, { erro: 'sessão' }];
    const e = b.estado; if (!e || typeof e !== 'object' || !e.v) return [400, { erro: 'estado' }];
    if ((+e.rodada || 0) !== (j.rodada || 0)) return [409, { erro: 'zerado', zerado: true, rodada: j.rodada || 0 }];
    if (j.estado && e.t && j.estado.t && e.t < j.estado.t - 1000 && !b.forcar) return [409, { erro: 'antigo', estado: j.estado }];
    j.temporada = +(b.temporada || e.temporada) || 1; j.estado = e; j.total = Math.floor(+e.total || 0); j.nivel = +e.maxLvl || 1; j.cobrados = (e.st && +e.st.cobrados) || 0; j.em = agora();
    mudou(); return [200, { ok: true }];
  },

  'GET /api/escritorio': async (req) => {
    const eu = quem(req); if (eu) visto.set(eu.id, Date.now());
    const tmp = +(new URL(req.url, 'http://x').searchParams.get('temporada')) || 1;
    const todos = Object.values(db.jogadores).filter(j => j.total > 0 && (j.temporada || 1) === tmp).sort((a, b) => b.total - a.total);
    const top = todos.slice(0, 5).map((j, i) => ({ pos: i + 1, nome: j.nome, total: j.total, nivel: j.nivel, eu: !!(eu && eu.id === j.id) }));
    let minha = null; if (eu) { const i = todos.findIndex(j => j.id === eu.id); if (i >= 5) minha = { pos: i + 1, nome: eu.nome, total: eu.total, nivel: eu.nivel, eu: true }; }
    return [200, { top, minha, online: online(), feed: feed.slice(-12).reverse() }];
  },
  'POST /api/evento': async (req, b) => {
    const j = quem(req); if (!j) return [401, { erro: 'sessão' }];
    const t = Date.now(); if (t - (ultimoEvt.get(j.id) || 0) < 4000) return [200, { ok: false }];
    ultimoEvt.set(j.id, t); visto.set(j.id, t);
    const txt = String(b.txt || '').replace(/\s+/g, ' ').trim().slice(0, 80); if (!txt) return [400, { erro: 'vazio' }];
    feed.push({ nome: j.nome, txt, em: new Date(t).toISOString() }); while (feed.length > 40) feed.shift();
    return [200, { ok: true }];
  },
  'GET /api/ranking': async (req) => {
    const eu = quem(req);
    const tmp = +(new URL(req.url, 'http://x').searchParams.get('temporada')) || 1;
    const l = Object.values(db.jogadores).filter(j => j.total > 0 && (j.temporada || 1) === tmp).sort((a, b) => b.total - a.total).slice(0, 50)
      .map(j => ({ nome: j.nome, total: j.total, nivel: j.nivel, eu: !!(eu && eu.id === j.id) }));
    return [200, { lista: l }];
  },

  'POST /api/sugestao': async (req, b) => {
    const j = quem(req); if (!j) return [401, { erro: 'sessão' }];
    const texto = String(b.texto || '').trim().slice(0, 1500); if (!texto) return [400, { erro: 'Escreva a sugestão primeiro.' }];
    const hoje = db.sugestoes.filter(s => s.de === j.id && Date.now() - Date.parse(s.em) < 86400000).length;
    if (hoje >= 30) return [429, { erro: 'Limite de 30 sugestões por dia. Manda o resto amanhã.' }];
    db.sugestoes.push({ id: crypto.randomBytes(6).toString('hex'), de: j.id, nome: j.nome, texto, em: agora(), lida: false });
    mudou(); log('sugestão nova de', j.nome); return [200, { ok: true }];
  },

  'GET /api/minhas-sugestoes': async (req) => {
    const j = quem(req); if (!j) return [401, { erro: 'sessão' }];
    return [200, { lista: db.sugestoes.filter(s => s.de === j.id).map(s => ({ texto: s.texto, em: s.em })) }];
  },

  'GET /api/admin/sugestoes': async (req) => {
    const j = quem(req); if (!j || !ehAdmin(j)) return [403, { erro: 'só o Zion' }];
    return [200, { lista: db.sugestoes.slice().reverse().map(s => ({ id: s.id, nome: s.nome, texto: s.texto, em: s.em, lida: s.lida })) }];
  },
  'POST /api/admin/lidas': async (req, b) => {
    const j = quem(req); if (!j || !ehAdmin(j)) return [403, { erro: 'só o Zion' }];
    const ids = Array.isArray(b.ids) ? b.ids : null; db.sugestoes.forEach(s => { if (!ids || ids.includes(s.id)) s.lida = true; });
    mudou(); return [200, { ok: true }];
  },
  'GET /api/admin/jogadores': async (req) => {
    const j = quem(req); if (!j || !ehAdmin(j)) return [403, { erro: 'só o Zion' }];
    return [200, { lista: Object.values(db.jogadores).sort((a, b) => a.nome.localeCompare(b.nome)).map(x => { const st = (x.estado && x.estado.st) || {}; const tempo = +st.tempo || 0, taps = +st.taps || 0;
      const media = tempo > 0 ? taps / tempo : 0, pico = +st.picoTps || 0;
      return { id: x.id, nome: x.nome, nivel: x.nivel, total: x.total, em: x.em, criado: x.criado, semPin: !x.pin,
        taps, tempoMin: Math.round(tempo / 60), media: Math.round(media * 100) / 100, pico, combo: +st.maxCombo || 0, tapsTec: +st.tapsTec || 0,
        suspeito: pico > 14 || media >= 5 }; }) }];
  },
  'GET /api/admin/estatisticas': async (req) => {
    const j = quem(req); if (!j || !ehAdmin(j)) return [403, { erro: 'só o Zion' }];
    const porCons = {}, maxSel = {}, quemMais = {}; let tapas = 0, jogadores = 0;
    for (const x of Object.values(db.jogadores)) {
      const st = (x.estado && x.estado.st) || {}; if (!x.estado) continue; jogadores++; tapas += +st.taps || 0;
      for (const [n, v] of Object.entries(st.porCons || {})) { porCons[n] = (porCons[n] || 0) + (+v || 0);
        if (!quemMais[n] || v > quemMais[n].v) quemMais[n] = { nome: x.nome, v: +v || 0 }; }
      for (const [n, v] of Object.entries(st.maxSel || {})) maxSel[n] = (maxSel[n] || 0) + (+v || 0);
    }
    return [200, { porCons, maxSel, quemMais, tapas, jogadores }];
  },
  'GET /api/avisos': async (req) => {
    const j = quem(req); if (!j) return [401, { erro: 'sessão' }];
    return [200, { lista: (db.avisos || []).filter(a => !a.para || a.para.includes(j.id)).map(a => ({ id: a.id, titulo: a.titulo, texto: a.texto, em: a.em })) }];
  },
  'POST /api/admin/aviso': async (req, b) => {
    const j = quem(req); if (!j || !ehAdmin(j)) return [403, { erro: 'só o Zion' }];
    const texto = String(b.texto || '').trim().slice(0, 1500); if (!texto) return [400, { erro: 'Escreva o aviso.' }];
    const para = Array.isArray(b.para) && b.para.length ? b.para.filter(id => db.jogadores[id]) : null;
    db.avisos.push({ id: crypto.randomBytes(6).toString('hex'), titulo: String(b.titulo || 'Aviso do Zion').slice(0, 80), texto, para, em: agora() });
    mudou(); return [200, { ok: true }];
  },
  'POST /api/admin/zerar-progresso': async (req, b) => {
    const j = quem(req); if (!j || !ehAdmin(j)) return [403, { erro: 'só o Zion' }];
    const alvo = db.jogadores[b.id]; if (!alvo) return [404, { erro: 'não achei' }];
    zerarProgresso(alvo); log('progresso zerado:', alvo.nome); return [200, { ok: true }];
  },
  'POST /api/admin/zerar-pin': async (req, b) => {
    const j = quem(req); if (!j || !ehAdmin(j)) return [403, { erro: 'só o Zion' }];
    const alvo = db.jogadores[b.id]; if (!alvo) return [404, { erro: 'não achei' }];
    alvo.pin = null; Object.keys(db.sessoes).forEach(k => { if (db.sessoes[k].id === alvo.id) delete db.sessoes[k]; });
    mudou(); log('PIN zerado:', alvo.nome); return [200, { ok: true }];
  },
};

const servidor = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x'); const chave = req.method + ' ' + u.pathname;
    if (rotas[chave]) {
      const b = req.method === 'POST' ? await corpo(req) : {};
      const [cod, obj] = await rotas[chave](req, b); return json(res, cod, obj);
    }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
      if (req.headers['if-none-match'] === etagPagina) { res.writeHead(304, { ETag: etagPagina, 'Cache-Control': 'no-cache' }); return res.end(); }
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ETag: etagPagina, Vary: 'Accept-Encoding', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
      return res.end(gz ? paginaGz : pagina);
    }
    json(res, 404, { erro: 'não existe' });
  } catch (e) { log('erro:', e.message); json(res, 500, { erro: 'erro no servidor' }); }
});

async function desligar() { log('desligando, gravando antes...'); await gravar(); process.exit(0); }
process.on('SIGTERM', desligar); process.on('SIGINT', desligar);

function migrar() {
  db.avisos = db.avisos || []; db.migracoes = db.migracoes || {};
  if (!db.migracoes.v06) {
    Object.values(db.jogadores).filter(j => /^francis\b/.test(j.chave)).forEach(fr => { zerarProgresso(fr); log('migração v0.6: conta zerada', fr.nome); });
    const para = nomes => Object.values(db.jogadores).filter(j => nomes.some(n => j.chave.includes(n))).map(j => j.id);
    db.avisos.push({ id: 'v06-todos', titulo: 'Aviso do Zion', para: null, em: agora(),
      texto: 'Achou um BUG? Avise. Quem abusar de bug vira alvo pra apanhar também.\n\nA conta do Francis foi zerada por abusar do bug do espaço, e hoje ele vai ser usado de exemplo: tem placa dele na parede e ele aparece no escritório pra apanhar.\n\nE os consultores ficaram mais fortes: mais vida e loja mais cara.' });
    const alvo = para(['novinha', 'sheldon']);
    if (alvo.length) db.avisos.push({ id: 'v06-exemplo', titulo: 'Recado pra você', para: alvo, em: agora(),
      texto: 'O Francis foi usado de exemplo pelo abuso do bug do espaço. Fica o recado: achou bug, avisa.' });
    db.migracoes.v06 = agora(); mudou(); gravar();
  }
}
function zerarProgresso(j) { j.estado = null; j.total = 0; j.nivel = 1; j.cobrados = 0; j.rodada = (j.rodada || 0) + 1; j.zeradoEm = agora(); mudou(); }

const REDIRECT = (process.env.REDIRECT_TO || '').replace(/\/+$/, '');
if (REDIRECT) {
  // modo endereço antigo: só manda pro endereço novo e não toca nos dados
  http.createServer((q, r) => { r.writeHead(301, { Location: REDIRECT + q.url, 'Cache-Control': 'no-store' }); r.end(); }).listen(PORTA, () => log('redirecionando tudo para', REDIRECT));
} else carregar().then(() => { migrar(); }).then(() => servidor.listen(PORTA, () => log('v' + VERSAO, 'no ar na porta', PORTA, GH_REPO ? '(dados no GitHub ' + GH_REPO + ')' : '(dados locais)')))
  .catch(e => { log('NÃO consegui carregar os dados:', e.message); log('Não vou subir vazio pra não apagar o que existe. Confira GH_TOKEN e GH_REPO no Render.'); process.exit(1); });
