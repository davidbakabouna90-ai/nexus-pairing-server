const express = require('express');
const cors = require('cors');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const https = require('https');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  downloadContentFromMessage
} = require('@whiskeysockets/baileys');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const VERSION = '2.7.1';
const PREFIX = '.';
const DEFAULT_BOT_NAME = 'GG Nexus Bot';
const DEFAULT_OWNER_NAME = '[GG] Nexus';
const MASTER_PHONE = String(process.env.MASTER_OWNER_PHONE || '242057963493').replace(/[^0-9]/g, '');
const AUTH_BASE = process.env.SESSIONS_DIR || path.join(__dirname, 'sessions');
const DB_FILE = path.join(AUTH_BASE, 'nexus_registry.json');
const GROQ_API_KEY = (process.env.GROQ_API_KEY || '').trim();
const GROQ_MODEL = (process.env.GROQ_MODEL || 'openai/gpt-oss-20b').trim();
const startTime = Date.now();
if (!fs.existsSync(AUTH_BASE)) fs.mkdirSync(AUTH_BASE, { recursive: true });

const sessions = new Map();
const warnsMap = new Map();
const mutedMap = new Map();
const groupCfg = new Map();
const spamTrack = new Map();
const pendingTasks = new Map();
const tournaments = new Map();
const aiCooldown = new Map();
const chatMemory = new Map();
const personaMap = new Map();
const msgCache = new Map();
const dmAiOff = new Set();

const registry = new Map();
const phoneToId = new Map();
const ALL_FEATURES = ['tout', 'ia', 'pinterest', 'antidelete', 'vip', 'supreme'];

function fmtId(n) { return String(n).padStart(2, '0'); }
function cleanPhone(r) { return String(r || '').replace(/[^0-9]/g, ''); }
function jidToNum(j) { return String(j || '').split('@')[0].split(':')[0]; }
function sameJid(a, b) { return jidToNum(a) === jidToNum(b); }

function saveRegistry() {
  try { fs.writeFileSync(DB_FILE, JSON.stringify({ list: [...registry.values()] }, null, 2)); } catch {}
}

function loadRegistry() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      for (const c of (raw?.list || [])) {
        if (c && c.id && c.phone) {
          const p = cleanPhone(c.phone);
          registry.set(c.id, {
            id: c.id, phone: p,
            botName: String(c.botName || DEFAULT_BOT_NAME).slice(0, 40),
            ownerName: String(c.ownerName || DEFAULT_OWNER_NAME).slice(0, 40),
            expiresAt: Number(c.expiresAt) || 0,
            features: Array.isArray(c.features) ? c.features : [],
            createdAt: Number(c.createdAt) || Date.now()
          });
          phoneToId.set(p, c.id);
        }
      }
    }
  } catch {}
  if (MASTER_PHONE && !phoneToId.has(MASTER_PHONE)) {
    registry.set('01', {
      id: '01', phone: MASTER_PHONE, botName: DEFAULT_BOT_NAME, ownerName: DEFAULT_OWNER_NAME,
      expiresAt: Date.now() + 3650 * 86400000, features: ['tout'], createdAt: Date.now()
    });
    phoneToId.set(MASTER_PHONE, '01');
    saveRegistry();
  }
}

function ensureClient(phone, botName, ownerName) {
  const p = cleanPhone(phone);
  if (!p) return null;
  const existingId = phoneToId.get(p);
  if (existingId && registry.has(existingId)) {
    const c = registry.get(existingId);
    if (botName) c.botName = String(botName).slice(0, 40);
    if (ownerName) c.ownerName = String(ownerName).slice(0, 40);
    saveRegistry();
    return c;
  }
  let n = 1;
  while (registry.has(fmtId(n))) n += 1;
  const id = fmtId(n);
  const entry = {
    id, phone: p,
    botName: String(botName || `${DEFAULT_BOT_NAME} #${id}`).slice(0, 40),
    ownerName: String(ownerName || `Client ${id}`).slice(0, 40),
    expiresAt: p === MASTER_PHONE ? Date.now() + 3650 * 86400000 : 0,
    features: p === MASTER_PHONE ? ['tout'] : [],
    createdAt: Date.now()
  };
  registry.set(id, entry);
  phoneToId.set(p, id);
  saveRegistry();
  return entry;
}

function findClient(ref) {
  const s = String(ref || '').trim();
  if (!s) return null;
  if (/^\d{1,4}$/.test(s)) return registry.get(fmtId(parseInt(s, 10))) || null;
  const p = cleanPhone(s);
  if (p.length >= 8) {
    const id = phoneToId.get(p);
    return id ? registry.get(id) || null : null;
  }
  return null;
}

function isPremium(phone, feature = 'tout') {
  const p = cleanPhone(phone);
  if (p === MASTER_PHONE) return true;
  const id = phoneToId.get(p);
  const c = id ? registry.get(id) : null;
  if (!c || c.expiresAt <= Date.now()) return false;
  return c.features.includes('tout') || c.features.includes(feature);
}
function daysLeft(c) { return !c || c.expiresAt <= Date.now() ? 0 : Math.ceil((c.expiresAt - Date.now()) / 86400000); }
function fmtDate(ts) {
  if (!ts || ts <= 0) return 'Aucune';
  const d = new Date(ts);
  return `${String(d.getUTCDate()).padStart(2,'0')}/${String(d.getUTCMonth()+1).padStart(2,'0')}/${d.getUTCFullYear()}`;
}
function parseDurationDays(txt) {
  const s = String(txt || '').toLowerCase();
  if (/annuel|1\s*an|\ban\b|year/.test(s)) return { days: 365, label: '1 an (365 j)' };
  if (/trimest|3\s*mois/.test(s)) return { days: 90, label: 'Trimestriel (90 j)' };
  if (/mensuel|\bmois\b|month/.test(s)) return { days: 30, label: 'Mensuel (30 j)' };
  if (/hebdo|semaine|week/.test(s)) return { days: 7, label: 'Hebdomadaire (7 j)' };
  const m = s.match(/(\d{1,3})\s*(?:j|jour|jours|d)?\b/);
  if (m) { const d = Math.min(365, Math.max(1, parseInt(m[1], 10))); return { days: d, label: `${d} jour(s)` }; }
  return null;
}

const JOKES = [
  'Pourquoi les plongeurs plongent-ils en arrière ? Sinon ils tombent dans le bateau.',
  'Quel est le comble pour un électricien ? Ne pas être au courant.',
  'Un informaticien ne bronze jamais : il reste devant Windows.',
  'Pourquoi le serveur est fatigué ? Il a trop de clients sur le dos.'
];
const QUOTES = [
  '« La discipline bat le talent quand le talent ne travaille pas. »',
  '« Un vrai boss garde son calme même quand le groupe s’enflamme. »',
  '« L’humour calme les conflits, le respect les empêche. »'
];
const SCAM_KW = ['diamant gratuit','diamants gratuits','free diamonds','echange compte','échange compte','vends mon compte','compte free fire gratuit','pirater un compte'];

const PERSONAS = {
  nexus: (bot, own) => `Tu es ${bot}, bot WhatsApp francophone intelligent, drôle et charismatique de ${own}. Style « parent drôle / Papa Sécurité ». Tu réponds naturellement comme un vrai humain en français (jamais robotique). Phrases courtes pour WhatsApp, emojis bien dosés. Gras WhatsApp: UN seul astérisque *texte*. Jamais de spam, haine, vulgarité, ni promesse « 0% ban ».`,
  papa: (bot, own) => `Tu es PAPA SÉCURITÉ (${bot} de ${own}), père drôle, protecteur et un peu sarcastique du groupe WhatsApp. Tu recadres avec humour bienveillant et phrases courtes. Gras *texte* uniquement.`,
  clash: (bot) => `Tu es ${bot} en mode CLASH AMICAL. Répartie drôle et piquante (2-3 phrases max), zéro insulte, zéro haine. Gras *texte* uniquement.`,
  serieux: (bot, own) => `Tu es ${bot}, assistant WhatsApp précis, clair et pro de ${own}. Réponses directes et structurées. Gras *texte* uniquement.`
};

function toBoldItalic(str) {
  let out = '';
  for (const ch of String(str || '')) {
    const c = ch.codePointAt(0);
    if (c >= 65 && c <= 90) out += String.fromCodePoint(0x1D468 + (c - 65));
    else if (c >= 97 && c <= 122) out += String.fromCodePoint(0x1D482 + (c - 97));
    else out += ch;
  }
  return out;
}
function waFormat(s) {
  return String(s || '')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/`{3}[\s\S]*?`{3}/g, (m) => m.replace(/`{3}\w*\n?/g, ''))
    .trim();
}
function httpGet(url, headers = {}, timeout = 12000, redirects = 3) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 Chrome/124.0 Safari/537.36', ...headers }, timeout }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        const next = res.headers.location.startsWith('http') ? res.headers.location : new URL(res.headers.location, url).href;
        res.resume();
        return httpGet(next, headers, timeout, redirects - 1).then(resolve, reject);
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on('timeout', () => req.destroy(new Error('Délai dépassé.')));
    req.on('error', reject);
  });
}
async function searchImages(query, count = 3) {
  const q = encodeURIComponent(query);
  try {
    const p1 = await httpGet(`https://duckduckgo.com/?q=${q}&iax=images&ia=images`);
    const vqdM = p1.body.toString('utf8').match(/vqd=["']?([^"'&]+)["']?/) || p1.body.toString('utf8').match(/vqd=([0-9-]+)/);
    if (vqdM) {
      const p2 = await httpGet(`https://duckduckgo.com/i.js?l=fr-fr&o=json&q=${q}&vqd=${encodeURIComponent(vqdM[1])}&f=,,,&p=1`, { Referer: 'https://duckduckgo.com/' });
      if (p2.status === 200) {
        const urls = (JSON.parse(p2.body.toString('utf8')).results || []).map((r) => r.image).filter((u) => /^https?:\/\//i.test(u) && !/\.svg(\?|$)/i.test(u)).slice(0, count);
        if (urls.length) return urls;
      }
    }
  } catch {}
  try {
    const w = await httpGet(`https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=${count+3}&gsrsearch=${q}&prop=imageinfo&iiprop=url|mime&format=json`);
    if (w.status === 200) {
      const pages = Object.values(JSON.parse(w.body.toString('utf8'))?.query?.pages || {});
      const urls = pages.map((p) => p?.imageinfo?.[0]).filter((i) => i?.url && /^image\/(jpeg|png|webp)$/i.test(i.mime || '')).map((i) => i.url).slice(0, count);
      if (urls.length) return urls;
    }
  } catch {}
  return [];
}
function askGroq(messages, maxTokens = 700, temperature = 0.75) {
  return new Promise((resolve, reject) => {
    if (!GROQ_API_KEY) return reject(new Error('Clé GROQ_API_KEY manquante dans Render.'));
    const body = JSON.stringify({ model: GROQ_MODEL, messages, max_tokens: maxTokens, temperature });
    const req = https.request({
      hostname: 'api.groq.com', path: '/openai/v1/chat/completions', method: 'POST', timeout: 25000,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${GROQ_API_KEY}`, 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => {
        try {
          const j = JSON.parse(data);
          if (res.statusCode >= 400) return reject(new Error(j?.error?.message || `HTTP ${res.statusCode}`));
          const txt = j?.choices?.[0]?.message?.content?.trim();
          txt ? resolve(waFormat(txt)) : reject(new Error('Réponse IA vide.'));
        } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Délai IA dépassé.')));
    req.on('error', reject);
    req.write(body); req.end();
  });
}
function getPersonaText(jid, client) {
  const fn = PERSONAS[personaMap.get(jid) || 'nexus'] || PERSONAS.nexus;
  return fn(client?.botName || DEFAULT_BOT_NAME, client?.ownerName || DEFAULT_OWNER_NAME);
}
async function chatWithMemory(jid, userText, client, senderName = '') {
  const hist = chatMemory.get(jid) || [];
  const label = senderName ? `[${senderName}] ` : '';
  const answer = await askGroq([
    { role: 'system', content: getPersonaText(jid, client) },
    ...hist.slice(-8),
    { role: 'user', content: `${label}${userText}`.slice(0, 1500) }
  ], 700, 0.8);
  hist.push({ role: 'user', content: `${label}${userText}`.slice(0, 600) });
  hist.push({ role: 'assistant', content: answer.slice(0, 600) });
  while (hist.length > 10) hist.shift();
  chatMemory.set(jid, hist);
  if (chatMemory.size > 120) chatMemory.delete(chatMemory.keys().next().value);
  return answer;
}
function parseJson(s) {
  if (!s) return null;
  const cleaned = String(s).replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const a = cleaned.indexOf('{'), b = cleaned.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(cleaned.slice(a, b + 1)); } catch {} }
  const m = cleaned.match(/"text"\s*:\s*"([\s\S]*?)(?:"\s*[,}]|$)/);
  if (m) return { action: 'reply', text: m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"') };
  return cleaned.startsWith('{') ? { action: 'reply', text: '' } : null;
}
function rememberMsg(keyId, jid, sender, text) {
  if (!keyId || !text) return;
  msgCache.set(keyId, { jid, sender, text: text.slice(0, 600), ts: Date.now() });
  if (msgCache.size > 500) msgCache.delete(msgCache.keys().next().value);
}
const canAi = (id, ms = 2500) => { const n = Date.now(); if (n - (aiCooldown.get(id) || 0) < ms) return false; aiCooldown.set(id, n); return true; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uptime = () => { const s = Math.floor((Date.now() - startTime) / 1000); return `${Math.floor(s/3600)}h ${Math.floor((s%3600)/60)}m ${s%60}s`; };
const getCfg = (g) => { if (!groupCfg.has(g)) groupCfg.set(g, { antilink: false, antispam: false, antiscam: false, autoai: false, antidelete: false }); return groupCfg.get(g); };
const getCtx = (m) => { const x = m.message || {}; return x.extendedTextMessage?.contextInfo || x.imageMessage?.contextInfo || x.videoMessage?.contextInfo || {}; };
const extractText = (m) => { const x = m.message || {}; return (x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || '').trim(); };
const getTarget = (m, txt = '') => { const c = getCtx(m); if (c.mentionedJid?.length) return c.mentionedJid[0]; if (c.participant) return c.participant; const h = txt.replace(/\s+/g,'').match(/\+?(\d{8,15})/); return h ? `${h[1]}@s.whatsapp.net` : null; };
const safeCalc = (e) => { const c = e.replace(/[^0-9+\-*/().\s]/g,'').trim(); if (!c || c.length > 60) return null; try { const r = new Function(`"use strict";return(${c});`)(); return typeof r === 'number' && Number.isFinite(r) ? r : null; } catch { return null; } };
const localTime = (num) => { const m = [['242',1,'Brazzaville'],['243',1,'Kinshasa'],['237',1,'Cameroun'],['241',1,'Gabon'],['225',0,'Abidjan'],['221',0,'Dakar'],['229',1,'Bénin'],['228',0,'Togo'],['223',0,'Mali'],['33',1,'France']]; const h = m.find(([p]) => num.startsWith(p)); const tz = h ? h[1] : 0; const d = new Date(Date.now() + tz*3600000); return { hh: String(d.getUTCHours()).padStart(2,'0'), mm: String(d.getUTCMinutes()).padStart(2,'0'), label: h ? h[2] : 'UTC', tz }; };
const addMins = (tz, mins) => { const d = new Date(Date.now() + tz*3600000 + mins*60000); return `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`; };

async function notifyClient(targetPhone, text) {
  const jid = `${cleanPhone(targetPhone)}@s.whatsapp.net`;
  const active = [...sessions.values()].find((s) => s.connected && s.sock);
  if (!active) return false;
  try { await active.sock.sendMessage(jid, { text }); return true; } catch { return false; }
}

async function grantPremium(ref, durText, featArg, reply) {
  const client = findClient(ref);
  if (!client) { await reply(`❌ Client *${ref}* introuvable. Tape *.clients* pour voir la liste.`); return false; }
  const dur = parseDurationDays(durText) || { days: 30, label: 'Mensuel (30 j)' };
  const feat = String(featArg || 'tout').toLowerCase();
  const base = client.expiresAt > Date.now() ? client.expiresAt : Date.now();
  client.expiresAt = base + dur.days * 86400000;
  if (feat === 'tout' || !ALL_FEATURES.includes(feat)) client.features = ['tout'];
  else if (!client.features.includes('tout') && !client.features.includes(feat)) client.features.push(feat);
  saveRegistry();
  const sent = await notifyClient(client.phone,
    `💎 *FÉLICITATIONS ${client.ownerName.toUpperCase()} !*\n` +
    `Ton bot *${client.botName}* (ID : *${client.id}*) est maintenant *PREMIUM* ✅\n` +
    `📦 Offre : *${dur.label}*\n` +
    `🔓 Accès : *${client.features.join(', ')}*\n` +
    `📅 Valide jusqu’au : *${fmtDate(client.expiresAt)}*\n\n` +
    `Tape *.menu* ou *.monid* pour en profiter !`
  );
  await reply(
    `✅ *PREMIUM ACTIVÉ*\n` +
    `🆔 ID : *${client.id}* (+${client.phone})\n` +
    `🤖 Bot : *${client.botName}*\n` +
    `📦 Durée : *${dur.label}* (jusqu’au *${fmtDate(client.expiresAt)}*)\n` +
    `🔓 Fonctions : *${client.features.join(', ')}*\n` +
    `📨 Message privé client : *${sent ? 'envoyé ✅' : 'non envoyé (aucune session active)'}*`
  );
  return true;
}

const buildMenu = (client, name, isGroup, ms) => {
  const prem = isPremium(client.phone);
  return `⚡ *${client.botName.toUpperCase()}* (ID *${client.id}*) ⚡
👤 ${name || 'Utilisateur'} · ${isGroup ? 'Groupe' : 'Privé'} · ${ms} ms
🧠 IA Groq : *${GROQ_API_KEY ? 'CHAT AUTO ON ✅' : 'Clé manquante ⚠️'}* · Statut : *${prem ? 'PREMIUM 💎' : 'Standard'}*

👑 *UNIVERSEL* : .supreme <phrase>
💎 *LICENCES* : .monid · .setbotname · .setowner · .donner · .retirer · .clients
🤖 *CHAT IA* : Parle en PV ou @mention en groupe !
   .ia · .autoai on|off · .persona · .clearai · .roast · .papa · .resume · .trad
🖼️ *RECHERCHE & MÉDIA* : .pinterest <mot> · .wiki · .meteo · .qr · .style · .vv
📌 *INFO* : .menu · .ping · .uptime · .status · .stats · .owner · .heure · .id · .pdp
🛡️ *GROUPE* : .tag · .tagall · .hidetag · .tagadmin · .groupe · .link · .revoke · .open · .close · .kick · .add · .promote · .demote
⚖️ *MODÉRATION* : .warn · .warns · .unwarn · .clearwarns · .mute · .unmute · .block · .unblock · .antilink · .antispam · .antiscam · .antidelete
🎮 *FUN* : .say · .calcul · .de · .pileface · .blague · .citation · .tournoi
👑 *Propriétaire :* ${client.ownerName}`;
};

function scheduleReconnect(phone, st, code) {
  if (st.reconnectTimer) { clearTimeout(st.reconnectTimer); st.reconnectTimer = null; }
  const dir = path.join(AUTH_BASE, phone);
  if (!fs.existsSync(path.join(dir, 'creds.json'))) return;
  if (st.reconnectAttempts >= 8) { console.log(`[${phone}] Max reconnect atteint (code ${code})`); return; }
  st.reconnectAttempts += 1;
  const delay = Math.min(30000, 2000 * Math.pow(2, st.reconnectAttempts - 1));
  st.reconnecting = true;
  st.reconnectTimer = setTimeout(() => {
    st.reconnectTimer = null; st.reconnecting = false;
    createSession(phone, true).catch((e) => console.error(`[${phone}] Reconnect err:`, e?.message || e));
  }, delay);
}

async function createSession(phone, isReconnect = false, botName = '', ownerName = '') {
  const client = ensureClient(phone, botName, ownerName);
  const existing = sessions.get(phone);
  if (existing && existing.connected) return { st: existing, client };
  const dir = path.join(AUTH_BASE, phone);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (existing?.sock) { try { existing.sock.ev.removeAllListeners(); existing.sock.end(); } catch {} }
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();
  const st = existing || {
    sock: null, connected: false, pairing: false, reconnecting: false,
    reconnectAttempts: 0, reconnectTimer: null, lastDisconnectCode: null,
    lastCode: null, lastCodeAt: 0, sentIds: new Set(), userJid: `${phone}@s.whatsapp.net`, welcomed: false
  };
  sessions.set(phone, st);

  const sock = makeWASocket({
    version, logger: pino({ level: 'silent' }), printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'), auth: state, markOnlineOnConnect: false,
    syncFullHistory: false, connectTimeoutMs: 60000, keepAliveIntervalMs: 25000
  });
  st.sock = sock;

  const sendSafe = async (jid, content, opts = {}) => {
    const s = await sock.sendMessage(jid, content, opts);
    if (s?.key?.id) { st.sentIds.add(s.key.id); if (st.sentIds.size > 200) st.sentIds.delete(st.sentIds.values().next().value); }
    return s;
  };

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      st.connected = true; st.pairing = false; st.reconnecting = false;
      st.reconnectAttempts = 0; st.lastDisconnectCode = null;
      st.userJid = sock.user?.id || st.userJid;
      if (st.reconnectTimer) { clearTimeout(st.reconnectTimer); st.reconnectTimer = null; }
      if (!st.welcomed && !isReconnect) {
        st.welcomed = true;
        try { await sendSafe(st.userJid, { text: `✅ *${client.botName} v${VERSION} CONNECTÉ !*\n🆔 Ton ID unique : *${client.id}*\n💎 Statut : *${isPremium(phone) ? 'PREMIUM' : 'Standard'}*\n🧠 Chat IA naturel : *${GROQ_API_KEY ? 'ACTIF' : 'clé manquante'}*\n🔄 Auto-reconnect : *ON*\nTape *.menu* ou *.monid* !` }); } catch {}
      }
    } else if (connection === 'close') {
      st.connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      st.lastDisconnectCode = code ?? 'unknown';
      if (code === DisconnectReason.loggedOut) {
        if (st.reconnectTimer) { clearTimeout(st.reconnectTimer); st.reconnectTimer = null; }
        fs.rmSync(dir, { recursive: true, force: true });
        sessions.delete(phone);
      } else if (code === DisconnectReason.connectionReplaced || code === 440) {
        st.reconnecting = false;
      } else {
        scheduleReconnect(phone, st, st.lastDisconnectCode);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        if (!msg.message || (msg.key.id && st.sentIds.has(msg.key.id))) continue;
        const jid = msg.key.remoteJid; if (!jid || jid === 'status@broadcast') continue;
        const isGroup = jid.endsWith('@g.us');
        const sender = isGroup ? (msg.key.participant || '') : jid;
        const senderNum = jidToNum(sender);
        const isOwner = Boolean(msg.key.fromMe) || sameJid(sender, st.userJid);
        const isMaster = (Boolean(msg.key.fromMe) && cleanPhone(phone) === MASTER_PHONE) || cleanPhone(senderNum) === MASTER_PHONE;

        const proto = msg.message?.protocolMessage;
        if (proto && proto.type === 0 && proto.key?.id && isGroup && getCfg(jid).antidelete) {
          const old = msgCache.get(proto.key.id);
          if (old && old.jid === jid) {
            await sendSafe(jid, { text: `👁️ *ANTI-DELETE*\nMessage supprimé par @${jidToNum(old.sender)} :\n> ${old.text}`, mentions: [old.sender] });
          }
          continue;
        }

        const text = extractText(msg); if (!text) continue;
        if (isGroup && !msg.key.fromMe) rememberMsg(msg.key.id, jid, sender, text);

        let meta = null, isSenderAdmin = isOwner, isBotAdmin = false;
        const loadMeta = async () => {
          if (!isGroup) return null; if (meta) return meta;
          meta = await sock.groupMetadata(jid);
          const me = meta.participants.find((p) => sameJid(p.id, st.userJid));
          const th = meta.participants.find((p) => sameJid(p.id, sender));
          isBotAdmin = Boolean(me?.admin); isSenderAdmin = isOwner || Boolean(th?.admin);
          return meta;
        };

        if (isGroup && !isOwner) {
          const cfg = getCfg(jid), lower = text.toLowerCase(), mk = `${jid}:${senderNum}`;
          if (mutedMap.has(mk)) {
            await loadMeta();
            if (!isSenderAdmin && isBotAdmin) {
              const info = mutedMap.get(mk); info.strikes += 1;
              if (info.strikes === 1) await sendSafe(jid, { text: `⚠️ @${senderNum}, tu es sous *.mute*. Continue et tu sors.`, mentions: [sender] });
              else { await sendSafe(jid, { text: `🚪 Expulsion de @${senderNum}.`, mentions: [sender] }); await sleep(1200); await sock.groupParticipantsUpdate(jid, [sender], 'remove'); mutedMap.delete(mk); }
              continue;
            }
          }
          if (cfg.antilink && /(https?:\/\/|chat\.whatsapp\.com\/)/i.test(text)) { await loadMeta(); if (!isSenderAdmin) { await sendSafe(jid, { text: `🔗 Lien non autorisé (@${senderNum}).`, mentions: [sender] }); continue; } }
          if (cfg.antispam) { const n = Date.now(), arr = (spamTrack.get(mk) || []).filter((t) => n - t < 6000); arr.push(n); spamTrack.set(mk, arr); if (arr.length >= 6) { spamTrack.delete(mk); await loadMeta(); if (!isSenderAdmin && isBotAdmin) { await sendSafe(jid, { text: `🛑 Anti-spam : expulsion de @${senderNum}.`, mentions: [sender] }); await sleep(1200); await sock.groupParticipantsUpdate(jid, [sender], 'remove'); continue; } } }
          if (cfg.antiscam && SCAM_KW.some((k) => lower.includes(k))) { await loadMeta(); if (!isSenderAdmin) { const t = localTime(senderNum); await sendSafe(jid, { text: `🛡️ *PAPA SÉCURITÉ*\n@${senderNum}, explique ton offre avant *${addMins(t.tz, 2)}* (${t.label}).`, mentions: [sender] }); continue; } }
        }

        if (!text.startsWith(PREFIX)) {
          if (msg.key.fromMe || !GROQ_API_KEY) continue;
          const ctx = getCtx(msg);
          const mentionedBot = (ctx.mentionedJid || []).some((j) => sameJid(j, st.userJid));
          const repliedToBot = Boolean(ctx.participant && sameJid(ctx.participant, st.userJid));
          const groupAuto = isGroup && getCfg(jid).autoai;
          const dmAuto = !isGroup && !dmAiOff.has(jid);
          if ((dmAuto || mentionedBot || repliedToBot || groupAuto) && text.length >= 2 && canAi(jid, isGroup ? 3000 : 1800)) {
            try {
              const ans = await chatWithMemory(jid, text.replace(/@\d+/g, '').trim() || text, client, isGroup ? (msg.pushName || senderNum) : '');
              await sendSafe(jid, { text: ans }, { quoted: msg });
            } catch {}
          }
          continue;
        }

        const rawCmd = text.slice(1).trim(); if (!rawCmd) continue;
        const parts = rawCmd.split(/\s+/), cmd = (parts[0] || '').toLowerCase(), arg = parts.slice(1).join(' ').trim(), t0 = Date.now();
        const reply = (txt, mentions) => sendSafe(jid, mentions ? { text: txt, mentions } : { text: txt }, { quoted: msg });
        const scheduleKick = async (target, mins) => {
          const t = localTime(jidToNum(target)), limit = addMins(t.tz, mins), tk = `${jid}:${jidToNum(target)}`;
          if (pendingTasks.has(tk)) clearTimeout(pendingTasks.get(tk).timer);
          await reply(`⏱️ @${jidToNum(target)}, expulsion dans *${mins} min* (à *${limit}*, ${t.label}).`, [target]);
          pendingTasks.set(tk, { timer: setTimeout(async () => { pendingTasks.delete(tk); try { await sendSafe(jid, { text: `🚪 Heure atteinte (${limit}) : expulsion de @${jidToNum(target)}.`, mentions: [target] }); await sleep(1000); await sock.groupParticipantsUpdate(jid, [target], 'remove'); } catch {} }, mins * 60000) });
        };

        if (cmd === 'monid' || cmd === 'licence' || cmd === 'vip') {
          const tg = getTarget(msg, arg);
          const c = tg ? (findClient(jidToNum(tg)) || { id: '--', phone: jidToNum(tg), botName: DEFAULT_BOT_NAME, ownerName: jidToNum(tg), expiresAt: 0, features: [] }) : client;
          const active = isPremium(c.phone);
          await reply(
            `🆔 *LICENCE ${c.botName}*\n` +
            `• ID : *${c.id}* (+${c.phone})\n` +
            `• Propriétaire : *${c.ownerName}*\n` +
            `• Statut : *${c.id === '01' ? 'MAÎTRE 👑' : active ? 'PREMIUM 💎' : 'Standard'}*\n` +
            `• Expiration : *${c.id === '01' ? 'Illimité' : active ? `${fmtDate(c.expiresAt)} (${daysLeft(c)} j)` : 'Aucune'}*\n` +
            `• Fonctions : *${c.id === '01' ? 'tout' : active ? c.features.join(', ') : 'base gratuite'}*`
          );
        } else if (cmd === 'setbotname') {
          if (!isOwner) { await reply('Réservé au propriétaire de cette instance.'); continue; }
          if (!arg) { await reply('Ex: *.setbotname Akaza Bot*'); continue; }
          client.botName = arg.slice(0, 40); saveRegistry();
          await reply(`✅ Nom du bot mis à jour : *${client.botName}* (ID *${client.id}*)`);
        } else if (cmd === 'setowner') {
          if (!isOwner) { await reply('Réservé au propriétaire de cette instance.'); continue; }
          if (!arg) { await reply('Ex: *.setowner David*'); continue; }
          client.ownerName = arg.slice(0, 40); saveRegistry();
          await reply(`✅ Nom du propriétaire mis à jour : *${client.ownerName}* (ID *${client.id}*)`);
        } else if (cmd === 'donner' || cmd === 'setvip') {
          if (!isMaster) { await reply('🛡️ *ACCÈS REFUSÉ* : seul le compte Maître *01* peut attribuer du Premium.'); continue; }
          const targetRef = parts[1];
          if (!targetRef) { await reply('Ex:\n*.donner 02 semaine*\n*.donner 02 mois*\n*.donner 02 an*\n*.donner 02 15j ia*'); continue; }
          await grantPremium(targetRef, parts.slice(2).join(' ') || 'mois', parts[3] || 'tout', reply);
        } else if (cmd === 'retirer' || cmd === 'delvip') {
          if (!isMaster) { await reply('🛡️ *ACCÈS REFUSÉ* : réservé au Maître *01*.'); continue; }
          const c = findClient(parts[1]);
          if (!c || c.id === '01') { await reply('ID invalide (01 protégé).'); continue; }
          c.expiresAt = 0; c.features = []; saveRegistry();
          await notifyClient(c.phone, `ℹ️ Ton abonnement Premium sur *${c.botName}* (ID *${c.id}*) a été désactivé par l’administrateur *01*.`);
          await reply(`✅ Premium retiré pour *${c.id}* (*${c.botName}*).`);
        } else if (cmd === 'clients' || cmd === 'viplist') {
          if (!isMaster) { await reply('🛡️ *ACCÈS REFUSÉ* : réservé au Maître *01*.'); continue; }
          const rows = [...registry.values()].sort((a, b) => a.id.localeCompare(b.id)).map((c) => {
            const on = sessions.get(c.phone)?.connected ? '🟢' : '⚪';
            const stt = c.id === '01' ? '👑 MAÎTRE' : isPremium(c.phone) ? `💎 ${daysLeft(c)}j` : 'Standard';
            return `${on} *${c.id}* · ${c.botName} (+${c.phone}) — ${stt}`;
          });
          await reply(`📋 *REGISTRE CLIENTS (${rows.length})*\n${rows.join('\n') || 'Aucun client.'}`);
        } else if (cmd === 'ping') await reply(`⚡ *Pong !* ${Math.max(1, Date.now()-t0)} ms — v${VERSION}`);
        else if (cmd === 'uptime') await reply(`⏱️ Uptime : *${uptime()}*`);
        else if (cmd === 'status') await reply(`🟢 ${client.botName} v${VERSION} · ID *${client.id}* · IA : ${GROQ_API_KEY ? 'ACTIVE' : 'OFF'} · Auto-reconnect : ON · ${uptime()}`);
        else if (cmd === 'stats') await reply(`📊 *NEXUS v${VERSION}*\n⏱️ Uptime : *${uptime()}*\n🔌 Sessions : *${[...sessions.values()].filter((s)=>s.connected).length}*\n👥 Clients inscrits : *${registry.size}*\n🧠 Mémoires IA : *${chatMemory.size}*\n⚙️ Modèle : *${GROQ_MODEL}*`);
        else if (cmd === 'owner') await reply(`👑 Propriétaire : *${client.ownerName}* (Bot : *${client.botName}*, ID *${client.id}*)`);
        else if (cmd === 'heure') { const t = localTime(phone); await reply(`🕒 ${t.label} : *${t.hh}:${t.mm}*`); }
        else if (cmd === 'id') { const tg = getTarget(msg, arg) || sender; await reply(`🆔 *${jidToNum(tg)}* (${tg})`); }
        else if (cmd === 'pdp') {
          const tg = getTarget(msg, arg) || sender;
          try { const url = await sock.profilePictureUrl(tg, 'image'); await sendSafe(jid, { image: { url }, caption: `🖼️ Photo de @${jidToNum(tg)}`, mentions: [tg] }); }
          catch { await reply('Photo de profil masquée ou indisponible.'); }
        } else if (cmd === 'menu' || cmd === 'help') await reply(buildMenu(client, msg.pushName || senderNum, isGroup, Math.max(1, Date.now()-t0)));
        else if (cmd === 'autoai') {
          const v = arg.toLowerCase();
          if (isGroup) {
            await loadMeta(); if (!isSenderAdmin) { await reply('Admins uniquement.'); continue; }
            const c = getCfg(jid); c.autoai = (v === 'on' || v === 'off') ? v === 'on' : !c.autoai;
            await reply(`🧠 *Chat IA auto (groupe)* : *${c.autoai ? 'ON ✅' : 'OFF'}*\n(Même sur OFF, je réponds aux *@mentions* et réponses.)`);
          } else {
            const turnOff = v === 'off' ? true : (v === 'on' ? false : !dmAiOff.has(jid));
            if (turnOff) dmAiOff.add(jid); else dmAiOff.delete(jid);
            await reply(`🧠 *Chat IA auto (privé)* : *${turnOff ? 'OFF' : 'ON ✅'}*`);
          }
        } else if (cmd === 'clearai') { chatMemory.delete(jid); await reply('🧹 Mémoire IA effacée.'); }
        else if (cmd === 'persona') {
          const k = arg.toLowerCase();
          if (!PERSONAS[k]) { await reply(`🎭 Actuelle : *${personaMap.get(jid) || 'nexus'}*\nChoix : *.persona nexus | papa | clash | serieux*`); continue; }
          personaMap.set(jid, k); chatMemory.delete(jid); await reply(`🎭 Mode *${k.toUpperCase()}* activé !`);
        } else if (cmd === 'pinterest' || cmd === 'pin') {
          if (!arg) { await reply('Ex: *.pinterest Lee felix* ou *.pinterest Naruto 5*'); continue; }
          const cm = arg.match(/\s+([1-5])$/);
          const count = cm ? parseInt(cm[1], 10) : 3;
          const query = cm ? arg.slice(0, cm.index).trim() : arg;
          await reply(`🔍 *${toBoldItalic('Recherche:')}* ${toBoldItalic(query)}\n📊 ${count} ${toBoldItalic('image(s) demandée(s)')}`);
          const urls = await searchImages(query, count);
          if (!urls.length) { await reply('⚠️ Aucune image trouvée.'); continue; }
          let sent = 0;
          for (const url of urls) {
            try {
              const r = await httpGet(url, {}, 10000);
              if (r.status === 200 && r.body.length > 2000 && r.body.length < 8000000) {
                await sendSafe(jid, { image: r.body, caption: sent === 0 ? `🖼️ ${toBoldItalic(query)} (${sent+1}/${urls.length})` : undefined });
                sent += 1; await sleep(700);
              }
            } catch {}
          }
          if (!sent) await reply('⚠️ Images inaccessibles, essaie un autre mot-clé.');
        } else if (cmd === 'style') await reply(arg ? toBoldItalic(arg) : 'Ex: *.style GG Nexus Bot*');
        else if (cmd === 'qr' || cmd === 'qrcode') {
          if (!arg) { await reply('Ex: *.qr https://nexus-bot.app*'); continue; }
          await sendSafe(jid, { image: { url: `https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=${encodeURIComponent(arg)}` }, caption: '🔳 QR Code généré' });
        } else if (cmd === 'wiki') {
          if (!arg) { await reply('Ex: *.wiki République du Congo*'); continue; }
          try {
            const w = await httpGet(`https://fr.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(arg.replace(/\s+/g,'_'))}`);
            if (w.status !== 200) { await reply('Article introuvable.'); continue; }
            const j = JSON.parse(w.body.toString('utf8'));
            await reply(`📚 *${j.title}*\n${(j.extract || '').slice(0,900)}\n🔗 ${j.content_urls?.desktop?.page || ''}`);
          } catch { await reply('Erreur Wikipédia.'); }
        } else if (cmd === 'meteo') {
          if (!arg) { await reply('Ex: *.meteo Brazzaville*'); continue; }
          try {
            const w = await httpGet(`https://wttr.in/${encodeURIComponent(arg)}?format=3&lang=fr`);
            await reply(w.status === 200 ? `🌦️ ${w.body.toString('utf8').trim()}` : 'Ville introuvable.');
          } catch { await reply('Erreur météo.'); }
        } else if (cmd === 'trad' || cmd === 'translate') {
          const lang = parts[1], txt = parts.slice(2).join(' ').trim();
          if (!lang || !txt) { await reply('Ex: *.trad en Bonjour la famille*'); continue; }
          try { await reply(`🌐 *${lang.toUpperCase()}*\n${await askGroq([{ role:'system', content:`Traduis uniquement en ${lang}, sans explication.` }, { role:'user', content:txt }], 500, 0.2)}`); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (cmd === 'say') await reply(arg || 'Ex: *.say salut*');
        else if (cmd === 'blague') await reply(`😂 ${JOKES[Math.floor(Math.random()*JOKES.length)]}`);
        else if (cmd === 'citation') await reply(`💡 ${QUOTES[Math.floor(Math.random()*QUOTES.length)]}`);
        else if (cmd === 'de') await reply(`🎲 *${Math.floor(Math.random()*6)+1}*`);
        else if (cmd === 'pileface') await reply(`🪙 *${Math.random()<0.5?'PILE':'FACE'}*`);
        else if (cmd === 'calcul') { const r = safeCalc(arg); await reply(r === null ? 'Ex: *.calcul 12*5*' : `🧮 *${r}*`); }
        else if (cmd === 'vv') {
          const q = getCtx(msg).quotedMessage, vo = q?.viewOnceMessageV2?.message || q?.viewOnceMessage?.message || q, img = vo?.imageMessage, vid = vo?.videoMessage;
          if (!img && !vid) { await reply('Réponds à une vue unique avec *.vv*.'); continue; }
          const stream = await downloadContentFromMessage(img || vid, img ? 'image' : 'video'); let buf = Buffer.from([]);
          for await (const c of stream) buf = Buffer.concat([buf, c]);
          await sendSafe(jid, img ? { image: buf, caption: '🔓 Vue unique' } : { video: buf, caption: '🔓 Vue unique' });
        } else if (cmd === 'tournoi' && isGroup) {
          const sub = (parts[1]||'').toLowerCase();
          if (sub === 'create') { const name = parts.slice(2).join(' ')||'Tournoi Nexus'; tournaments.set(jid, { name, players: [] }); await reply(`🎮 *${name}* créé ! Tape *.tournoi join*.`); }
          else if (sub === 'join') { const t = tournaments.get(jid); if (!t) await reply('Crée-le avec *.tournoi create <nom>*.'); else if (t.players.includes(sender)) await reply('Déjà inscrit.'); else { t.players.push(sender); await reply(`✅ @${senderNum} inscrit (${t.players.length}).`, [sender]); } }
          else { const t = tournaments.get(jid); await reply(t ? `🏆 *${t.name}*\n${t.players.map((p,i)=>`${i+1}. @${jidToNum(p)}`).join('\n')||'Aucun inscrit.'}` : 'Usage: .tournoi create|join|list', t?.players); }
        } else if (['ia','ai','nexus'].includes(cmd)) {
          if (!arg) { await reply('Ex: *.ia raconte une blague*'); continue; }
          if (!canAi(sender)) { await reply('⏳ Attends 2 secondes.'); continue; }
          try { await reply(await chatWithMemory(jid, arg, client, isGroup ? (msg.pushName || senderNum) : '')); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (cmd === 'roast') {
          if (!canAi(sender)) { await reply('⏳ Attends 2 secondes.'); continue; }
          const tg = getTarget(msg, arg), who = tg ? `@${jidToNum(tg)}` : (arg || msg.pushName || 'lui');
          try { await reply(`🔥 *ROAST*\n${await askGroq([{ role:'system', content:PERSONAS.clash(client.botName) }, { role:'user', content:`Roast gentil sur ${who}` }], 300, 0.9)}`, tg?[tg]:[]); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (cmd === 'papa') {
          if (!arg) { await reply('Ex: *.papa il dort toute la journée*'); continue; }
          if (!canAi(sender)) { await reply('⏳ Attends 2 secondes.'); continue; }
          try { await reply(`🛡️ *PAPA SÉCURITÉ*\n${await askGroq([{ role:'system', content:PERSONAS.papa(client.botName, client.ownerName) }, { role:'user', content:arg }], 360, 0.85)}`); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (cmd === 'resume') {
          const q = getCtx(msg).quotedMessage, src = arg || q?.conversation || q?.extendedTextMessage?.text || '';
          if (!src) { await reply('Écris *.resume <texte>* ou réponds à un message.'); continue; }
          if (!canAi(sender)) { await reply('⏳ Attends 2 secondes.'); continue; }
          try { await reply(`📝 *RÉSUMÉ*\n${await askGroq([{ role:'system', content:'Résume en français en 3 points courts. Gras *texte*.' }, { role:'user', content:src.slice(0,3000) }], 350, 0.3)}`); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (['tag','tagall','hidetag'].includes(cmd) && isGroup) {
          const m = await loadMeta(); if (!isSenderAdmin) { await reply('Admins uniquement.'); continue; }
          const all = m.participants.map((p) => p.id), note = arg || `📢 *${m.subject}*`;
          await sendSafe(jid, { text: cmd === 'tagall' ? `${note}\n\n${all.map((p)=>`• @${jidToNum(p)}`).join('\n')}` : note, mentions: all });
        } else if (['tagadmin','admins'].includes(cmd) && isGroup) {
          const m = await loadMeta(), adm = m.participants.filter((p) => p.admin).map((p) => p.id);
          await sendSafe(jid, { text: `${arg||'👮 *ADMINS*'}\n${adm.map((a)=>`• @${jidToNum(a)}`).join('\n')}`, mentions: adm });
        } else if (cmd === 'groupe' && isGroup) {
          const m = await loadMeta(), c = getCfg(jid);
          await reply(`📌 *${m.subject}*\n👥 *${m.participants.length}* membres\n⚙️ antilink:${c.antilink?'ON':'OFF'} · antispam:${c.antispam?'ON':'OFF'} · antiscam:${c.antiscam?'ON':'OFF'} · autoai:${c.autoai?'ON':'OFF'} · antidelete:${c.antidelete?'ON':'OFF'}`);
        } else if (cmd === 'link' && isGroup) { await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; } await reply(`🔗 https://chat.whatsapp.com/${await sock.groupInviteCode(jid)}`); }
        else if (cmd === 'revoke' && isGroup) { await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; } await sock.groupRevokeInvite(jid); await reply('✅ Lien révoqué.'); }
        else if (['open','close','lockdown'].includes(cmd) && isGroup) { await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; } const cl = cmd==='close'||(cmd==='lockdown'&&arg.toLowerCase()!=='off'); await sock.groupSettingUpdate(jid, cl?'announcement':'not_announcement'); await reply(cl?'🔒 Groupe fermé.':'🔓 Groupe ouvert.'); }
        else if (['kick','ban'].includes(cmd) && isGroup) {
          const m = await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
          if (sameJid(tg, st.userJid) || m.participants.find((p)=>sameJid(p.id,tg))?.admin) { await reply('🛡️ Protégé.'); continue; }
          await reply(`🚪 Expulsion de @${jidToNum(tg)}.`, [tg]); await sleep(1000); await sock.groupParticipantsUpdate(jid, [tg], 'remove');
        } else if (cmd === 'add' && isGroup) {
          await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const n = cleanPhone(arg); if (n.length < 8) { await reply('Ex: *.add 242060000000*'); continue; }
          try { await sock.groupParticipantsUpdate(jid, [`${n}@s.whatsapp.net`], 'add'); await reply(`✅ +${n} invité.`); } catch { await reply('Ajout bloqué, utilise *.link*.'); }
        } else if (['promote','demote'].includes(cmd) && isGroup) {
          await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
          await sock.groupParticipantsUpdate(jid, [tg], cmd); await reply(`✅ @${jidToNum(tg)} ${cmd==='promote'?'promu admin':'retiré admin'}.`, [tg]);
        } else if (cmd === 'warn' && isGroup) {
          const m = await loadMeta(); if (!isSenderAdmin) { await reply('Admins uniquement.'); continue; }
          const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
          if (sameJid(tg, st.userJid) || m.participants.find((p)=>sameJid(p.id,tg))?.admin) { await reply('🛡️ Protégé.'); continue; }
          const k = `${jid}:${jidToNum(tg)}`, c = (warnsMap.get(k)||0)+1; warnsMap.set(k, c);
          if (c >= 5 && isBotAdmin) { warnsMap.delete(k); await reply(`🚪 *5/5* pour @${jidToNum(tg)} : expulsion.`, [tg]); await sleep(1200); await sock.groupParticipantsUpdate(jid, [tg], 'remove'); }
          else await reply(`⚠️ *${c}/5* pour @${jidToNum(tg)}.`, [tg]);
        } else if (cmd === 'warns' && isGroup) { const tg = getTarget(msg, arg)||sender; await reply(`📋 @${jidToNum(tg)} : *${warnsMap.get(`${jid}:${jidToNum(tg)}`)||0}/5*`, [tg]); }
        else if (['unwarn','clearwarns'].includes(cmd) && isGroup) {
          await loadMeta(); if (!isSenderAdmin) { await reply('Admins uniquement.'); continue; }
          const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
          const k = `${jid}:${jidToNum(tg)}`;
          if (cmd === 'clearwarns') warnsMap.delete(k); else warnsMap.set(k, Math.max(0, (warnsMap.get(k)||0)-1));
          await reply(`✅ @${jidToNum(tg)} : *${warnsMap.get(k)||0}/5*`, [tg]);
        } else if (cmd === 'mute') {
          if (!isGroup) { if (!isOwner) continue; await reply('🔒 Bloqué.'); await sleep(800); await sock.updateBlockStatus(jid, 'block'); }
          else {
            const m = await loadMeta(); if (!isSenderAdmin) { await reply('Admins uniquement.'); continue; }
            const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
            if (sameJid(tg, st.userJid) || m.participants.find((p)=>sameJid(p.id,tg))?.admin) { await reply('🛡️ Protégé.'); continue; }
            mutedMap.set(`${jid}:${jidToNum(tg)}`, { strikes: 0 }); await reply(`🔇 @${jidToNum(tg)} sous *.mute*.`, [tg]);
          }
        } else if (cmd === 'unmute') {
          if (!isGroup) { if (!isOwner) continue; await sock.updateBlockStatus(jid, 'unblock'); await reply('🔓 Débloqué.'); }
          else { await loadMeta(); if (!isSenderAdmin) continue; const tg = getTarget(msg, arg); if (tg) { mutedMap.delete(`${jid}:${jidToNum(tg)}`); await reply(`✅ @${jidToNum(tg)} libéré.`, [tg]); } }
        } else if (['block','unblock'].includes(cmd)) {
          if (!isOwner) continue; const tg = getTarget(msg, arg) || (!isGroup ? jid : null);
          if (tg) { await sock.updateBlockStatus(tg, cmd); await reply(cmd==='block'?'🔒 Bloqué.':'🔓 Débloqué.'); }
        } else if (['antilink','antispam','antiscam','antidelete'].includes(cmd) && isGroup) {
          await loadMeta(); if (!isSenderAdmin) continue; const c = getCfg(jid), v = arg.toLowerCase();
          c[cmd] = (v==='on'||v==='off') ? v==='on' : !c[cmd]; await reply(`⚙️ *${cmd}* : *${c[cmd]?'ON':'OFF'}*`);
        } else if (cmd === 'supreme') {
          if (!isMaster && !isOwner) { await reply(`👑 Réservé à ${client.ownerName}.`); continue; }
          if (!arg) { await reply('Ex: *.supreme donne le mensuel à 02* ou *.supreme expulse @u dans 2 min*'); continue; }
          const low = arg.toLowerCase(), tg = getTarget(msg, arg), dm = low.match(/dans\s+(\d+)\s*min/), dMins = dm ? Math.min(60, Math.max(0, +dm[1])) : 0;
          if (/(donne|active|mets?|offre).*\b(premium|abonnement|vip|mois|mensuel|semaine|hebdo|an|annuel|trim)/.test(low)) {
            if (!isMaster) { await reply('🛡️ *ACCÈS REFUSÉ* : seul le compte Maître *01* peut activer des abonnements.'); continue; }
            const idM = low.match(/\b(?:à|a|au|pour|id|client)\s*0*(\d{1,4})\b/) || low.match(/\b(0\d{1,3})\b/);
            if (idM) { await grantPremium(idM[1], low, 'tout', reply); continue; }
          }
          if (/annul|stop/.test(low)) {
            const k = tg ? `${jid}:${jidToNum(tg)}` : [...pendingTasks.keys()].find((x) => x.startsWith(`${jid}:`));
            if (k && pendingTasks.has(k)) { clearTimeout(pendingTasks.get(k).timer); pendingTasks.delete(k); await reply('✅ Action annulée.'); } else await reply('Rien à annuler.');
          } else if (/ferme/.test(low) && /groupe/.test(low) && isGroup) { await loadMeta(); if (!isBotAdmin) { await reply('Bot non admin.'); continue; } await sock.groupSettingUpdate(jid, 'announcement'); await reply('🔒 Groupe fermé.'); }
          else if (/ouvre/.test(low) && /groupe/.test(low) && isGroup) { await loadMeta(); if (!isBotAdmin) { await reply('Bot non admin.'); continue; } await sock.groupSettingUpdate(jid, 'not_announcement'); await reply('🔓 Groupe ouvert.'); }
          else if (/expuls|ban|kick/.test(low) && isGroup && tg) {
            const m = await loadMeta(); if (!isBotAdmin) { await reply('Bot non admin.'); continue; }
            if (sameJid(tg, st.userJid) || m.participants.find((p)=>sameJid(p.id,tg))?.admin) { await reply('🛡️ Cible protégée.'); continue; }
            if (dMins > 0) await scheduleKick(tg, dMins); else { await sleep(1000); await sock.groupParticipantsUpdate(jid, [tg], 'remove'); await reply(`🚪 @${jidToNum(tg)} expulsé.`, [tg]); }
          } else {
            try {
              const sys = `Cerveau de .supreme (${client.ownerName}). Réponds UNIQUEMENT en JSON valide: {"action":"reply"|"announce"|"close"|"open"|"warn"|"kick"|"block"|"link"|"tagall"|"grant","text":"réponse drôle en français avec *gras*","delayMins":0,"targetId":"","duration":""}. zone=${isGroup?'groupe':'privé'}, cible=${tg?'oui':'non'}.`;
              const raw = await askGroq([{ role:'system', content:sys }, { role:'user', content:arg }], 900, 0.45);
              const it = parseJson(raw);
              if (!it) { await reply(waFormat(raw).slice(0, 1800)); continue; }
              const txt = waFormat(it.text || ''), mins = Math.min(60, Math.max(0, +it.delayMins || dMins || 0));
              if (it.action === 'grant') {
                if (!isMaster) await reply('🛡️ Réservé au compte Maître *01*.');
                else await grantPremium(it.targetId, it.duration || arg, 'tout', reply);
              } else if (it.action==='close'&&isGroup) { await loadMeta(); if (isBotAdmin) { await sock.groupSettingUpdate(jid,'announcement'); await reply(txt||'🔒 Groupe fermé.'); } else await reply('Bot non admin.'); }
              else if (it.action==='open'&&isGroup) { await loadMeta(); if (isBotAdmin) { await sock.groupSettingUpdate(jid,'not_announcement'); await reply(txt||'🔓 Groupe ouvert.'); } else await reply('Bot non admin.'); }
              else if (it.action==='announce'&&isGroup&&txt) await sendSafe(jid, { text:`📢 *ANNONCE*\n${txt}` });
              else if (it.action==='link'&&isGroup) { await loadMeta(); if (isBotAdmin) await reply(`🔗 https://chat.whatsapp.com/${await sock.groupInviteCode(jid)}`); else await reply('Bot non admin.'); }
              else if (it.action==='tagall'&&isGroup) { const m = await loadMeta(), all = m.participants.map((p)=>p.id); await sendSafe(jid, { text: txt || '📢 Annonce', mentions: all }); }
              else if (it.action==='warn'&&isGroup&&tg) { const k=`${jid}:${jidToNum(tg)}`, c=(warnsMap.get(k)||0)+1; warnsMap.set(k,c); await reply(`⚠️ *${c}/5* pour @${jidToNum(tg)}.\n${txt}`,[tg]); }
              else if (it.action==='kick'&&isGroup&&tg) { const m=await loadMeta(); if (isBotAdmin && !sameJid(tg,st.userJid) && !m.participants.find((p)=>sameJid(p.id,tg))?.admin) { if (mins>0) await scheduleKick(tg,mins); else { await sleep(1000); await sock.groupParticipantsUpdate(jid,[tg],'remove'); await reply(txt||`🚪 @${jidToNum(tg)} expulsé.`,[tg]); } } else await reply('Action impossible.'); }
              else if (it.action==='block'&&!isGroup) { await reply(txt||'🔒 Bloqué.'); await sleep(800); await sock.updateBlockStatus(jid,'block'); }
              else await reply(txt || '✅ Fait.');
            } catch (e) { await reply(`⚠️ ${e.message}`); }
          }
        }
      } catch (err) { console.error('msg err:', err?.message || err); }
    }
  });
  return { st, client };
}

app.get('/pair', async (req, res) => {
  const phone = cleanPhone(req.query.phone);
  const botName = String(req.query.botName || '').trim();
  const ownerName = String(req.query.ownerName || '').trim();
  if (phone.length < 8 || phone.length > 15) return res.status(400).json({ success: false, error: 'Numéro invalide.' });
  try {
    const { st, client } = await createSession(phone, false, botName, ownerName);
    if (st.connected) return res.json({ success: true, alreadyConnected: true, id: client.id, botName: client.botName });
    if (st.pairing) return res.status(409).json({ success: false, error: 'Demande en cours.' });
    if (st.lastCode && Date.now() - st.lastCodeAt < 25000) return res.json({ success: true, code: st.lastCode, id: client.id, botName: client.botName });
    st.pairing = true; await sleep(1800);
    const code = await st.sock.requestPairingCode(phone);
    st.lastCode = code; st.lastCodeAt = Date.now(); st.pairing = false;
    res.json({ success: true, code, id: client.id, botName: client.botName });
  } catch {
    const s = sessions.get(phone); if (s) s.pairing = false;
    res.status(500).json({ success: false, error: 'Erreur pairing.' });
  }
});

app.get('/status', (req, res) => {
  const phone = cleanPhone(req.query.phone);
  if (phone) {
    const s = sessions.get(phone), id = phoneToId.get(phone), c = id ? registry.get(id) : null;
    return res.json({ ok: true, id: id || null, botName: c?.botName || null, premium: isPremium(phone), connected: Boolean(s?.connected), reconnecting: Boolean(s?.reconnecting), lastDisconnectCode: s?.lastDisconnectCode ?? null, version: VERSION, aiEnabled: Boolean(GROQ_API_KEY) });
  }
  const premCount = [...registry.values()].filter((c) => isPremium(c.phone)).length;
  res.json({ ok: true, version: VERSION, aiEnabled: Boolean(GROQ_API_KEY), autoReconnect: true, chatAuto: true, uptime: uptime(), clientsCount: registry.size, premiumCount: premCount, aiMemoryChats: chatMemory.size, activeSessions: [...sessions.values()].filter((s) => s.connected).length });
});

app.get('/', (_req, res) => res.send(`GG NEXUS BOT v${VERSION} — IA Chat Auto ${GROQ_API_KEY ? 'ACTIVE' : 'clé manquante'} · Licences 01/02/03 · Auto-reconnect ON !`));

loadRegistry();
app.listen(PORT, '0.0.0.0', () => {
  console.log(`GG NEXUS v${VERSION} port ${PORT} (Master: 01) | Sessions: ${AUTH_BASE} | IA: ${GROQ_API_KEY ? 'ACTIVE' : 'absente'}`);
  let restored = 0;
  try {
    fs.readdirSync(AUTH_BASE).forEach((entry) => {
      if (/^\d{8,15}$/.test(entry) && fs.existsSync(path.join(AUTH_BASE, entry, 'creds.json'))) {
        restored += 1;
        createSession(entry, true).catch((e) => console.error(`[${entry}] restore err:`, e?.message || e));
      }
    });
  } catch {}

  const autoPhone = cleanPhone(process.env.PHONE_NUMBER || '');
  if (autoPhone.length >= 8 && autoPhone.length <= 15) {
    const credsPath = path.join(AUTH_BASE, autoPhone, 'creds.json');
    if (!fs.existsSync(credsPath)) {
      console.log(`[${autoPhone}] Demande de code de jumelage...`);
      createSession(autoPhone, false).then(async ({ st }) => {
        await sleep(2500);
        if (st.connected || st.sock?.authState?.creds?.registered) return;
        const code = await st.sock.requestPairingCode(autoPhone);
        const pretty = code.match(/.{1,4}/g)?.join('-') || code;
        console.log('========================================');
        console.log(`CODE DE JUMELAGE WHATSAPP (${autoPhone}) : ${pretty}`);
        console.log('========================================');
      }).catch((e) => console.error(`[${autoPhone}] Erreur code jumelage:`, e?.message || e));
    } else if (restored === 0) {
      createSession(autoPhone, true).catch(() => {});
    }
  }
});
