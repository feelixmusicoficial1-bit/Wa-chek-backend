import express from 'express';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';

// Crash වෙන එක නවත්තන්න මේක දානවා
process.on('uncaughtException', (err) => console.log('Caught exception:', err.message));
process.on('unhandledRejection', (err) => console.log('Caught rejection:', err));

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

let sock = null;
let ready = false;
let lastQR = null;
let starting = false;

async function connect() {
  if (starting) return;
  starting = true;
  try {
    const { state, saveCreds } = await useMultiFileAuthState('./auth');
    const { version } = await fetchLatestBaileysVersion();
    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Ubuntu', 'Chrome', '20.0.04'] // මේක වෙනස් කළා (WhatsApp block නොවෙන්න)
    });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', (u) => {
      const { connection, qr, lastDisconnect } = u;
      if (qr) lastQR = qr;
      if (connection === 'open') {
        ready = true;
        lastQR = null;
        console.log('CONNECTED');
      }
      if (connection === 'close') {
        ready = false;
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log('closed code', code);
        if (code !== DisconnectReason.loggedOut) {
          starting = false;
          setTimeout(connect, 3000);
        }
      }
    });
  } catch (e) {
    console.log('connect error', e.message);
    starting = false;
    setTimeout(connect, 5000);
  }
}
connect();

app.get('/', (_req, res) => res.json({ ready }));

app.get('/qr', async (_req, res) => {
  if (ready) return res.send('<body style="background:#111;color:#0f0;font-family:sans-serif;text-align:center;padding:40px"><h2>Connected ✓</h2></body>');
  if (!lastQR) return res.send('<body style="background:#111;color:#eee;font-family:sans-serif;text-align:center;padding:40px"><h2>Waiting…</h2><script>setTimeout(()=>location.reload(),5000)</script></body>');
  const dataUrl = await QRCode.toDataURL(lastQR, { margin: 1, width: 340 });
  res.send(`<body style="background:#111;color:#eee;font-family:sans-serif;text-align:center;padding:20px">
    <h3>Burner WhatsApp එකෙන් scan කරන්න</h3>
    <img src="${dataUrl}" style="width:340px;height:340px"/>
    <p style="color:#888;font-size:14px">WhatsApp → Settings → Linked devices → Link a device</p>
    <script>setTimeout(()=>location.reload(),20000)</script>
  </body>`);
});

async function runCheck(number) {
  const jid = `${number}@s.whatsapp.net`;
  const factors = {};
  let business = null;
  let about = null;
  let picture = null;

  // 1. Check if registered (Try-catch to prevent crash)
  try {
    const r = await sock.onWhatsApp(jid);
    const hit = Array.isArray(r) ? r[0] : null;
    factors.registered = hit?.exists ? 'YES' : 'NO';
  } catch (e) {
    factors.registered = 'NO'; 
  }

  // 2. Business Profile (Only check if registered is YES)
  if (factors.registered === 'YES') {
    try {
      const b = await sock.getBusinessProfile(jid);
      if (b && (b.description || b.category || b.business_hours || b.address || b.website || b.email)) {
        business = {
          description: b.description || null,
          category: b.category || null,
          address: b.address || null,
          website: b.website || null,
          email: b.email || null,
          hours: b.business_hours || null
        };
        factors.account_type = 'BUSINESS';
      } else {
        factors.account_type = 'PERSONAL';
      }
    } catch { factors.account_type = 'PERSONAL'; }

    // 3. About Text
    try {
      const s = await sock.fetchStatus(jid);
      about = s?.status || null;
      factors.about = about ? 'FOUND' : 'NONE';
    } catch { factors.about = 'HIDDEN'; }

    // 4. Profile Picture
    try {
      picture = await sock.profilePictureUrl(jid, 'image');
      factors.photo = picture ? 'FOUND' : 'NONE';
    } catch { factors.photo = 'HIDDEN'; }
  } else {
    factors.account_type = 'UNKNOWN';
    factors.about = 'NONE';
    factors.photo = 'NONE';
  }

  let verdict;
  if (factors.registered === 'NO') verdict = 'POSSIBLY_BANNED';
  else if (factors.registered === 'YES') verdict = 'ACTIVE';
  else verdict = 'UNKNOWN';

  return { number, verdict, factors, business, about, picture };
}

app.all('/check', async (req, res) => {
  if (!ready) return res.status(503).json({ error: 'backend_not_connected', hint: 'QR scan කරලා නෑ' });
  const raw = (req.query.number || req.body?.number || '').toString();
  const number = raw.replace(/\D/g, '');
  if (number.length < 10 || number.length > 15) {
    return res.status(400).json({ error: 'bad_number' });
  }
  try {
    res.json(await runCheck(number));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`listening ${port}`));
