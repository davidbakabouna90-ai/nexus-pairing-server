import express from 'express';
import cors from 'cors';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  downloadMediaMessage
} from '@whiskeysockets/baileys';

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SESSIONS_ROOT = process.env.SESSIONS_DIR || '/tmp/nexus-sessions-v21';
const PREFIX = '.';
const startedAt = Date.now();

const sessions = new Map();
const botSentIds = new Set();

fs.mkdirSync(SESSIONS_ROOT, { recursive: true });

const JOKES = [
  'Pourquoi les plongeurs plongent-ils toujours en arrière ? Parce que sinon ils tombent dans le bateau.',
  'Qu’est-ce qui est jaune et qui attend ? Jonathan.',
  'Un bug entre dans un bar… et tout le serveur ferme aussitôt.',
  'Pourquoi les programmeurs n’aiment pas la nature ? Il y a trop de bugs.',
  'Quel est le comble pour un électricien ? De ne pas être au courant.'
];

const QUOTES = [
  'La discipline bat le talent quand le talent ne travaille pas.',
  'Commence là où tu es, avec ce que tu as, et avance chaque jour.',
  'Les grandes victoires commencent toujours par un petit test qui fonctionne.',
  'Reste concentré : le bruit passe, les résultats restent.'
];

function cleanPhone(value) {
  return String(value || '').replace(/\D/g, '');
}

function errorDetails(error) {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.slice(0, 300);
}

function formatUptime(ms) {
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}h ${m}m ${s}s`;
}

function rememberSent(sent) {
  const id = sent?.key?.id;
  if (!id) return;
  botSentIds.add(id);
  if (botSentIds.size > 500) {
    const first = botSentIds.values().next().value;
    botSentIds.delete(first);
  }
}

function unwrapMessage(message) {
  if (!message) return null;
  if (message.ephemeralMessage?.message) return unwrapMessage(message.ephemeralMessage.message);
  if (message.viewOnceMessage?.message) return unwrapMessage(message.viewOnceMessage.message);
  if (message.viewOnceMessageV2?.message) return unwrapMessage(message.viewOnceMessageV2.message);
  if (message.viewOnceMessageV2Extension?.message) {
    return unwrapMessage(message.viewOnceMessageV2Extension.message);
  }
  return message;
}

function extractText(rawMessage) {
  const m = unwrapMessage(rawMessage);
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function safeMath(expr) {
  const cleaned = expr.replace(/\s+/g, '').replace(/,/g, '.').replace(/x/gi, '*').replace(/÷/g, '/');
  if (!/^[0-9+\-*/().]+$/.test(cleaned) || cleaned.length > 60) {
    return null;
  }
  try {
    const result = Function(`"use strict"; return (${cleaned})`)();
    return typeof result === 'number' && Number.isFinite(result) ? result : null;
  } catch {
    return null;
  }
}

function buildMenu({ userName, pingMs, isGroup }) {
  return [
    `╔══════════════════════════╗`,
    `   ⚡ *NEXUS BOT PRIME-X* ⚡`,
    `╚══════════════════════════╝`,
    `👤 *Utilisateur :* ${userName}`,
    `📍 *Zone :* ${isGroup ? 'Groupe' : 'Message privé'}`,
    `🟢 *Statut :* En ligne`,
    `⚡ *Vitesse :* ${pingMs} ms`,
    `⏱️ *Uptime :* ${formatUptime(Date.now() - startedAt)}`,
    ``,
    `📌 *GÉNÉRAL*`,
    `• .menu — Afficher ce menu`,
    `• .ping — Tester la vitesse`,
    `• .uptime — Temps d’activité`,
    `• .status — État du bot`,
    `• .owner — Propriétaire`,
    `• .heure — Heure (Brazzaville)`,
    ``,
    `🛡️ *GROUPE*`,
    `• .tagall [message] — Mentionner tout le groupe`,
    `• .admins — Lister les admins`,
    `• .groupe — Infos du groupe`,
    ``,
    `🎮 *FUN & OUTILS*`,
    `• .blague — Blague aléatoire`,
    `• .citation — Citation du jour`,
    `• .say <texte> — Répéter un texte`,
    `• .calcul <op> — Calcul rapide (ex: .calcul 12*5)`,
    `• .de — Lancer un dé (1 à 6)`,
    `• .pileface — Pile ou face`,
    `• .vv — Débloquer une vue unique (en répondant)`,
    ``,
    `👑 *Maître & Propriétaire :* [GG] Nexus`
  ].join('\n');
}

async function sendText(sock, jid, text, quoted) {
  const sent = await sock.sendMessage(jid, { text }, quoted ? { quoted } : undefined);
  rememberSent(sent);
  return sent;
}

async function handleCommand(session, sock, msg) {
  const id = msg?.key?.id;
  if (!id || botSentIds.has(id)) return;

  const jid = msg.key.remoteJid;
  if (!jid || jid === 'status@broadcast') return;

  const text = extractText(msg.message);
  if (!text.startsWith(PREFIX)) return;

  const withoutPrefix = text.slice(PREFIX.length).trim();
  if (!withoutPrefix) return;

  const [rawCmd, ...args] = withoutPrefix.split(/\s+/);
  const cmd = (rawCmd || '').toLowerCase();
  const argText = args.join(' ').trim();
  const isGroup = jid.endsWith('@g.us');
  const userName = msg.pushName || 'Membre';
  const startCmd = Date.now();

  try {
    switch (cmd) {
      case 'ping': {
        const ms = Math.max(1, Date.now() - startCmd);
        await sendText(
          sock,
          jid,
          `🏓 *Pong !*\n⚡ Réponse : *${ms} ms*\n⏱️ Uptime : *${formatUptime(Date.now() - startedAt)}*`,
          msg
        );
        break;
      }

      case 'menu':
      case 'aide':
      case 'help': {
        const ms = Math.max(1, Date.now() - startCmd);
        await sendText(sock, jid, buildMenu({ userName, pingMs: ms, isGroup }), msg);
        break;
      }

      case 'uptime': {
        await sendText(sock, jid, `⏱️ *NEXUS actif depuis :* ${formatUptime(Date.now() - startedAt)}`, msg);
        break;
      }

      case 'status':
      case 'info': {
        await sendText(
          sock,
          jid,
          `🟢 *NEXUS BOT PRIME-X v2.1*\n📱 Numéro : +${session.phone}\n✅ Connexion : Active\n⏱️ Uptime : ${formatUptime(Date.now() - startedAt)}`,
          msg
        );
        break;
      }

      case 'owner':
      case 'boss': {
        await sendText(
          sock,
          jid,
          `👑 *Propriétaire :* [GG] Nexus\n🤖 *Bot :* NEXUS BOT PRIME-X v2.1`,
          msg
        );
        break;
      }

      case 'heure': {
        const now = new Intl.DateTimeFormat('fr-FR', {
          timeZone: 'Africa/Brazzaville',
          dateStyle: 'full',
          timeStyle: 'medium'
        }).format(new Date());
        await sendText(sock, jid, `🕒 *Brazzaville :* ${now}`, msg);
        break;
      }

      case 'blague': {
        const joke = JOKES[Math.floor(Math.random() * JOKES.length)];
        await sendText(sock, jid, `😂 ${joke}`, msg);
        break;
      }

      case 'citation': {
        const quote = QUOTES[Math.floor(Math.random() * QUOTES.length)];
        await sendText(sock, jid, `💡 « ${quote} »`, msg);
        break;
      }

      case 'say': {
        if (!argText) {
          await sendText(sock, jid, `⚠️ Exemple : *.say Bonjour tout le monde*`, msg);
          break;
        }
        await sendText(sock, jid, argText, msg);
        break;
      }

      case 'calcul':
      case 'calc': {
        if (!argText) {
          await sendText(sock, jid, `⚠️ Exemple : *.calcul 25*4+10*`, msg);
          break;
        }
        const res = safeMath(argText);
        if (res === null) {
          await sendText(sock, jid, `❌ Calcul invalide. Utilise uniquement des chiffres et + - * / ( )`, msg);
          break;
        }
        await sendText(sock, jid, `🧮 ${argText} = *${res}*`, msg);
        break;
      }

      case 'de':
      case 'dice': {
        const n = Math.floor(Math.random() * 6) + 1;
        await sendText(sock, jid, `🎲 Résultat du dé : *${n}*`, msg);
        break;
      }

      case 'pileface': {
        const side = Math.random() < 0.5 ? 'Pile' : 'Face';
        await sendText(sock, jid, `🪙 Résultat : *${side}*`, msg);
        break;
      }

      case 'tagall': {
        if (!isGroup) {
          await sendText(sock, jid, `⚠️ Cette commande fonctionne uniquement dans un groupe.`, msg);
          break;
        }
        const meta = await sock.groupMetadata(jid);
        const mentions = meta.participants.map((p) => p.id);
        const header = argText ? `📢 *${argText}*\n\n` : `📢 *Appel général*\n\n`;
        const body = mentions.map((m) => `@${m.split('@')[0]}`).join(' ');
        const sent = await sock.sendMessage(jid, { text: `${header}${body}`, mentions }, { quoted: msg });
        rememberSent(sent);
        break;
      }

      case 'admins': {
        if (!isGroup) {
          await sendText(sock, jid, `⚠️ Cette commande fonctionne uniquement dans un groupe.`, msg);
          break;
        }
        const meta = await sock.groupMetadata(jid);
        const admins = meta.participants.filter((p) => p.admin).map((p) => p.id);
        const body = admins.map((a) => `👑 @${a.split('@')[0]}`).join('\n') || 'Aucun admin trouvé.';
        const sent = await sock.sendMessage(jid, { text: `*Administrateurs du groupe :*\n\n${body}`, mentions: admins }, { quoted: msg });
        rememberSent(sent);
        break;
      }

      case 'groupe': {
        if (!isGroup) {
          await sendText(sock, jid, `⚠️ Cette commande fonctionne uniquement dans un groupe.`, msg);
          break;
        }
        const meta = await sock.groupMetadata(jid);
        const adminCount = meta.participants.filter((p) => p.admin).length;
        await sendText(
          sock,
          jid,
          `👥 *Infos du groupe*\n• Nom : *${meta.subject}*\n• Membres : *${meta.participants.length}*\n• Admins : *${adminCount}*`,
          msg
        );
        break;
      }

      case 'vv': {
        const inner = unwrapMessage(msg.message);
        const contextInfo =
          inner?.extendedTextMessage?.contextInfo ||
          inner?.imageMessage?.contextInfo ||
          inner?.videoMessage?.contextInfo;
        const quotedRaw = contextInfo?.quotedMessage;
        if (!quotedRaw) {
          await sendText(sock, jid, `⚠️ Réponds à une photo, vidéo ou audio vue unique avec *.vv*`, msg);
          break;
        }
        const unwrappedQuoted = unwrapMessage(quotedRaw);
        const targetKey = {
          remoteJid: jid,
          id: contextInfo.stanzaId,
          participant: contextInfo.participant
        };
        const fakeMsg = { key: targetKey, message: unwrappedQuoted };
        const buffer = await downloadMediaMessage(fakeMsg, 'buffer', {}, { logger: pino({ level: 'silent' }) });

        if (unwrappedQuoted?.imageMessage) {
          const sent = await sock.sendMessage(
            jid,
            { image: buffer, caption: '🔓 Vue unique récupérée par NEXUS' },
            { quoted: msg }
          );
          rememberSent(sent);
        } else if (unwrappedQuoted?.videoMessage) {
          const sent = await sock.sendMessage(
            jid,
            { video: buffer, caption: '🔓 Vue unique récupérée par NEXUS' },
            { quoted: msg }
          );
          rememberSent(sent);
        } else if (unwrappedQuoted?.audioMessage) {
          const sent = await sock.sendMessage(
            jid,
            { audio: buffer, mimetype: unwrappedQuoted.audioMessage.mimetype || 'audio/mp4' },
            { quoted: msg }
          );
          rememberSent(sent);
        } else {
          await sendText(sock, jid, `❌ Ce message ne contient pas de média vue unique supporté.`, msg);
        }
        break;
      }

      default:
        break;
    }
  } catch (err) {
    console.error(`Erreur commande .${cmd}:`, err);
    await sendText(sock, jid, `❌ Erreur pendant *.${cmd}* : ${errorDetails(err)}`, msg).catch(() => {});
  }
}

async function destroySession(phone) {
  const session = sessions.get(phone);
  if (!session) return;
  sessions.delete(phone);
  try {
    session.sock?.end(undefined);
  } catch (err) {
    console.error('Erreur fermeture socket:', err);
  }
  fs.rmSync(session.authDir, { recursive: true, force: true });
}

async function createSession(phone, onCode) {
  await destroySession(phone);

  const authDir = path.join(SESSIONS_ROOT, phone);
  fs.mkdirSync(authDir, { recursive: true });

  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  const session = {
    phone,
    authDir,
    sock: null,
    code: null,
    codeAt: null,
    connected: false,
    welcomed: false,
    createdAt: Date.now()
  };
  sessions.set(phone, session);

  const sock = makeWASocket({
    version,
    auth: state,
    autoConnect: false,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false,
    markOnlineOnConnect: false
  });

  session.sock = sock;
  let codeRequested = false;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify' || !Array.isArray(messages)) return;
    for (const msg of messages) {
      await handleCommand(session, sock, msg);
    }
  });

  sock.ev.on('connection.update', async (update) => {
    const { qr, connection, lastDisconnect, passkeyRequired } = update;

    if (passkeyRequired) {
      onCode(
        new Error(
          'WhatsApp demande une confirmation par clé d’accès sur ce compte.'
        )
      );
      return;
    }

    if (qr && !codeRequested && !session.connected) {
      codeRequested = true;
      try {
        const code = await sock.requestPairingCode(phone);
        session.code = code;
        session.codeAt = Date.now();
        console.log(`Code généré pour ${phone}`);
        onCode(null, code);
      } catch (err) {
        codeRequested = false;
        console.error('Échec génération code:', err);
        onCode(err);
      }
    }

    if (connection === 'open') {
      session.connected = true;
      session.code = null;
      console.log(`✅ WhatsApp connecté : ${phone}`);

      if (!session.welcomed) {
        session.welcomed = true;
        const selfJid = `${phone}@s.whatsapp.net`;
        await sendText(
          sock,
          selfJid,
          `✅ *NEXUS BOT PRIME-X v2.1 CONNECTÉ !*\n\nTape *.menu* ou *.ping* ici (ou dans un groupe) pour tester tout de suite.`
        ).catch((err) => console.error('Message de bienvenue ignoré:', err));
      }
    }

    if (connection === 'close') {
      session.connected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      console.log(`Connexion fermée pour ${phone}. Code:`, statusCode);

      if (statusCode === DisconnectReason.loggedOut) {
        if (sessions.get(phone) === session) {
          sessions.delete(phone);
        }
        fs.rmSync(authDir, { recursive: true, force: true });
      }
    }
  });

  await sock.connect();
}

app.get('/pair', async (req, res) => {
  const phone = cleanPhone(req.query.phone);
  if (!/^\d{8,15}$/.test(phone)) {
    return res.status(400).json({
      error: 'Numéro invalide. Envoie l’indicatif et le numéro en chiffres uniquement.'
    });
  }

  const existing = sessions.get(phone);
  if (existing?.connected) {
    return res.json({ success: true, alreadyConnected: true, phone });
  }

  if (existing?.code && Date.now() - existing.codeAt < 110000) {
    return res.json({ success: true, code: existing.code, phone });
  }

  if (existing && !existing.code && Date.now() - existing.createdAt < 45000) {
    return res.status(409).json({
      error: 'Une demande est déjà en cours pour ce numéro. Patiente quelques secondes.'
    });
  }

  let responded = false;
  const timeout = setTimeout(() => {
    if (responded) return;
    responded = true;
    res.status(504).json({
      error: 'WhatsApp met trop de temps à répondre. Réessaie dans quelques secondes.'
    });
  }, 45000);

  const finish = (err, code) => {
    if (responded) return;
    responded = true;
    clearTimeout(timeout);
    if (err) {
      return res.status(502).json({
        error: 'WhatsApp n’a pas accepté la demande de jumelage.',
        details: errorDetails(err)
      });
    }
    return res.json({ success: true, code, phone });
  };

  try {
    await createSession(phone, finish);
  } catch (err) {
    finish(err);
  }
});

app.get('/status', (req, res) => {
  const phone = cleanPhone(req.query.phone);
  if (phone) {
    const s = sessions.get(phone);
    return res.json({
      phone,
      connected: Boolean(s?.connected),
      hasPendingCode: Boolean(s?.code && Date.now() - s.codeAt < 110000)
    });
  }
  return res.json({
    ok: true,
    version: '2.1.0',
    uptime: formatUptime(Date.now() - startedAt),
    activeSessions: [...sessions.values()].filter((s) => s.connected).length
  });
});

app.get('/', (req, res) => {
  res.send('NEXUS BOT PRIME-X v2.1 — Jumelage + Commandes opérationnels !');
});

app.listen(PORT, () => {
  console.log(`NEXUS BOT PRIME-X v2.1 actif sur le port ${PORT}`);
});
