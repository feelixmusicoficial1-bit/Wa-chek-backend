import express from 'express';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';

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
const cache = new Map();
const locationData = {}; // Location සේව් කරන්න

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
      browser: ['Ubuntu', 'Chrome', '20.0.04']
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

// ==========================================
// අලුත් LOCATION TRACKER රවුට්ස්
// ==========================================

// 1. ලින්ක් එක ක්ලික් කරාම වෙන දේ
app.get('/track/:id', async (req, res) => {
  const id = req.params.id;
  let ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  
  if (ip && ip.includes(',')) ip = ip.split(',')[0];
  if (ip === '::1' || ip === '127.0.0.1') ip = '8.8.8.8'; // Localhost එකට හරියන්න

  try {
    const fetch = (await import('node-fetch')).default;
    const r = await fetch(`http://ip-api.com/json/${ip}`);
    const data = await r.json();
    
    if (data.status === 'success') {
      locationData[id] = {
        city: data.city || 'Unknown',
        region: data.regionName || 'Unknown',
        country: data.country || 'Unknown',
        isp: data.isp || 'Unknown',
        lat: data.lat,
        lon: data.lon,
        time: new Date().toLocaleString()
      };
    }
  } catch (e) { console.log('IP Error', e); }

  // Target ට පේන පේජ් එක (රැවටෙන්න)
  res.send(`
    <html>
    <body style="background:#0b0d10;color:#fff;text-align:center;padding-top:100px;font-family:sans-serif;">
        <h2>Loading Image...</h2>
        <p style="color:#888;">Please wait a moment.</p>
        <script>setTimeout(()=>{document.body.innerHTML="<h2>❌ Error: Image expired or removed.</h2>"}, 4000);</script>
    </body>
    </html>
  `);
});

// 2. අපේ App එකෙන් Location එක ගන්න රවුට් එක
app.get('/get-location/:id', (req, res) => {
  const id = req.params.id;
  if (locationData[id]) {
    res.json({ success: true, data: locationData[id] });
  } else {
    res.json({ success: false, message: 'Target තාම Link එක click කරලා නෑ.' });
  }
});

// ==========================================

async function runCheck(number) {
  const jid = `${number}@s.whatsapp.net`;
  const factors = {};
  let business = null, about = null, picture = null, name = null, onlineStatus = 'Offline / Hidden';

  try {
    const r = await sock.onWhatsApp(jid);
    const hit = Array.isArray(r) ? r[0] : null;
    factors.registered = hit?.exists ? 'YES' : 'NO';
    if (hit?.exists) name = hit.notify || hit.pushName || null;
  } catch { factors.registered = 'ERROR'; }

  if (factors.registered === 'YES') {
    try {
      await sock.presenceSubscribe(jid);
      const presence = await new Promise((resolve) => {
        const handler = (update) => {
          if (update.id === jid) {
            sock.ev.off('presence.update', handler);
            resolve(update.presences[jid]);
          }
        };
        sock.ev.on('presence.update', handler);
        setTimeout(() => { sock.ev.off('presence.update', handler); resolve(null); }, 1500);
      });

      if (presence) {
        if (presence.lastKnownPresence === 'available') onlineStatus = 'Online 🟢';
        else if (presence.lastSeen) {
          const d = new Date(presence.lastSeen * 1000);
          onlineStatus = `Last seen: ${d.toLocaleTimeString()} ${d.toLocaleDateString()}`;
        } else onlineStatus = 'Offline';
      }
    } catch (e) { }

    try {
      const b = await sock.getBusinessProfile(jid);
      if (b && (b.description || b.category || b.website)) {
        business = { description: b.description, category: b.category, website: b.website };
        factors.account_type = 'BUSINESS';
      } else { factors.account_type = 'PERSONAL'; }
    } catch { factors.account_type = 'PERSONAL'; }

    try { const s = await sock.fetchStatus(jid); about = s?.status || null; } catch { }
    try { picture = await sock.profilePictureUrl(jid, 'image'); } catch { }
  } else { factors.account_type = 'UNKNOWN'; }

  let verdict = factors.registered === 'NO' ? 'POSSIBLY_BANNED' : 'ACTIVE';
  return { number, name, verdict, onlineStatus, factors, business, about, picture };
}

app.all('/check', async (req, res) => {
  if (!ready) return res.status(503).json({ error: 'backend_not_connected' });
  const raw = (req.query.number || req.body?.number || '').toString();
  const number = raw.replace(/\D/g, '');
  if (number.length < 10 || number.length > 15) return res.status(400).json({ error: 'bad_number' });

  const now = Date.now();
  if (cache.has(number)) {
    const cached = cache.get(number);
    if (now - cached.time < 60000) return res.json(cached.data);
  }

  try {
    const result = await runCheck(number);
    cache.set(number, { time: now, data: result });
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`listening ${port}`));
