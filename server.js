import express from 'express';
import cors from 'cors';
import pino from 'pino';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  delay
} from '@whiskeysockets/baileys';

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

app.get('/pair', async (req, res) => {
  let phone = req.query.phone;
  if (!phone) {
    return res.status(400).json({ error: 'Numéro de téléphone manquant' });
  }

  // Nettoyage du numéro : conserve uniquement les chiffres
  phone = phone.replace(/[^0-9]/g, '');

  try {
    const { state, saveCreds } = await useMultiFileAuthState(`./auth_${Date.now()}`);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      auth: state,
      browser: ['Ubuntu', 'Chrome', '20.0.04']
    });

    sock.ev.on('creds.update', saveCreds);

    // Attente brève pour laisser le socket WhatsApp s'initialiser
    await delay(2000);

    // Demande du vrai code officiel WhatsApp
    const code = await sock.requestPairingCode(phone);

    return res.json({
      success: true,
      code: code,
      phone: phone
    });
  } catch (err) {
    console.error('Erreur Pairing:', err);
    return res.status(500).json({
      error: 'Impossible de générer le code WhatsApp',
      details: err.message
    });
  }
});

app.get('/', (req, res) => {
  res.send('Serveur de Pairing NEXUS BOT PRIME-X opérationnel !');
});

app.listen(PORT, () => {
  console.log(`Serveur actif sur le port ${PORT}`);
});
