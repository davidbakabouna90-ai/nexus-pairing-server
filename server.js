import express from 'express';
import cors from 'cors';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers
} from '@whiskeysockets/baileys';

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const startedAt = Date.now();

const JOKES = [
  'Pourquoi les plongeurs plongent-ils toujours en arrière ? Parce que sinon ils tombent dans le bateau.',
  'Qu’est-ce qui est jaune et qui attend ? Jonathan.',
  'Un bug entre dans un bar… et le serveur ferme aussitôt.',
  'Pourquoi les programmeurs détestent la nature ? Il y a trop de bugs.'
];

function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h}h ${m}m ${sec}s`;
}

function getMessageText(msg) {
  const m = msg.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    ''
  ).trim();
}

function buildMenu(name) {
  return [
    `╔══════════════════════════╗`,
    `║   ⚡ NEXUS BOT PRIME-X   ║`,
    `╚══════════════════════════╝`,
    ``,
    `Salut ${name} !`,
    `Préfixe : .`,
    `Statut : EN LIGNE ✅`,
    `Temps actif : ${formatUptime(Date.now() - startedAt)}`,
    ``,
    `📋 Commandes actives (test) :`,
    `• .ping — Vitesse du bot`,
    `• .menu — Afficher ce menu`,
    `• .uptime — Temps de fonctionnement`,
    `• .owner — Infos du propriétaire`,
    `• .blague — Une blague au hasard`,
    `• .tagall <texte> — Mentionner tout le groupe`,
    ``,
    `👑 Maître : [GG] NEXUS`
  ].join('\n');
}

function createSessionSocket(authDir, phone, onCode) {
  let codeSent = false;
  let welcomeSent = false;

  const start = async () => {
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      syncFullHistory: false,
      markOnlineOnConnect: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !codeSent) {
        codeSent = true;
        try {
          const code = await sock.requestPairingCode(phone);
          onCode(null, code);
        } catch (err) {
          codeSent = false;
          onCode(err, null);
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          start();
        } else {
          fs.rmSync(authDir, { recursive: true, force: true });
        }
      }

      if (connection === 'open') {
        console.log('Appareil WhatsApp connecté avec succès :', phone);
        if (!welcomeSent) {
          welcomeSent = true;
          const ownerJid = `${phone}@s.whatsapp.net`;
          await sock.sendMessage(ownerJid, {
            text: `✅ *NEXUS BOT PRIME-X CONNECTÉ !*\n\nTon bot est actif.\nTape *.menu* ou *.ping* dans n’importe quelle discussion (même avec toi-même) pour tester !`
          }).catch(() => {});
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;

      for (const msg of messages) {
        const jid = msg.key?.remoteJid;
        if (!jid || !msg.message) continue;

        const text = getMessageText(msg);
        if (!text.startsWith('.')) continue;

        const parts = text.slice(1).trim().split(/\s+/);
        const cmd = (parts[0] || '').toLowerCase();
        const argText = parts.slice(1).join(' ');
        const senderName = msg.pushName || 'Champion';

        try {
          if (cmd === 'ping') {
            const t0 = Date.now();
            await sock.sendMessage(jid, {
              text: `🏓 Pong ! NEXUS est en ligne (${Date.now() - t0} ms)`
            }, { quoted: msg });
          } else if (cmd === 'menu' || cmd === 'help' || cmd === 'aide') {
            await sock.sendMessage(jid, {
              text: buildMenu(senderName)
            }, { quoted: msg });
          } else if (cmd === 'uptime') {
            await sock.sendMessage(jid, {
              text: `⏱️ En ligne depuis : ${formatUptime(Date.now() - startedAt)}`
            }, { quoted: msg });
          } else if (cmd === 'owner') {
            await sock.sendMessage(jid, {
              text: `👑 *Maître & Propriétaire :* [GG] NEXUS\n🤖 *Bot :* NEXUS BOT PRIME-X v1.2`
            }, { quoted: msg });
          } else if (cmd === 'blague') {
            const joke = JOKES[Math.floor(Math.random() * JOKES.length)];
            await sock.sendMessage(jid, { text: `😂 ${joke}` }, { quoted: msg });
          } else if (cmd === 'tagall') {
            if (!jid.endsWith('@g.us')) {
              await sock.sendMessage(jid, {
                text: '⚠️ La commande .tagall fonctionne uniquement dans un groupe.'
              }, { quoted: msg });
            } else {
              const meta = await sock.groupMetadata(jid);
              const mentions = meta.participants.map((p) => p.id);
              const list = meta.participants
                .map((p) => `@${p.id.split('@')[0]}`)
                .join(' ');
              const header = argText ? `📢 *${argText}*\n\n` : '📢 *Appel général NEXUS*\n\n';
              await sock.sendMessage(jid, {
                text: `${header}${list}`,
                mentions
              }, { quoted: msg });
            }
          }
        } catch (err) {
          console.error('Erreur commande:', cmd, err.message);
        }
      }
    });
  };

  return start();
}

app.get('/pair', async (req, res) => {
  let phone = String(req.query.phone || '').replace(/[^0-9]/g, '');
  if (phone.length < 8) {
    return res.status(400).json({ error: 'Numéro invalide.' });
  }

  const authDir = path.join('/tmp', `auth_${phone}_${Date.now()}`);
  let responded = false;

  const timeout = setTimeout(() => {
    if (!responded) {
      responded = true;
      res.status(504).json({ error: 'Délai dépassé auprès de WhatsApp. Réessaie.' });
    }
  }, 45000);

  try {
    await createSessionSocket(authDir, phone, (err, code) => {
      if (responded) return;
      responded = true;
      clearTimeout(timeout);
      if (err) {
        return res.status(500).json({ error: 'Impossible de générer le code', details: err.message });
      }
      return res.json({ success: true, code, phone });
    });
  } catch (err) {
    if (!responded) {
      responded = true;
      clearTimeout(timeout);
      return res.status(500).json({ error: 'Erreur serveur WhatsApp', details: err.message });
    }
  }
});

app.get('/', (req, res) => {
  res.send('Serveur de Pairing NEXUS BOT PRIME-X v1.2 opérationnel !');
});

app.listen(PORT, () => {
  console.log(`Serveur actif sur le port ${PORT}`);
});
