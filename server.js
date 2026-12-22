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

function createSessionSocket(authDir, phone, onCode) {
  let codeSent = false;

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

      // On attend que WhatsApp soit réellement prêt avant de demander le code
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
        // Reconnexion obligatoire après validation du code (erreur 515)
        if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
          start();
        } else {
          fs.rmSync(authDir, { recursive: true, force: true });
        }
      }

      if (connection === 'open') {
        console.log('Appareil WhatsApp connecté avec succès :', phone);
      }
    });
  };

  return start();
}

app.get('/pair', async (req, res) => {
  let phone = String(req.query.phone || '').replace(/[^0-9]/g, '');
  if (phone.length < 8) {
    return res.status(400).json({ error: 'Numéro invalide (mets l’indicatif sans le 0 initial).' });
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
  res.send('Serveur de Pairing NEXUS BOT PRIME-X v1.1 opérationnel !');
});

app.listen(PORT, () => {
  console.log(`Serveur actif sur le port ${PORT}`);
});
