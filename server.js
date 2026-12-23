const express = require('express');
const cors = require('cors');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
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
const VERSION = '2.3.0';
const PREFIX = '.';
const OWNER_NAME = '[GG] Nexus';
const AUTH_BASE = '/tmp/nexus_sessions';
const startTime = Date.now();

if (!fs.existsSync(AUTH_BASE)) fs.mkdirSync(AUTH_BASE, { recursive: true });

// Sessions et mémoires (sur Render gratuit, tout repart à zéro au redémarrage)
const sessions = new Map();     // phone -> { sock, connected, pairing, lastCode, lastCodeAt, sentIds, userJid }
const warnsMap = new Map();     // `${groupId}:${userJid}` -> count
const mutedMap = new Map();     // `${groupId}:${userJid}` -> { strikes, by }
const groupCfg = new Map();     // groupId -> { antilink, antispam, antiscam, lockdown }
const spamTrack = new Map();    // `${groupId}:${userJid}` -> [timestamps]
const pendingTasks = new Map(); // taskKey -> { timer, desc, target, groupId }
const tournaments = new Map();  // groupId -> { name, players: [] }

const JOKES = [
  'Pourquoi les plongeurs plongent-ils en arrière ? Parce que sinon ils tombent dans le bateau.',
  'Quel est le comble pour un électricien ? De ne pas être au courant.',
  'Un informaticien ne bronze jamais : il reste toujours devant la fenêtre… Windows.',
  'Pourquoi le serveur est fatigué ? Parce qu’il a trop de requêtes en attente.'
];

const QUOTES = [
  '« La discipline bat le talent quand le talent ne travaille pas. »',
  '« Un vrai boss garde son calme même quand le groupe s’enflamme. »',
  '« Mieux vaut une action propre qu’un spam qui fait sauter le numéro. »',
  '« L’humour calme les conflits, le respect les empêche. »'
];

const SCAM_KEYWORDS = [
  'diamant gratuit', 'diamants gratuits', 'free diamonds',
  'echange compte', 'échange compte', 'vends mon compte',
  'compte free fire gratuit', 'gagner des diamants', 'pirater un compte'
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanPhone = (raw) => String(raw || '').replace(/[^0-9]/g, '');
const jidToNum = (jid) => String(jid || '').split('@')[0].split(':')[0];
const sameJid = (a, b) => jidToNum(a) === jidToNum(b);

function formatUptime() {
  const s = Math.floor((Date.now() - startTime) / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m ${s % 60}s`;
}

function getCfg(groupId) {
  if (!groupCfg.has(groupId)) {
    groupCfg.set(groupId, { antilink: false, antispam: false, antiscam: false, lockdown: false });
  }
  return groupCfg.get(groupId);
}

function extractText(msg) {
  const m = msg.message || {};
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

function getContextInfo(msg) {
  const m = msg.message || {};
  return (
    m.extendedTextMessage?.contextInfo ||
    m.imageMessage?.contextInfo ||
    m.videoMessage?.contextInfo ||
    {}
  );
}

function getTargetJid(msg, fallbackText = '') {
  const ctx = getContextInfo(msg);
  if (ctx.mentionedJid && ctx.mentionedJid.length > 0) return ctx.mentionedJid[0];
  if (ctx.participant) return ctx.participant;
  const match = fallbackText.replace(/\s+/g, '').match(/\+?(\d{8,15})/);
  return match ? `${match[1]}@s.whatsapp.net` : null;
}

function safeCalc(expr) {
  const cleaned = expr.replace(/[^0-9+\-*/().\s]/g, '').trim();
  if (!cleaned || cleaned.length > 60) return null;
  if (!/^[\d+\-*/().\s]+$/.test(cleaned)) return null;
  try {
    const fn = new Function(`"use strict"; return (${cleaned});`);
    const result = fn();
    if (typeof result !== 'number' || !Number.isFinite(result)) return null;
    return result;
  } catch {
    return null;
  }
}

function localTimeByPhone(num) {
  const offsets = [
    ['242', 1, 'Brazzaville'], ['243', 1, 'Kinshasa'], ['237', 1, 'Cameroun'],
    ['241', 1, 'Gabon'], ['225', 0, 'Abidjan'], ['221', 0, 'Dakar'],
    ['229', 1, 'Bénin'], ['228', 0, 'Togo'], ['223', 0, 'Mali'],
    ['226', 0, 'Burkina'], ['33', 1, 'France'], ['212', 1, 'Maroc']
  ];
  const hit = offsets.find(([code]) => num.startsWith(code));
  const tz = hit ? hit[1] : 0;
  const label = hit ? hit[2] : 'UTC';
  const now = new Date(Date.now() + tz * 3600 * 1000);
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mm = String(now.getUTCMinutes()).padStart(2, '0');
  return { hh, mm, label, tz };
}

function addMinutes(offsetHours, mins) {
  const t = new Date(Date.now() + offsetHours * 3600 * 1000 + mins * 60 * 1000);
  return `${String(t.getUTCHours()).padStart(2, '0')}:${String(t.getUTCMinutes()).padStart(2, '0')}`;
}

function buildMenu(name, isGroup, pingMs) {
  return `╔══════════════════════════╗
   ⚡ *NEXUS BOT PRIME-X v${VERSION}* ⚡
╚══════════════════════════╝
👤 *Demandeur :* ${name || 'Utilisateur'}
📍 *Zone :* ${isGroup ? 'Groupe' : 'Message privé'}
🟢 *Statut :* En ligne
⚡ *Vitesse :* ${pingMs} ms
⏱️ *Uptime :* ${formatUptime()}

👑 *COMMANDE UNIVERSELLE*
• .supreme <phrase en français>

📌 *GÉNÉRAL*
• .menu · .ping · .uptime · .status · .owner · .heure · .help

🛡️ *GROUPE*
• .tag · .tagall · .hidetag · .tagadmin · .admins · .groupe
• .link · .revoke · .open · .close
• .kick · .add · .promote · .demote

⚖️ *MODÉRATION & SÉCURITÉ*
• .warn · .warns · .unwarn · .clearwarns · .ban
• .mute · .unmute · .lockdown · .block · .unblock
• .antilink on/off · .antispam on/off · .antiscam on/off

🎮 *FUN, OUTILS & TOURNOIS*
• .say · .calcul · .de · .pileface · .blague · .citation · .vv
• .tournoi create/join/list

👑 *Maître & Propriétaire :* ${OWNER_NAME}
« De l'humour, du respect, et du répondant. »`;
}

async function createSession(phone) {
  const existing = sessions.get(phone);
  if (existing && existing.connected) return existing;

  const sessionDir = path.join(AUTH_BASE, phone);
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
  const { version } = await fetchLatestBaileysVersion();

  const stateObj = existing || {
    sock: null,
    connected: false,
    pairing: false,
    lastCode: null,
    lastCodeAt: 0,
    sentIds: new Set(),
    userJid: `${phone}@s.whatsapp.net`
  };
  sessions.set(phone, stateObj);

  const sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    auth: state,
    markOnlineOnConnect: false
  });
  stateObj.sock = sock;

  const sendSafe = async (jid, content, opts = {}) => {
    const sent = await sock.sendMessage(jid, content, opts);
    if (sent?.key?.id) {
      stateObj.sentIds.add(sent.key.id);
      if (stateObj.sentIds.size > 200) {
        const first = stateObj.sentIds.values().next().value;
        stateObj.sentIds.delete(first);
      }
    }
    return sent;
  };

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      stateObj.connected = true;
      stateObj.pairing = false;
      stateObj.userJid = sock.user?.id || stateObj.userJid;
      try {
        await sendSafe(stateObj.userJid, {
          text: `✅ *NEXUS BOT PRIME-X v${VERSION} CONNECTÉ !*\n\nTape *.menu* ou *.ping* pour tester.\n⚠️ Utilise un numéro secondaire pour les tests.`
        });
      } catch {}
    } else if (connection === 'close') {
      stateObj.connected = false;
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        fs.rmSync(sessionDir, { recursive: true, force: true });
        sessions.delete(phone);
      } else if (code === 515) {
        await sleep(2000);
        createSession(phone).catch(() => {});
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try {
        if (!msg.message) continue;
        if (msg.key.id && stateObj.sentIds.has(msg.key.id)) continue;

        const jid = msg.key.remoteJid;
        if (!jid || jid === 'status@broadcast') continue;

        const isGroup = jid.endsWith('@g.us');
        const sender = isGroup ? (msg.key.participant || '') : jid;
        const isOwner = Boolean(msg.key.fromMe) || sameJid(sender, stateObj.userJid);
        const senderName = msg.pushName || jidToNum(sender);
        const text = extractText(msg);
        if (!text) continue;

        // Infos groupe si nécessaire
        let meta = null;
        let isSenderAdmin = isOwner;
        let isBotAdmin = false;
        const loadMeta = async () => {
          if (!isGroup) return null;
          if (meta) return meta;
          meta = await sock.groupMetadata(jid);
          const participants = meta.participants || [];
          const me = participants.find((p) => sameJid(p.id, stateObj.userJid));
          const them = participants.find((p) => sameJid(p.id, sender));
          isBotAdmin = Boolean(me && (me.admin === 'admin' || me.admin === 'superadmin'));
          isSenderAdmin = isOwner || Boolean(them && (them.admin === 'admin' || them.admin === 'superadmin'));
          return meta;
        };

        // Modération passive en groupe (sans boucle de suppression)
        if (isGroup && !isOwner) {
          const cfg = getCfg(jid);
          const lower = text.toLowerCase();

          // Utilisateur sous .mute groupe
          const muteKey = `${jid}:${jidToNum(sender)}`;
          if (mutedMap.has(muteKey)) {
            await loadMeta();
            if (!isSenderAdmin && isBotAdmin) {
              const info = mutedMap.get(muteKey);
              info.strikes += 1;
              if (info.strikes === 1) {
                await sendSafe(jid, {
                  text: `⚠️ @${jidToNum(sender)}, tu es sous restriction *.mute*. Si tu continues d’écrire, tu seras expulsé du groupe.`,
                  mentions: [sender]
                });
              } else if (info.strikes >= 2) {
                await sendSafe(jid, {
                  text: `🚪 @${jidToNum(sender)} a continué malgré la restriction. Expulsion.`,
                  mentions: [sender]
                });
                await sleep(1200);
                await sock.groupParticipantsUpdate(jid, [sender], 'remove');
                mutedMap.delete(muteKey);
              }
              continue;
            }
          }

          // Anti-lien simple (alerte + avertissement)
          if (cfg.antilink && /(https?:\/\/|chat\.whatsapp\.com\/)/i.test(text)) {
            await loadMeta();
            if (!isSenderAdmin) {
              await sendSafe(jid, {
                text: `🔗 *Lien détecté* (@${jidToNum(sender)}). Les liens ne sont pas autorisés dans ce groupe.`,
                mentions: [sender]
              });
              continue;
            }
          }

          // Anti-spam simple (5 messages en 6 secondes -> 1 alerte puis expulsion si admin)
          if (cfg.antispam) {
            const key = `${jid}:${jidToNum(sender)}`;
            const now = Date.now();
            const arr = (spamTrack.get(key) || []).filter((t) => now - t < 6000);
            arr.push(now);
            spamTrack.set(key, arr);
            if (arr.length >= 6) {
              spamTrack.delete(key);
              await loadMeta();
              if (!isSenderAdmin && isBotAdmin) {
                await sendSafe(jid, {
                  text: `🛑 *Anti-spam* : @${jidToNum(sender)} envoie trop de messages. Expulsion.`,
                  mentions: [sender]
                });
                await sleep(1200);
                await sock.groupParticipantsUpdate(jid, [sender], 'remove');
                continue;
              }
            }
          }

          // Anti-arnaque (interpellation publique + ultimatum horodaté)
          if (cfg.antiscam && SCAM_KEYWORDS.some((kw) => lower.includes(kw))) {
            await loadMeta();
            if (!isSenderAdmin) {
              const t = localTimeByPhone(jidToNum(sender));
              const limit = addMinutes(t.tz, 2);
              await sendSafe(jid, {
                text: `🛡️ *PAPA SÉCURITÉ — VÉRIFICATION*\n@${jidToNum(sender)}, ton message contient un terme suspect d’échange/diamants.\n\nIl est *${t.hh}:${t.mm}* (${t.label}). Merci d’expliquer clairement avant *${limit}*.\n_(Nexus ne gère ni argent ni identifiants de jeu.)_`,
                mentions: [sender]
              });
              continue;
            }
          }
        }

        if (!text.startsWith(PREFIX)) continue;
        const body = text.slice(PREFIX.length).trim();
        if (!body) continue;

        const parts = body.split(/\s+/);
        const cmd = parts[0].toLowerCase();
        const argStr = parts.slice(1).join(' ').trim();
        const t0 = Date.now();

        const reply = (txt, mentions) =>
          sendSafe(jid, mentions ? { text: txt, mentions } : { text: txt }, { quoted: msg });

        // === GÉNÉRAL ===
        if (cmd === 'ping') {
          await reply(`⚡ *Pong !* ${Math.max(1, Date.now() - t0)} ms — Nexus v${VERSION}`);
        } else if (cmd === 'uptime') {
          await reply(`⏱️ *Uptime :* ${formatUptime()}`);
        } else if (cmd === 'status') {
          await reply(`🟢 *NEXUS BOT PRIME-X v${VERSION}*\nSession active · Uptime : ${formatUptime()}`);
        } else if (cmd === 'owner') {
          await reply(`👑 *Maître & Propriétaire :* ${OWNER_NAME}`);
        } else if (cmd === 'heure') {
          const t = localTimeByPhone(phone);
          await reply(`🕒 Heure (${t.label}) : *${t.hh}:${t.mm}*`);
        } else if (cmd === 'menu' || cmd === 'help') {
          await reply(buildMenu(senderName, isGroup, Math.max(1, Date.now() - t0)));
        }

        // === FUN & OUTILS ===
        else if (cmd === 'say') {
          if (!argStr) await reply('Utilisation : *.say <texte>*');
          else await reply(argStr);
        } else if (cmd === 'blague') {
          await reply(`😂 ${JOKES[Math.floor(Math.random() * JOKES.length)]}`);
        } else if (cmd === 'citation') {
          await reply(`💡 ${QUOTES[Math.floor(Math.random() * QUOTES.length)]}`);
        } else if (cmd === 'de') {
          await reply(`🎲 Résultat du dé : *${Math.floor(Math.random() * 6) + 1}*`);
        } else if (cmd === 'pileface') {
          await reply(`🪙 Résultat : *${Math.random() < 0.5 ? 'PILE' : 'FACE'}*`);
        } else if (cmd === 'calcul') {
          const r = safeCalc(argStr);
          await reply(r === null ? 'Calcul invalide. Exemple : *.calcul 12*5*' : `🧮 Résultat : *${r}*`);
        } else if (cmd === 'vv') {
          const quoted = getContextInfo(msg).quotedMessage;
          const vo = quoted?.viewOnceMessageV2?.message || quoted?.viewOnceMessage?.message || quoted;
          const img = vo?.imageMessage;
          const vid = vo?.videoMessage;
          if (!img && !vid) {
            await reply('Réponds à un message vue unique avec *.vv*.');
          } else {
            const kind = img ? 'image' : 'video';
            const stream = await downloadContentFromMessage(img || vid, kind);
            let buf = Buffer.from([]);
            for await (const chunk of stream) buf = Buffer.concat([buf, chunk]);
            await sendSafe(jid, img ? { image: buf, caption: '🔓 Vue unique récupérée' } : { video: buf, caption: '🔓 Vue unique récupérée' });
          }
        }

        // === TOURNOIS (texte simple) ===
        else if (cmd === 'tournoi') {
          if (!isGroup) { await reply('À utiliser dans un groupe.'); continue; }
          const sub = (parts[1] || '').toLowerCase();
          if (sub === 'create') {
            const name = parts.slice(2).join(' ') || 'Tournoi Nexus';
            tournaments.set(jid, { name, players: [] });
            await reply(`🎮 Tournoi *${name}* créé !\nTape *.tournoi join* pour s’inscrire.`);
          } else if (sub === 'join') {
            const t = tournaments.get(jid);
            if (!t) { await reply('Aucun tournoi ouvert. Crée-le avec *.tournoi create <nom>*.'); continue; }
            if (t.players.includes(sender)) { await reply('Tu es déjà inscrit !'); continue; }
            t.players.push(sender);
            await reply(`✅ @${jidToNum(sender)} inscrit à *${t.name}* (${t.players.length} joueurs).`, [sender]);
          } else {
            const t = tournaments.get(jid);
            if (!t) { await reply('Utilisation : *.tournoi create <nom>* | *.tournoi join* | *.tournoi list*'); continue; }
            const list = t.players.map((p, i) => `${i + 1}. @${jidToNum(p)}`).join('\n') || 'Aucun inscrit.';
            await reply(`🏆 *${t.name}*\n${list}`, t.players);
          }
        }

        // === GROUPE ===
        else if (cmd === 'tag' || cmd === 'tagall' || cmd === 'hidetag') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          const m = await loadMeta();
          if (!isSenderAdmin) { await reply('Réservé aux administrateurs.'); continue; }
          const all = m.participants.map((p) => p.id);
          const note = argStr || '📢 Annonce du groupe';
          if (cmd === 'hidetag' || cmd === 'tag') {
            await sendSafe(jid, { text: note, mentions: all });
          } else {
            const lines = all.map((p) => `• @${jidToNum(p)}`).join('\n');
            await sendSafe(jid, { text: `${note}\n\n${lines}`, mentions: all });
          }
        } else if (cmd === 'tagadmin' || cmd === 'admins') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          const m = await loadMeta();
          const admins = m.participants.filter((p) => p.admin).map((p) => p.id);
          const lines = admins.map((p) => `👑 @${jidToNum(p)}`).join('\n');
          await reply(`${argStr ? argStr + '\n\n' : '*Administrateurs :*\n'}${lines}`, admins);
        } else if (cmd === 'groupe') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          const m = await loadMeta();
          const cfg = getCfg(jid);
          await reply(`📋 *${m.subject}*\n👥 Membres : ${m.participants.length}\n🔗 Antilink : ${cfg.antilink ? 'ON' : 'OFF'}\n🛑 Antispam : ${cfg.antispam ? 'ON' : 'OFF'}\n🛡️ Antiscam : ${cfg.antiscam ? 'ON' : 'OFF'}`);
        } else if (cmd === 'link') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          await loadMeta();
          if (!isSenderAdmin || !isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const code = await sock.groupInviteCode(jid);
          await reply(`🔗 https://chat.whatsapp.com/${code}`);
        } else if (cmd === 'revoke') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          await loadMeta();
          if (!isSenderAdmin || !isBotAdmin) { await reply('Droits admin requis.'); continue; }
          await sock.groupRevokeInvite(jid);
          await reply('✅ Lien d’invitation révoqué.');
        } else if (cmd === 'open' || cmd === 'close' || cmd === 'lockdown') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          await loadMeta();
          if (!isSenderAdmin || !isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const closeMode = cmd === 'close' || (cmd === 'lockdown' && argStr.toLowerCase() !== 'off');
          await sock.groupSettingUpdate(jid, closeMode ? 'announcement' : 'not_announcement');
          await reply(closeMode ? '🔒 Groupe fermé (admins uniquement).' : '🔓 Groupe ouvert à tous.');
        } else if (cmd === 'kick' || cmd === 'ban') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          const m = await loadMeta();
          if (!isSenderAdmin || !isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const target = getTargetJid(msg, argStr);
          if (!target) { await reply('Mentionne ou réponds à la personne.'); continue; }
          const tp = m.participants.find((p) => sameJid(p.id, target));
          if (sameJid(target, stateObj.userJid) || tp?.admin) {
            await reply('🛡️ Impossible d’expulser le propriétaire ou un administrateur.');
            continue;
          }
          await sleep(1000);
          await sock.groupParticipantsUpdate(jid, [target], 'remove');
          await reply(`🚪 @${jidToNum(target)} a été expulsé.`, [target]);
        } else if (cmd === 'add') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          await loadMeta();
          if (!isSenderAdmin || !isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const num = cleanPhone(argStr);
          if (num.length < 8) { await reply('Exemple : *.add 242060000000*'); continue; }
          await sleep(1000);
          await sock.groupParticipantsUpdate(jid, [`${num}@s.whatsapp.net`], 'add');
          await reply(`➕ Invitation traitée pour +${num}.`);
        } else if (cmd === 'promote' || cmd === 'demote') {
          if (!isGroup) { await reply('Commande réservée aux groupes.'); continue; }
          await loadMeta();
          if (!isSenderAdmin || !isBotAdmin) { await reply('Droits admin requis.'); continue; }
          const target = getTargetJid(msg, argStr);
          if (!target) { await reply('Mentionne ou réponds à la personne.'); continue; }
          await sleep(1000);
          await sock.groupParticipantsUpdate(jid, [target], cmd);
          await reply(cmd === 'promote' ? `👑 @${jidToNum(target)} est maintenant admin.` : `📉 @${jidToNum(target)} n’est plus admin.`, [target]);
        }

        // === MODÉRATION ===
        else if (cmd === 'warn') {
          if (!isGroup) { await reply('À utiliser dans un groupe.'); continue; }
          const m = await loadMeta();
          if (!isSenderAdmin) { await reply('Réservé aux administrateurs.'); continue; }
          const target = getTargetJid(msg, argStr);
          if (!target) { await reply('Mentionne la personne à avertir.'); continue; }
          const tp = m.participants.find((p) => sameJid(p.id, target));
          if (sameJid(target, stateObj.userJid) || tp?.admin) {
            await reply('🛡️ Le propriétaire et les admins sont protégés.');
            continue;
          }
          const key = `${jid}:${jidToNum(target)}`;
          const count = (warnsMap.get(key) || 0) + 1;
          warnsMap.set(key, count);
          if (count >= 5 && isBotAdmin) {
            await reply(`⛔ @${jidToNum(target)} a atteint *5/5* avertissements. Expulsion.`, [target]);
            await sleep(1200);
            await sock.groupParticipantsUpdate(jid, [target], 'remove');
            warnsMap.delete(key);
          } else {
            await reply(`⚠️ Avertissement *${count}/5* pour @${jidToNum(target)}. Respire un coup et respecte le groupe !`, [target]);
          }
        } else if (cmd === 'warns') {
          if (!isGroup) { await reply('À utiliser dans un groupe.'); continue; }
          const target = getTargetJid(msg, argStr) || sender;
          const count = warnsMap.get(`${jid}:${jidToNum(target)}`) || 0;
          await reply(`📋 Casier de @${jidToNum(target)} : *${count}/5* avertissement(s).`, [target]);
        } else if (cmd === 'unwarn') {
          if (!isGroup) { await reply('À utiliser dans un groupe.'); continue; }
          await loadMeta();
          if (!isSenderAdmin) { await reply('Réservé aux administrateurs.'); continue; }
          const target = getTargetJid(msg, argStr);
          if (!target) { await reply('Mentionne la personne.'); continue; }
          const key = `${jid}:${jidToNum(target)}`;
          const count = Math.max(0, (warnsMap.get(key) || 0) - 1);
          warnsMap.set(key, count);
          await reply(`🤝 Pardon accordé : @${jidToNum(target)} est maintenant à *${count}/5*.`, [target]);
        } else if (cmd === 'clearwarns') {
          if (!isGroup) { await reply('À utiliser dans un groupe.'); continue; }
          await loadMeta();
          if (!isSenderAdmin) { await reply('Réservé aux administrateurs.'); continue; }
          const target = getTargetJid(msg, argStr);
          if (!target) { await reply('Mentionne la personne.'); continue; }
          warnsMap.delete(`${jid}:${jidToNum(target)}`);
          await reply(`✨ Compteur remis à zéro (*0/5*) pour @${jidToNum(target)}.`, [target]);
        } else if (cmd === 'mute') {
          if (!isGroup) {
            if (!isOwner) { await reply('Action réservée au propriétaire.'); continue; }
            await reply('🔒 Contact bloqué (mode privé sécurisé).');
            await sleep(800);
            await sock.updateBlockStatus(jid, 'block');
          } else {
            const m = await loadMeta();
            if (!isSenderAdmin) { await reply('Réservé aux administrateurs.'); continue; }
            const target = getTargetJid(msg, argStr);
            if (!target) { await reply('Mentionne ou réponds à la personne.'); continue; }
            const tp = m.participants.find((p) => sameJid(p.id, target));
            if (sameJid(target, stateObj.userJid) || tp?.admin) {
              await reply('🛡️ Impossible de restreindre le propriétaire ou un admin.');
              continue;
            }
            mutedMap.set(`${jid}:${jidToNum(target)}`, { strikes: 0, by: sender });
            await reply(`🔇 @${jidToNum(target)} est sous restriction *.mute*.\nS’il insiste, il sera averti puis expulsé (aucune suppression en boucle).`, [target]);
          }
        } else if (cmd === 'unmute') {
          if (!isGroup) {
            if (!isOwner) { await reply('Action réservée au propriétaire.'); continue; }
            await sock.updateBlockStatus(jid, 'unblock');
            await reply('🔓 Contact débloqué.');
          } else {
            await loadMeta();
            if (!isSenderAdmin) { await reply('Réservé aux administrateurs.'); continue; }
            const target = getTargetJid(msg, argStr);
            if (!target) { await reply('Mentionne ou réponds à la personne.'); continue; }
            mutedMap.delete(`${jid}:${jidToNum(target)}`);
            await reply(`✅ Restriction levée pour @${jidToNum(target)}.`, [target]);
          }
        } else if (cmd === 'block' || cmd === 'unblock') {
          if (!isOwner) { await reply('Réservé au propriétaire.'); continue; }
          const target = getTargetJid(msg, argStr) || (!isGroup ? jid : null);
          if (!target) { await reply('Indique un numéro ou utilise en privé.'); continue; }
          await sock.updateBlockStatus(target, cmd);
          await reply(cmd === 'block' ? `🔒 Contact bloqué.` : `🔓 Contact débloqué.`);
        } else if (['antilink', 'antispam', 'antiscam'].includes(cmd)) {
          if (!isGroup) { await reply('À utiliser dans un groupe.'); continue; }
          await loadMeta();
          if (!isSenderAdmin) { await reply('Réservé aux administrateurs.'); continue; }
          const cfg = getCfg(jid);
          const v = argStr.toLowerCase();
          if (v === 'on' || v === 'off') cfg[cmd] = v === 'on';
          else cfg[cmd] = !cfg[cmd];
          await reply(`⚙️ *${cmd}* : *${cfg[cmd] ? 'ACTIVÉ' : 'DÉSACTIVÉ'}*`);
        }

        // === .SUPREME (langage naturel simple, propriétaire uniquement) ===
        else if (cmd === 'supreme') {
          if (!isOwner) { await reply(`👑 La commande *.supreme* est réservée à ${OWNER_NAME}.`); continue; }
          if (!argStr) {
            await reply('Exemples :\n• *.supreme expulse @membre dans 2 minutes*\n• *.supreme avertis @membre*\n• *.supreme dis au groupe Réunion à 20h*\n• *.supreme ferme le groupe*\n• *.supreme ouvre le groupe*\n• *.supreme annule @membre*');
            continue;
          }
          const lower = argStr.toLowerCase();
          const target = getTargetJid(msg, argStr);
          const minMatch = lower.match(/dans\s+(\d+)\s*min/);
          const delayMins = minMatch ? Math.min(60, Math.max(0, parseInt(minMatch[1], 10))) : 0;

          if (/annul|stop|laisse tomber/.test(lower)) {
            const key = target ? `${jid}:${jidToNum(target)}` : Array.from(pendingTasks.keys()).find((k) => k.startsWith(`${jid}:`));
            if (key && pendingTasks.has(key)) {
              clearTimeout(pendingTasks.get(key).timer);
              pendingTasks.delete(key);
              await reply('✅ Action programmée annulée.');
            } else {
              await reply('Aucune action programmée à annuler.');
            }
          } else if (/ferme/.test(lower) && /groupe/.test(lower) && isGroup) {
            await loadMeta();
            if (!isBotAdmin) { await reply('Le bot doit être admin.'); continue; }
            await sock.groupSettingUpdate(jid, 'announcement');
            await reply('🔒 Groupe fermé sur ordre *.supreme*.');
          } else if (/ouvre/.test(lower) && /groupe/.test(lower) && isGroup) {
            await loadMeta();
            if (!isBotAdmin) { await reply('Le bot doit être admin.'); continue; }
            await sock.groupSettingUpdate(jid, 'not_announcement');
            await reply('🔓 Groupe ouvert sur ordre *.supreme*.');
          } else if (/dis au groupe|annonce/.test(lower) && isGroup) {
            const cleanMsg = argStr.replace(/^.*?(groupe|annonce)\s*[:,-]?\s*/i, '').trim();
            if (!cleanMsg) { await reply('Précise le texte à annoncer.'); continue; }
            await sendSafe(jid, { text: `📢 *ANNONCE*\n${cleanMsg}` });
          } else if (/avertis|warn/.test(lower) && isGroup && target) {
            const key = `${jid}:${jidToNum(target)}`;
            const count = (warnsMap.get(key) || 0) + 1;
            warnsMap.set(key, count);
            await reply(`⚠️ Avertissement *${count}/5* appliqué à @${jidToNum(target)}.`, [target]);
          } else if (/bloque/.test(lower) && !isGroup) {
            await reply('🔒 Contact bloqué sur ordre *.supreme*.');
            await sleep(800);
            await sock.updateBlockStatus(jid, 'block');
          } else if (/expuls|ban|kick/.test(lower) && isGroup && target) {
            const m = await loadMeta();
            if (!isBotAdmin) { await reply('Le bot doit être admin pour expulser.'); continue; }
            const tp = m.participants.find((p) => sameJid(p.id, target));
            if (sameJid(target, stateObj.userJid) || tp?.admin) {
              await reply('🛡️ Impossible de cibler le propriétaire ou un admin.');
              continue;
            }
            if (delayMins > 0) {
              const t = localTimeByPhone(jidToNum(target));
              const limit = addMinutes(t.tz, delayMins);
              const taskKey = `${jid}:${jidToNum(target)}`;
              if (pendingTasks.has(taskKey)) clearTimeout(pendingTasks.get(taskKey).timer);
              await reply(`⏱️ @${jidToNum(target)}, expulsion programmée dans *${delayMins} min* (à *${limit}*, heure ${t.label}).`, [target]);
              const timer = setTimeout(async () => {
                pendingTasks.delete(taskKey);
                try {
                  await sendSafe(jid, { text: `🚪 Heure atteinte (${limit}) : expulsion de @${jidToNum(target)}.`, mentions: [target] });
                  await sleep(1000);
                  await sock.groupParticipantsUpdate(jid, [target], 'remove');
                } catch {}
              }, delayMins * 60 * 1000);
              pendingTasks.set(taskKey, { timer, target, groupId: jid });
            } else {
              await sleep(1000);
              await sock.groupParticipantsUpdate(jid, [target], 'remove');
              await reply(`🚪 @${jidToNum(target)} expulsé sur ordre *.supreme*.`, [target]);
            }
          } else {
            await reply('🧠 Ordre non reconnu par *.supreme* (mode sans clé IA).\nExemples : *expulse @user dans 2 minutes*, *avertis @user*, *dis au groupe ...*, *ferme le groupe*, *annule @user*.');
          }
        }
      } catch (err) {
        console.error('Erreur message:', err?.message || err);
      }
    }
  });

  return stateObj;
}

// === API HTTP pour le site NEXUS ===
app.get('/pair', async (req, res) => {
  const phone = cleanPhone(req.query.phone);
  if (phone.length < 8 || phone.length > 15) {
    return res.status(400).json({ success: false, error: 'Numéro invalide.' });
  }
  try {
    const stateObj = await createSession(phone);
    if (stateObj.connected) {
      return res.json({ success: true, alreadyConnected: true });
    }
    if (stateObj.pairing) {
      return res.status(409).json({ success: false, error: 'Une demande est déjà en cours.' });
    }
    if (stateObj.lastCode && Date.now() - stateObj.lastCodeAt < 25000) {
      return res.json({ success: true, code: stateObj.lastCode });
    }
    stateObj.pairing = true;
    await sleep(1800);
    const code = await stateObj.sock.requestPairingCode(phone);
    stateObj.lastCode = code;
    stateObj.lastCodeAt = Date.now();
    stateObj.pairing = false;
    return res.json({ success: true, code });
  } catch (err) {
    const s = sessions.get(phone);
    if (s) s.pairing = false;
    console.error('Erreur /pair:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de générer le code.' });
  }
});

app.get('/status', (req, res) => {
  const phone = cleanPhone(req.query.phone);
  if (phone) {
    const s = sessions.get(phone);
    return res.json({ ok: true, connected: Boolean(s && s.connected), version: VERSION });
  }
  const activeSessions = Array.from(sessions.values()).filter((s) => s.connected).length;
  return res.json({ ok: true, version: VERSION, uptime: formatUptime(), activeSessions });
});

app.get('/', (_req, res) => {
  res.send(`NEXUS BOT PRIME-X v${VERSION} — Jumelage + Commandes locales + .supreme opérationnels !`);
});

app.listen(PORT, () => {
  console.log(`NEXUS BOT PRIME-X v${VERSION} actif sur le port ${PORT}`);
});
