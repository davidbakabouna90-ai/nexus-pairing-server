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
const VERSION = '2.5.0';
const PREFIX = '.';
const OWNER_NAME = '[GG] Nexus';
const AUTH_BASE = '/tmp/nexus_sessions';
const VIP_FILE = path.join(AUTH_BASE, 'vip.json');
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
const vipMap = new Map();

function loadVip() {
  try {
    if (!fs.existsSync(VIP_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(VIP_FILE, 'utf8'));
    Object.entries(raw || {}).forEach(([k, v]) => { if (v > Date.now()) vipMap.set(k, v); });
  } catch {}
}
function saveVip() {
  try {
    const obj = {};
    vipMap.forEach((exp, k) => { if (exp > Date.now()) obj[k] = exp; });
    fs.writeFileSync(VIP_FILE, JSON.stringify(obj));
  } catch {}
}
const isVip = (num) => { const e = vipMap.get(cleanPhone(num)); return Boolean(e && e > Date.now()); };
const vipDaysLeft = (num) => { const e = vipMap.get(cleanPhone(num)); return e && e > Date.now() ? Math.ceil((e - Date.now()) / 86400000) : 0; };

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
const NEXUS_SYS = `Tu es NEXUS BOT PRIME-X, bot WhatsApp francophone intelligent, drôle et charismatique de ${OWNER_NAME}. Style « parent drôle / Papa Sécurité ». Phrases courtes pour WhatsApp, emojis bien choisis. Pour le gras utilise UN seul astérisque *texte* (jamais **texte**). Jamais de spam, haine, vulgarité, ni promesse « 0% ban ».`;

function waFormat(s) {
  return String(s || '')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/`{3}[\s\S]*?`{3}/g, (m) => m.replace(/`{3}\w*\n?/g, ''))
    .trim();
}

function askGroq(messages, maxTokens = 700, temperature = 0.7) {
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

function parseJson(s) {
  if (!s) return null;
  const cleaned = String(s).replace(/```json\s*/gi, '').replace(/```/g, '').trim();
  const a = cleaned.indexOf('{'), b = cleaned.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try { return JSON.parse(cleaned.slice(a, b + 1)); } catch {}
  }
  const m = cleaned.match(/"text"\s*:\s*"([\s\S]*?)(?:"\s*[,}]|$)/);
  if (m) return { action: 'reply', text: m[1].replace(/\\n/g, '\n').replace(/\\"/g, '"') };
  if (cleaned.startsWith('{')) return { action: 'reply', text: '' };
  return null;
}

const canAi = (id) => { const n = Date.now(); if (n - (aiCooldown.get(id) || 0) < 3500) return false; aiCooldown.set(id, n); return true; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanPhone = (r) => String(r || '').replace(/[^0-9]/g, '');
const jidToNum = (j) => String(j || '').split('@')[0].split(':')[0];
const sameJid = (a, b) => jidToNum(a) === jidToNum(b);
const uptime = () => { const s = Math.floor((Date.now() - startTime) / 1000); return `${Math.floor(s/3600)}h ${Math.floor((s%3600)/60)}m ${s%60}s`; };
const getCfg = (g) => { if (!groupCfg.has(g)) groupCfg.set(g, { antilink: false, antispam: false, antiscam: false }); return groupCfg.get(g); };
const getCtx = (m) => { const x = m.message || {}; return x.extendedTextMessage?.contextInfo || x.imageMessage?.contextInfo || x.videoMessage?.contextInfo || {}; };
const extractText = (m) => { const x = m.message || {}; return (x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.videoMessage?.caption || '').trim(); };
const getTarget = (m, txt = '') => { const c = getCtx(m); if (c.mentionedJid?.length) return c.mentionedJid[0]; if (c.participant) return c.participant; const h = txt.replace(/\s+/g,'').match(/\+?(\d{8,15})/); return h ? `${h[1]}@s.whatsapp.net` : null; };
const safeCalc = (e) => { const c = e.replace(/[^0-9+\-*/().\s]/g,'').trim(); if (!c || c.length > 60) return null; try { const r = new Function(`"use strict";return(${c});`)(); return typeof r === 'number' && Number.isFinite(r) ? r : null; } catch { return null; } };
const localTime = (num) => { const m = [['242',1,'Brazzaville'],['243',1,'Kinshasa'],['237',1,'Cameroun'],['241',1,'Gabon'],['225',0,'Abidjan'],['221',0,'Dakar'],['229',1,'Bénin'],['228',0,'Togo'],['223',0,'Mali'],['33',1,'France']]; const h = m.find(([p]) => num.startsWith(p)); const tz = h ? h[1] : 0; const d = new Date(Date.now() + tz*3600000); return { hh: String(d.getUTCHours()).padStart(2,'0'), mm: String(d.getUTCMinutes()).padStart(2,'0'), label: h ? h[2] : 'UTC', tz }; };
const addMins = (tz, mins) => { const d = new Date(Date.now() + tz*3600000 + mins*60000); return `${String(d.getUTCHours()).padStart(2,'0')}:${String(d.getUTCMinutes()).padStart(2,'0')}`; };

const buildMenu = (name, isGroup, ms, vip) => `⚡ *NEXUS BOT PRIME-X v${VERSION}* ⚡
👤 ${name || 'Utilisateur'} · ${isGroup ? 'Groupe' : 'Privé'} · ${ms} ms
🧠 IA Groq : *${GROQ_API_KEY ? 'ACTIVE ✅' : 'Clé manquante ⚠️'}* · VIP : *${vip ? 'OUI 💎' : 'Standard'}*

👑 *UNIVERSEL* : .supreme <phrase>
🤖 *IA* : .ia · .roast [@u] · .papa <cas> · .resume <txt>
📌 *INFO* : .menu · .ping · .uptime · .status · .stats · .owner · .heure · .id · .pdp
🛡️ *GROUPE* : .tag · .tagall · .hidetag · .tagadmin · .groupe · .link · .revoke · .open · .close · .kick · .add · .promote · .demote
⚖️ *MODÉRATION* : .warn · .warns · .unwarn · .clearwarns · .mute · .unmute · .block · .unblock · .antilink · .antispam · .antiscam
💎 *VIP* : .vip · .setvip <num> <jours> · .delvip <num> · .viplist
🎮 *FUN* : .say · .calcul · .de · .pileface · .blague · .citation · .vv · .tournoi
👑 *Propriétaire :* ${OWNER_NAME}`;

function scheduleReconnect(phone, st, code) {
  if (st.reconnectTimer) { clearTimeout(st.reconnectTimer); st.reconnectTimer = null; }
  const dir = path.join(AUTH_BASE, phone);
  if (!fs.existsSync(path.join(dir, 'creds.json'))) return;
  if (st.reconnectAttempts >= 8) { console.log(`[${phone}] Max reconnect atteint (code ${code})`); return; }
  st.reconnectAttempts += 1;
  const delay = Math.min(30000, 2000 * Math.pow(2, st.reconnectAttempts - 1));
  st.reconnecting = true;
  console.log(`[${phone}] Reconnexion #${st.reconnectAttempts} dans ${delay}ms (code ${code})`);
  st.reconnectTimer = setTimeout(() => {
    st.reconnectTimer = null;
    st.reconnecting = false;
    createSession(phone, true).catch((e) => console.error(`[${phone}] Reconnect err:`, e?.message || e));
  }, delay);
}

async function createSession(phone, isReconnect = false) {
  const existing = sessions.get(phone);
  if (existing && existing.connected) return existing;
  const dir = path.join(AUTH_BASE, phone);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (existing?.sock) {
    try { existing.sock.ev.removeAllListeners(); existing.sock.end(); } catch {}
  }
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();
  const st = existing || {
    sock: null, connected: false, pairing: false, reconnecting: false,
    reconnectAttempts: 0, reconnectTimer: null, lastDisconnectCode: null,
    lastCode: null, lastCodeAt: 0, sentIds: new Set(), userJid: `${phone}@s.whatsapp.net`, welcomed: false
  };
  sessions.set(phone, st);

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    auth: state,
    markOnlineOnConnect: false,
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 25000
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
      st.connected = true;
      st.pairing = false;
      st.reconnecting = false;
      st.reconnectAttempts = 0;
      st.lastDisconnectCode = null;
      st.userJid = sock.user?.id || st.userJid;
      if (st.reconnectTimer) { clearTimeout(st.reconnectTimer); st.reconnectTimer = null; }
      if (!st.welcomed && !isReconnect) {
        st.welcomed = true;
        try { await sendSafe(st.userJid, { text: `✅ *NEXUS v${VERSION} CONNECTÉ !*\nIA Groq : *${GROQ_API_KEY ? 'ACTIVE' : 'clé manquante'}*\nReconnexion auto : *ACTIVE*\nTape *.menu* ou *.ia salut*` }); } catch {}
      }
      console.log(`[${phone}] Connecté (${st.userJid})`);
    } else if (connection === 'close') {
      st.connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      st.lastDisconnectCode = code ?? 'unknown';
      console.log(`[${phone}] Connexion fermée, code=${st.lastDisconnectCode}`);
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
        const text = extractText(msg); if (!text) continue;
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

        if (!text.startsWith(PREFIX)) continue;
        const parts = text.slice(1).trim().split(/\s+/), cmd = (parts[0] || '').toLowerCase(), arg = parts.slice(1).join(' ').trim(), t0 = Date.now();
        const reply = (txt, mentions) => sendSafe(jid, mentions ? { text: txt, mentions } : { text: txt }, { quoted: msg });
        const scheduleKick = async (target, mins) => {
          const t = localTime(jidToNum(target)), limit = addMins(t.tz, mins), tk = `${jid}:${jidToNum(target)}`;
          if (pendingTasks.has(tk)) clearTimeout(pendingTasks.get(tk).timer);
          await reply(`⏱️ @${jidToNum(target)}, expulsion dans *${mins} min* (à *${limit}*, ${t.label}).`, [target]);
          pendingTasks.set(tk, { timer: setTimeout(async () => { pendingTasks.delete(tk); try { await sendSafe(jid, { text: `🚪 Heure atteinte (${limit}) : expulsion de @${jidToNum(target)}.`, mentions: [target] }); await sleep(1000); await sock.groupParticipantsUpdate(jid, [target], 'remove'); } catch {} }, mins * 60000) });
        };

        if (cmd === 'ping') await reply(`⚡ *Pong !* ${Math.max(1, Date.now()-t0)} ms — v${VERSION}`);
        else if (cmd === 'uptime') await reply(`⏱️ Uptime : *${uptime()}*`);
        else if (cmd === 'status') await reply(`🟢 NEXUS v${VERSION} · IA : ${GROQ_API_KEY ? 'ACTIVE' : 'OFF'} · Auto-reconnect : ON · ${uptime()}`);
        else if (cmd === 'stats') await reply(`📊 *NEXUS v${VERSION}*\n⏱️ Uptime : *${uptime()}*\n🔌 Sessions actives : *${[...sessions.values()].filter((s)=>s.connected).length}*\n💎 Membres VIP : *${vipMap.size}*\n🧠 Modèle : *${GROQ_MODEL}*`);
        else if (cmd === 'owner') await reply(`👑 Propriétaire : *${OWNER_NAME}*`);
        else if (cmd === 'heure') { const t = localTime(phone); await reply(`🕒 ${t.label} : *${t.hh}:${t.mm}*`); }
        else if (cmd === 'id') { const tg = getTarget(msg, arg) || sender; await reply(`🆔 *${jidToNum(tg)}* (${tg})`); }
        else if (cmd === 'pdp') {
          const tg = getTarget(msg, arg) || sender;
          try { const url = await sock.profilePictureUrl(tg, 'image'); await sendSafe(jid, { image: { url }, caption: `🖼️ Photo de @${jidToNum(tg)}`, mentions: [tg] }); }
          catch { await reply('Photo de profil masquée ou indisponible.'); }
        } else if (cmd === 'menu' || cmd === 'help') await reply(buildMenu(msg.pushName || senderNum, isGroup, Math.max(1, Date.now()-t0), isOwner || isVip(senderNum)));
        else if (cmd === 'vip') {
          const tg = getTarget(msg, arg) || sender, n = jidToNum(tg);
          await reply(isOwner && tg === sender ? `👑 Tu es le *Propriétaire* (${OWNER_NAME}).` : isVip(n) ? `💎 @${n} est *VIP* (${vipDaysLeft(n)} j restants).` : `ℹ️ @${n} est en mode *Standard*.`, [tg]);
        } else if (cmd === 'setvip') {
          if (!isOwner) { await reply(`👑 Réservé à ${OWNER_NAME}.`); continue; }
          const rawNum = parts[1], days = Math.min(365, Math.max(1, parseInt(parts[2] || '30', 10) || 30));
          const n = cleanPhone(rawNum); if (n.length < 8) { await reply('Ex: *.setvip 242060000000 30*'); continue; }
          vipMap.set(n, Date.now() + days * 86400000); saveVip();
          await reply(`💎 *+${n}* activé *VIP* pour *${days} jour(s)* !`);
        } else if (cmd === 'delvip') {
          if (!isOwner) { await reply(`👑 Réservé à ${OWNER_NAME}.`); continue; }
          const n = cleanPhone(parts[1]); if (!n) { await reply('Ex: *.delvip 242060000000*'); continue; }
          vipMap.delete(n); saveVip(); await reply(`✅ *+${n}* retiré du VIP.`);
        } else if (cmd === 'viplist') {
          if (!isOwner) { await reply(`👑 Réservé à ${OWNER_NAME}.`); continue; }
          const list = [...vipMap.entries()].filter(([, e]) => e > Date.now()).map(([n, e], i) => `${i+1}. +${n} — ${Math.ceil((e-Date.now())/86400000)} j`);
          await reply(list.length ? `💎 *Membres VIP (${list.length})*\n${list.join('\n')}` : 'Aucun VIP actif.');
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
          if (!canAi(sender)) { await reply('⏳ Attends 3 secondes.'); continue; }
          try { await reply(await askGroq([{ role:'system', content:NEXUS_SYS }, { role:'user', content:arg }], 700, 0.7)); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (cmd === 'roast') {
          if (!canAi(sender)) { await reply('⏳ Attends 3 secondes.'); continue; }
          const tg = getTarget(msg, arg), who = tg ? `@${jidToNum(tg)}` : (arg || msg.pushName || 'lui');
          try { await reply(`🔥 *ROAST*\n${await askGroq([{ role:'system', content:NEXUS_SYS+' Clash amical drôle (2-3 lignes), zéro insulte.' }, { role:'user', content:`Roast gentil sur ${who}` }], 300, 0.9)}`, tg?[tg]:[]); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (cmd === 'papa') {
          if (!arg) { await reply('Ex: *.papa il dort toute la journée*'); continue; }
          if (!canAi(sender)) { await reply('⏳ Attends 3 secondes.'); continue; }
          try { await reply(`🛡️ *PAPA SÉCURITÉ*\n${await askGroq([{ role:'system', content:NEXUS_SYS+' Recadre comme un père drôle et malin (3-4 lignes).' }, { role:'user', content:arg }], 360, 0.85)}`); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (cmd === 'resume') {
          const q = getCtx(msg).quotedMessage, src = arg || q?.conversation || q?.extendedTextMessage?.text || '';
          if (!src) { await reply('Écris *.resume <texte>* ou réponds à un message.'); continue; }
          if (!canAi(sender)) { await reply('⏳ Attends 3 secondes.'); continue; }
          try { await reply(`📝 *RÉSUMÉ*\n${await askGroq([{ role:'system', content:'Résume en français en 3 points courts. Utilise *gras* (un seul astérisque).' }, { role:'user', content:src.slice(0,3000) }], 350, 0.3)}`); } catch (e) { await reply(`⚠️ ${e.message}`); }
        } else if (['tag','tagall','hidetag'].includes(cmd) && isGroup) {
          const m = await loadMeta(); if (!isSenderAdmin) { await reply('Admins uniquement.'); continue; }
          const all = m.participants.map((p) => p.id), note = arg || '📢 Annonce';
          await sendSafe(jid, { text: cmd === 'tagall' ? `${note}\n\n${all.map((p)=>`• @${jidToNum(p)}`).join('\n')}` : note, mentions: all });
        } else if (['tagadmin','admins'].includes(cmd) && isGroup) {
          const m = await loadMeta(), ads = m.participants.filter((p)=>p.admin).map((p)=>p.id);
          await reply(`${arg?arg+'\n\n':'*Admins :*\n'}${ads.map((p)=>`👑 @${jidToNum(p)}`).join('\n')}`, ads);
        } else if (cmd === 'groupe' && isGroup) {
          const m = await loadMeta(), c = getCfg(jid);
          await reply(`📋 *${m.subject}* (${m.participants.length})\nAntilink:${c.antilink?'ON':'OFF'} · Antispam:${c.antispam?'ON':'OFF'} · Antiscam:${c.antiscam?'ON':'OFF'}`);
        } else if (cmd === 'link' && isGroup) { await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; } await reply(`🔗 https://chat.whatsapp.com/${await sock.groupInviteCode(jid)}`); }
        else if (cmd === 'revoke' && isGroup) { await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; } await sock.groupRevokeInvite(jid); await reply('✅ Lien révoqué.'); }
        else if (['open','close','lockdown'].includes(cmd) && isGroup) { await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; } const cl = cmd==='close'||(cmd==='lockdown'&&arg.toLowerCase()!=='off'); await sock.groupSettingUpdate(jid, cl?'announcement':'not_announcement'); await reply(cl?'🔒 Groupe fermé.':'🔓 Groupe ouvert.'); }
        else if (['kick','ban'].includes(cmd) && isGroup) {
          const m = await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
          if (sameJid(tg, st.userJid) || m.participants.find((p)=>sameJid(p.id,tg))?.admin) { await reply('🛡️ Cible protégée.'); continue; }
          await sleep(1000); await sock.groupParticipantsUpdate(jid, [tg], 'remove'); await reply(`🚪 @${jidToNum(tg)} expulsé.`, [tg]);
        } else if (cmd === 'add' && isGroup) {
          await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const n = cleanPhone(arg); if (n.length<8) { await reply('Ex: *.add 242060000000*'); continue; }
          await sleep(1000); await sock.groupParticipantsUpdate(jid, [`${n}@s.whatsapp.net`], 'add'); await reply(`➕ Invitation envoyée à +${n}.`);
        } else if (['promote','demote'].includes(cmd) && isGroup) {
          await loadMeta(); if (!isSenderAdmin||!isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
          await sleep(1000); await sock.groupParticipantsUpdate(jid, [tg], cmd); await reply(cmd==='promote'?`👑 @${jidToNum(tg)} admin.`:`📉 @${jidToNum(tg)} retiré.`, [tg]);
        } else if (cmd === 'warn' && isGroup) {
          const m = await loadMeta(); if (!isSenderAdmin) { await reply('Admins uniquement.'); continue; }
          const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
          if (sameJid(tg, st.userJid) || m.participants.find((p)=>sameJid(p.id,tg))?.admin) { await reply('🛡️ Protégé.'); continue; }
          const k = `${jid}:${jidToNum(tg)}`, c = (warnsMap.get(k)||0)+1; warnsMap.set(k, c);
          if (c>=5 && isBotAdmin) { await reply(`⛔ @${jidToNum(tg)} à *5/5*. Expulsion.`, [tg]); await sleep(1200); await sock.groupParticipantsUpdate(jid, [tg], 'remove'); warnsMap.delete(k); }
          else await reply(`⚠️ Avertissement *${c}/5* pour @${jidToNum(tg)}.`, [tg]);
        } else if (cmd === 'warns' && isGroup) { const tg = getTarget(msg, arg)||sender; await reply(`📋 @${jidToNum(tg)} : *${warnsMap.get(`${jid}:${jidToNum(tg)}`)||0}/5*`, [tg]); }
        else if (['unwarn','clearwarns'].includes(cmd) && isGroup) {
          await loadMeta(); if (!isSenderAdmin) { await reply('Admins uniquement.'); continue; }
          const tg = getTarget(msg, arg); if (!tg) { await reply('Mentionne la personne.'); continue; }
          const k = `${jid}:${jidToNum(tg)}`;
          if (cmd==='clearwarns') { warnsMap.delete(k); await reply(`✨ @${jidToNum(tg)} à *0/5*.`, [tg]); }
          else { const c = Math.max(0,(warnsMap.get(k)||0)-1); warnsMap.set(k,c); await reply(`🤝 @${jidToNum(tg)} à *${c}/5*.`, [tg]); }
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
        } else if (['antilink','antispam','antiscam'].includes(cmd) && isGroup) {
          await loadMeta(); if (!isSenderAdmin) continue; const c = getCfg(jid), v = arg.toLowerCase();
          c[cmd] = (v==='on'||v==='off') ? v==='on' : !c[cmd]; await reply(`⚙️ *${cmd}* : *${c[cmd]?'ON':'OFF'}*`);
        } else if (cmd === 'supreme') {
          if (!isOwner) { await reply(`👑 Réservé à ${OWNER_NAME}.`); continue; }
          if (!arg) { await reply('Ex: *.supreme explique-moi le bitcoin* ou *.supreme expulse @u dans 2 min*'); continue; }
          const low = arg.toLowerCase(), tg = getTarget(msg, arg), dm = low.match(/dans\s+(\d+)\s*min/), dMins = dm ? Math.min(60, Math.max(0, +dm[1])) : 0;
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
              const sys = `Cerveau de .supreme (${OWNER_NAME}). Réponds UNIQUEMENT en JSON valide (sans markdown): {"action":"reply"|"announce"|"close"|"open"|"warn"|"kick"|"cancel"|"block"|"link"|"tagall","text":"réponse drôle en français avec *gras*","delayMins":0}. zone=${isGroup?'groupe':'privé'}, cible=${tg?'oui':'non'}. Refuse ajout forcé ou spam privé (action="reply").`;
              const raw = await askGroq([{ role:'system', content:sys }, { role:'user', content:arg }], 900, 0.45);
              const it = parseJson(raw);
              if (!it) { await reply(waFormat(raw).slice(0, 1800)); continue; }
              const txt = waFormat(it.text || ''), mins = Math.min(60, Math.max(0, +it.delayMins || dMins || 0));
              if (it.action==='close'&&isGroup) { await loadMeta(); if (isBotAdmin) { await sock.groupSettingUpdate(jid,'announcement'); await reply(txt||'🔒 Groupe fermé.'); } else await reply('Bot non admin.'); }
              else if (it.action==='open'&&isGroup) { await loadMeta(); if (isBotAdmin) { await sock.groupSettingUpdate(jid,'not_announcement'); await reply(txt||'🔓 Groupe ouvert.'); } else await reply('Bot non admin.'); }
              else if (it.action==='announce'&&isGroup&&txt) await sendSafe(jid, { text:`📢 *ANNONCE*\n${txt}` });
              else if (it.action==='link'&&isGroup) { await loadMeta(); if (isBotAdmin) await reply(`🔗 https://chat.whatsapp.com/${await sock.groupInviteCode(jid)}`); else await reply('Bot non admin.'); }
              else if (it.action==='tagall'&&isGroup) { const m = await loadMeta(), all = m.participants.map((p)=>p.id); await sendSafe(jid, { text: txt || '📢 Annonce', mentions: all }); }
              else if (it.action==='warn'&&isGroup&&tg) { const k=`${jid}:${jidToNum(tg)}`, c=(warnsMap.get(k)||0)+1; warnsMap.set(k,c); await reply(`⚠️ *${c}/5* pour @${jidToNum(tg)}.\n${txt}`,[tg]); }
              else if (it.action==='kick'&&isGroup&&tg) { const m=await loadMeta(); if (isBotAdmin && !sameJid(tg,st.userJid) && !m.participants.find((p)=>sameJid(p.id,tg))?.admin) { if (mins>0) await scheduleKick(tg,mins); else { await sleep(1000); await sock.groupParticipantsUpdate(jid,[tg],'remove'); await reply(txt||`🚪 @${jidToNum(tg)} expulsé.`,[tg]); } } else await reply('Action impossible (admin requis / cible protégée).'); }
              else if (it.action==='block'&&!isGroup) { await reply(txt||'🔒 Bloqué.'); await sleep(800); await sock.updateBlockStatus(jid,'block'); }
              else await reply(txt || '✅ Fait.');
            } catch (e) { await reply(`⚠️ ${e.message}`); }
          }
        }
      } catch (err) { console.error('msg err:', err?.message || err); }
    }
  });
  return st;
}

app.get('/pair', async (req, res) => {
  const phone = cleanPhone(req.query.phone);
  if (phone.length < 8 || phone.length > 15) return res.status(400).json({ success: false, error: 'Numéro invalide.' });
  try {
    const st = await createSession(phone, false);
    if (st.connected) return res.json({ success: true, alreadyConnected: true });
    if (st.pairing) return res.status(409).json({ success: false, error: 'Demande en cours.' });
    if (st.lastCode && Date.now() - st.lastCodeAt < 25000) return res.json({ success: true, code: st.lastCode });
    st.pairing = true; await sleep(1800);
    const code = await st.sock.requestPairingCode(phone);
    st.lastCode = code; st.lastCodeAt = Date.now(); st.pairing = false;
    res.json({ success: true, code });
  } catch (e) {
    const s = sessions.get(phone); if (s) s.pairing = false;
    res.status(500).json({ success: false, error: 'Erreur pairing.' });
  }
});

app.get('/status', (req, res) => {
  const phone = cleanPhone(req.query.phone);
  if (phone) {
    const s = sessions.get(phone);
    return res.json({
      ok: true,
      connected: Boolean(s?.connected),
      reconnecting: Boolean(s?.reconnecting),
      lastDisconnectCode: s?.lastDisconnectCode ?? null,
      version: VERSION,
      aiEnabled: Boolean(GROQ_API_KEY)
    });
  }
  res.json({
    ok: true,
    version: VERSION,
    aiEnabled: Boolean(GROQ_API_KEY),
    autoReconnect: true,
    uptime: uptime(),
    vipCount: vipMap.size,
    activeSessions: [...sessions.values()].filter((s) => s.connected).length
  });
});

app.get('/', (_req, res) => res.send(`NEXUS BOT PRIME-X v${VERSION} — IA Groq ${GROQ_API_KEY ? 'ACTIVE' : 'clé manquante'} · Auto-reconnect ON !`));

loadVip();
app.listen(PORT, () => {
  console.log(`NEXUS v${VERSION} port ${PORT}`);
  try {
    fs.readdirSync(AUTH_BASE).forEach((entry) => {
      if (/^\d{8,15}$/.test(entry) && fs.existsSync(path.join(AUTH_BASE, entry, 'creds.json'))) {
        console.log(`Restauration session ${entry}...`);
        createSession(entry, true).catch(() => {});
      }
    });
  } catch {}
});
