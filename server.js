// ============================================================================
// LiveClip v2 — Servidor independiente (Node.js, sin dependencias de npm)
// ============================================================================
// QUÉ ES ESTO
//   Este programa es la parte que trabaja detrás de la página pública de
//   LiveClip. Recibe el enlace de YouTube, descarga el video, corta el
//   pedazo elegido, le pone los subtítulos y el texto de contexto, y
//   entrega el MP4 para descargar. También guarda los registros de las
//   personas que piden acceso y deja que Michael (el único administrador)
//   los apruebe o los elimine.
//
// LÍMITES HONESTOS (léelos antes de prometer nada a un cliente)
//   1. YouTube bloquea muchas veces la descarga directa de lives: pide
//      "confirma que no eres un bot" o inicio de sesión. Eso pasó con el
//      live de La Casa de Alofoke 3 el 1 dic 2026 y pasa con videos
//      normales desde algunos servidores. Cuando pasa, el servidor NO
//      inventa un video: devuelve un error claro (YOUTUBE_BLOCKED) y la
//      página debe ofrecer la alternativa de subir un archivo de video.
//   2. Este servidor NO transcribe el audio automáticamente. Los
//      subtítulos los escribe la persona (o los corrige a mano antes de
//      descargar). El modo "Automático" del texto de contexto NO analiza
//      lo que se dice: solo escribe una frase fija con las horas elegidas.
//   3. Los videos son material de terceros. Cortarlos y ponerles subtítulos
//      y contexto los hace transformados, pero NO elimina el riesgo de
//      copyright ni de contenido reutilizado en TikTok/Instagram/Facebook.
//   4. Los datos se guardan en archivos JSON dentro de la carpeta data/.
//      En hostings gratuitos con disco efímero, esos archivos pueden
//      borrarse al reiniciar el servidor. Para un negocio real, el paso
//      siguiente es una base de datos (v2.1).
//   5. NUNCA se piden ni se guardan contraseñas de YouTube o TikTok de
//      nadie. La única contraseña aquí es la del administrador (Michael),
//      que se pone con la variable de entorno ADMIN_PASSWORD, nunca escrita
//      en este archivo.
//
// CÓMO SE USA
//   node server.js
//   Variables de entorno (ver .env.example): PORT, ADMIN_PASSWORD,
//   OWNER_EMAIL, YOUTUBE_API_KEY (opcional), DATA_DIR, MAX_CLIP_SECONDS.
// ============================================================================

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { URL } = require('url');

// ------------------------------- Config ------------------------------------
const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const JOBS_DIR = path.join(DATA_DIR, 'jobs');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const OWNER_EMAIL = process.env.OWNER_EMAIL || 'Duranmaicor4@gmail.com';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
const MAX_CLIP_SECONDS = parseInt(process.env.MAX_CLIP_SECONDS || '600', 10); // 10 min máx por clip
const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GB máx por archivo subido
const MAX_JSON_BYTES = 2 * 1024 * 1024; // 2 MB máx por petición JSON

// Formatos que la página pública ofrece (mismo nombre que en LiveClip).
const FORMATS = {
  tiktok:    { label: 'TikTok',        width: 1080, height: 1920, aspect: '9:16' },
  instagram: { label: 'Instagram',     width: 1080, height: 1920, aspect: '9:16' },
  facebook:  { label: 'Facebook Video', width: 1920, height: 1080, aspect: '16:9' },
};
// Tamaño de letra de los subtítulos (para video de 1080 de alto; en 720 se reduce).
const SUBTITLE_SIZES = { grande: 30, mediano: 24, pequeno: 18 };
const QUALITIES = ['1080', '720'];

// --------------------------- Preparar carpetas -------------------------------
for (const dir of [DATA_DIR, JOBS_DIR, UPLOADS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// --------------------------- Guardar / leer JSON ------------------------------
const REG_FILE = path.join(DATA_DIR, 'registrations.json');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fallback;
  }
}
function saveJson(file, data) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2));
  fs.renameSync(file + '.tmp', file);
}

let registrations = loadJson(REG_FILE, []); // [{id,name,email,platform,status,createdAt}]
let jobs = loadJson(JOBS_FILE, {});         // {id: {id,status,error,errorCode,...}}
const saveRegistrations = () => saveJson(REG_FILE, registrations);
const saveJobs = () => saveJson(JOBS_FILE, jobs);

// Sesiones del administrador: token -> fecha en que caduca (12 horas).
const adminTokens = new Map();

// ------------------------------ Utilidades -----------------------------------
function newId() {
  return crypto.randomUUID();
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}
function sendText(res, status, text, contentType) {
  res.writeHead(status, {
    'Content-Type': contentType || 'text/plain; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}
function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error('BODY_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJsonBody(req) {
  const buf = await readBody(req, MAX_JSON_BYTES);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

// Acepta "01:02:03", "02:03" o segundos (número). Devuelve segundos o null.
function parseTime(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const parts = value.trim().split(':').map((p) => Number(p));
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
  if (parts.length === 1) return parts[0];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}
function formatHMS(totalSeconds) {
  const s = Math.floor(totalSeconds);
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return `${h}:${m}:${sec}`;
}
function formatSrtTime(seconds) {
  const ms = Math.round(seconds * 1000);
  const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
  const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
  const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
  const r = String(ms % 1000).padStart(3, '0');
  return `${h}:${m}:${s},${r}`;
}
function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
}
function isYouTubeUrl(raw) {
  try {
    const u = new URL(raw);
    return ['www.youtube.com', 'youtube.com', 'm.youtube.com', 'youtu.be'].includes(u.hostname);
  } catch (_) {
    return false;
  }
}
function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string') return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// ------------------------- Límite simple por IP -------------------------------
// Evita que una sola persona sature el servidor pidiendo clips sin parar.
// (Límite en memoria: se reinicia si el servidor se reinicia. Suficiente para v2.)
const rateLimits = new Map(); // clave -> {count, resetAt}
function rateLimitOk(key, max, windowMs) {
  const now = Date.now();
  const entry = rateLimits.get(key);
  if (!entry || now > entry.resetAt) {
    rateLimits.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  entry.count += 1;
  return entry.count <= max;
}

// ------------------------- Autenticación del dueño ----------------------------
// La contraseña del administrador NUNCA está escrita en el código.
// Se pone en el hosting como variable de entorno ADMIN_PASSWORD.
function adminTokenFrom(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return (req.headers['x-admin-token'] || '').trim();
}
function isAdmin(req) {
  if (!ADMIN_PASSWORD) return false;
  const token = adminTokenFrom(req);
  if (!token) return false;
  const expires = adminTokens.get(token);
  if (!expires || Date.now() > expires) {
    adminTokens.delete(token);
    return false;
  }
  return true;
}

// -------------------- Subtítulos SRT (contexto + correcciones) ----------------
// Los subtítulos llegan ya corregidos por la persona en la página pública.
// Aquí solo se ordenan y se escriben en un archivo .srt para quemarlos en el video.
function buildSrt({ contextMode, contextText, startSec, endSec, subtitles }) {
  const cues = [];
  // Texto de contexto: los primeros 3 segundos del clip.
  // Automático = frase fija con las horas (NO es análisis de lo que se dice).
  let context = '';
  if (contextMode === 'manual') {
    context = (contextText || '').trim();
  } else {
    context = `Del live, de ${formatHMS(startSec)} a ${formatHMS(endSec)}`;
  }
  if (context) cues.push({ start: 0, end: 3, text: context });
  // Subtítulos corregidos por la persona (tiempos relativos al inicio del clip).
  for (const s of Array.isArray(subtitles) ? subtitles : []) {
    const st = parseTime(s.start);
    const en = parseTime(s.end);
    const tx = (s.text || '').toString().trim().replace(/\r/g, '');
    if (st === null || en === null || en <= st || !tx) continue;
    cues.push({ start: st, end: en, text: tx });
  }
  cues.sort((a, b) => a.start - b.start);
  return cues
    .map((c, i) => `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text}\n`)
    .join('\n');
}

// ------------------- Datos del video (YouTube Data API, opcional) --------------
// Solo para mostrar el título y el canal. Si no hay YOUTUBE_API_KEY, se salta
// sin romper nada: el clip se sigue generando igual.
async function fetchYouTubeMeta(youtubeUrl) {
  if (!YOUTUBE_API_KEY) return null;
  try {
    const u = new URL(youtubeUrl);
    let videoId = u.searchParams.get('v');
    if (u.hostname === 'youtu.be') videoId = u.pathname.slice(1);
    if (u.pathname.startsWith('/live/')) videoId = u.pathname.split('/live/')[1];
    if (!videoId) return null;
    const apiUrl = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(videoId)}&key=${YOUTUBE_API_KEY}`;
    const res = await fetch(apiUrl);
    if (!res.ok) return null;
    const data = await res.json();
    const item = (data.items || [])[0];
    if (!item) return null;
    return { title: item.snippet.title, channel: item.snippet.channelTitle };
  } catch (_) {
    return null; // Sin internet o sin clave válida: no es grave, se sigue.
  }
}

// ------------------------- Descargar con yt-dlp --------------------------------
// Devuelve {ok:true, file} o {ok:false, code, message}.
// Códigos de error que la página pública debe mostrar tal cual:
//   YTDLP_NOT_INSTALLED — yt-dlp no está en el servidor (falta instalarlo).
//   YOUTUBE_BLOCKED     — YouTube pidió confirmar que no eres un bot o
//                         iniciar sesión. NO es culpa del enlace del usuario.
//   DOWNLOAD_FAILED     — otro fallo de descarga (video privado, borrado, etc).
function runCommand(cmd, args, { timeoutMs, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, timeout: timeoutMs || 10 * 60 * 1000 });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr + '\n' + err.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function downloadYouTube(youtubeUrl, jobDir, maxHeight) {
  // -f: mejor video de hasta esa altura + mejor audio; si no, el mejor que haya.
  const outTemplate = path.join(jobDir, 'source.%(ext)s');
  const args = [
    '--no-playlist',
    '--socket-timeout', '30',
    '--retries', '2',
    '-f', `bestvideo[height<=${maxHeight}]+bestaudio/best[height<=${maxHeight}]/best`,
    '--merge-output-format', 'mp4',
    '-o', outTemplate,
    youtubeUrl,
  ];
  const result = await runCommand('yt-dlp', args, { timeoutMs: 20 * 60 * 1000 });
  const combined = (result.stdout + '\n' + result.stderr).toLowerCase();
  if (result.code === -1 && combined.includes('enoent')) {
    return { ok: false, code: 'YTDLP_NOT_INSTALLED', message: 'yt-dlp no está instalado en el servidor. El dueño debe instalarlo (ver la guía).' };
  }
  // Buscar el archivo descargado (la extensión final la decide yt-dlp).
  const files = fs.readdirSync(jobDir).filter((f) => f.startsWith('source.'));
  if (result.code === 0 && files.length) {
    return { ok: true, file: path.join(jobDir, files[0]) };
  }
  if (combined.includes("sign in to confirm you") || combined.includes('not a bot') || combined.includes('confirm you’re not a bot')) {
    return { ok: false, code: 'YOUTUBE_BLOCKED', message: 'YouTube bloqueó la descarga de este video/live y pide confirmar que no eres un bot o iniciar sesión. Prueba subiendo un archivo de video que ya tengas, o intenta con otro video más tarde.' };
  }
  return { ok: false, code: 'DOWNLOAD_FAILED', message: 'No se pudo descargar el video de YouTube (puede ser privado, borrado o estar restringido). Prueba subiendo un archivo de video que ya tengas.' };
}

// ------------------------- Cortar y subtitular con ffmpeg -----------------------
async function processClip({ sourceFile, jobDir, startSec, endSec, format, quality, subtitleSize, srtPath }) {
  const fmt = FORMATS[format] || FORMATS.tiktok;
  const targetH = quality === '720' ? Math.round(fmt.height * 720 / 1080) : fmt.height;
  const targetW = quality === '720' ? Math.round(fmt.width * 720 / 1080) : fmt.width;
  const fontSize = Math.round((SUBTITLE_SIZES[subtitleSize] || SUBTITLE_SIZES.mediano) * (targetH / 1080));
  const outFile = path.join(jobDir, 'clip.mp4');
  // Escalar para cubrir el marco y recortar al centro (sin deformar la imagen).
  let vf = `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,crop=${targetW}:${targetH}`;
  if (srtPath && fs.existsSync(srtPath)) {
    const style = `Fontname=DejaVu Sans,Fontsize=${fontSize},PrimaryColour=&HFFFFFF,OutlineColour=&H000000,BorderStyle=1,Outline=2,Shadow=0,Alignment=2,MarginV=60`;
    vf += `,subtitles=${srtPath.replace(/:/g, '\\:')}:force_style='${style}'`;
  }
  const args = [
    '-y', '-ss', String(startSec), '-to', String(endSec),
    '-i', sourceFile,
    '-vf', vf,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    outFile,
  ];
  const result = await runCommand('ffmpeg', args, { timeoutMs: 15 * 60 * 1000 });
  if (result.code !== 0 || !fs.existsSync(outFile)) {
    return { ok: false, message: 'ffmpeg no pudo cortar el video. Revisa las horas de inicio y fin y que el archivo de origen no esté dañado.' };
  }
  return { ok: true, file: outFile };
}

// ------------------------- El trabajo de un clip (en segundo plano) -------------
// La petición POST /api/clip solo crea el trabajo y devuelve su id.
// El trabajo pesado corre aquí, y la página consulta GET /api/clip/:id.
async function runClipJob(job) {
  const jobDir = path.join(JOBS_DIR, job.id);
  fs.mkdirSync(jobDir, { recursive: true });
  try {
    job.status = 'downloading';
    job.updatedAt = new Date().toISOString();
    saveJobs();

    let sourceFile = null;
    if (job.sourceFileId) {
      const up = path.join(UPLOADS_DIR, job.sourceFileId + '.mp4');
      if (!fs.existsSync(up)) throw Object.assign(new Error('Archivo subido no encontrado.'), { code: 'UPLOAD_NOT_FOUND' });
      sourceFile = up;
    } else {
      const meta = await fetchYouTubeMeta(job.youtubeUrl);
      if (meta) { job.videoTitle = meta.title; job.channel = meta.channel; }
      const targetH = job.quality === '720' ? 720 : 1080;
      const dl = await downloadYouTube(job.youtubeUrl, jobDir, targetH);
      if (!dl.ok) {
        job.status = 'error';
        job.errorCode = dl.code;
        job.error = dl.message;
        job.updatedAt = new Date().toISOString();
        saveJobs();
        return;
      }
      sourceFile = dl.file;
    }

    job.status = 'processing';
    job.updatedAt = new Date().toISOString();
    saveJobs();

    const srtText = buildSrt(job);
    let srtPath = null;
    if (srtText.trim()) {
      srtPath = path.join(jobDir, 'subs.srt');
      fs.writeFileSync(srtPath, srtText, 'utf8');
    }
    const done = await processClip({ sourceFile, jobDir, startSec: job.startSec, endSec: job.endSec, format: job.format, quality: job.quality, subtitleSize: job.subtitleSize, srtPath });
    if (!done.ok) {
      job.status = 'error';
      job.errorCode = 'PROCESS_FAILED';
      job.error = done.message;
    } else {
      job.status = 'ready';
      job.file = done.file;
      job.sizeBytes = fs.statSync(done.file).size;
    }
    job.updatedAt = new Date().toISOString();
    saveJobs();
  } catch (err) {
    job.status = 'error';
    job.errorCode = err.code || 'JOB_FAILED';
    job.error = err.message || 'Error desconocido al generar el clip.';
    job.updatedAt = new Date().toISOString();
    saveJobs();
  }
}

// ------------------------------ Rutas (API) ------------------------------------
function publicJob(job) {
  if (!job) return null;
  const { file, ...rest } = job;
  return { ...rest, downloadUrl: job.status === 'ready' ? `/api/clip/${job.id}/download` : null };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;
    const method = req.method;

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
      });
      return res.end();
    }

    // --- Página principal: solo dice que el servidor está vivo. ---
    if (method === 'GET' && pathname === '/') {
      return sendJson(res, 200, {
        name: 'LiveClip v2 — servidor',
        status: 'ok',
        ownerEmail: OWNER_EMAIL,
        youtubeApiConfigured: Boolean(YOUTUBE_API_KEY),
        adminConfigured: Boolean(ADMIN_PASSWORD),
        endpoints: ['GET /api/health', 'GET /api/formats', 'POST /api/clip', 'GET /api/clip/:id', 'GET /api/clip/:id/download', 'POST /api/upload', 'POST /api/register', 'GET /api/check-access', 'POST /api/admin/login', 'GET /api/admin/registrations', 'POST /api/admin/approve/:id', 'POST /api/admin/remove/:id', 'GET /admin'],
      });
    }

    // --- Salud: la usan el hosting y la página pública para saber si responde. ---
    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { status: 'ok', time: new Date().toISOString() });
    }

    // --- Formatos disponibles (para que la página pública los lea). ---
    if (method === 'GET' && pathname === '/api/formats') {
      return sendJson(res, 200, {
        formats: Object.fromEntries(Object.entries(FORMATS).map(([k, v]) => [k, { label: v.label, width: v.width, height: v.height, aspect: v.aspect }])),
        qualities: QUALITIES,
        subtitleSizes: Object.keys(SUBTITLE_SIZES),
        contextModes: ['automatico', 'manual'],
        maxClipSeconds: MAX_CLIP_SECONDS,
        maxWindowHoursBack: 12,
      });
    }

    // --- Panel del administrador (página HTML). ---
    if (method === 'GET' && pathname === '/admin') {
      const file = path.join(__dirname, 'public', 'admin.html');
      if (!fs.existsSync(file)) return sendJson(res, 404, { error: 'Panel no encontrado.' });
      return sendText(res, 200, fs.readFileSync(file, 'utf8'), 'text/html; charset=utf-8');
    }

    // --- Registro: una persona pide acceso. ---
    if (method === 'POST' && pathname === '/api/register') {
      const ip = getClientIp(req);
      if (!rateLimitOk(`reg:${ip}`, 5, 60 * 60 * 1000)) {
        return sendJson(res, 429, { error: 'Demasiadas solicitudes desde esta conexión. Espera una hora e inténtalo de nuevo.' });
      }
      const body = await readJsonBody(req);
      const name = (body.name || '').toString().trim();
      const email = (body.email || '').toString().trim().toLowerCase();
      const platform = (body.platform || body.where || '').toString().trim();
      if (!name || !isValidEmail(email)) {
        return sendJson(res, 400, { error: 'Faltan datos: escribe tu nombre y un correo válido.' });
      }
      if (registrations.some((r) => r.email === email)) {
        return sendJson(res, 409, { error: 'Ese correo ya tiene un registro. Si ya pediste acceso, espera a que Michael lo revise.' });
      }
      const reg = { id: newId(), name, email, platform, status: 'pendiente', createdAt: new Date().toISOString() };
      registrations.push(reg);
      saveRegistrations();
      return sendJson(res, 201, { ok: true, registration: reg, message: `Registro recibido. Michael (${OWNER_EMAIL}) lo revisa y decide si te da acceso.` });
    }

    // --- ¿Esta persona ya tiene acceso aprobado? (la página pública lo consulta). ---
    if (method === 'GET' && pathname === '/api/check-access') {
      const email = (url.searchParams.get('email') || '').toLowerCase().trim();
      const reg = registrations.find((r) => r.email === email);
      return sendJson(res, 200, { approved: Boolean(reg && reg.status === 'aprobado') });
    }

    // --- Login del dueño. ---
    if (method === 'POST' && pathname === '/api/admin/login') {
      if (!ADMIN_PASSWORD) {
        return sendJson(res, 500, { error: 'El administrador no está configurado en este servidor (falta ADMIN_PASSWORD). Ver la guía.' });
      }
      const body = await readJsonBody(req);
      const password = (body.password || '').toString();
      // Comparación en tiempo constante para no filtrar la contraseña por tiempos.
      const a = Buffer.from(password);
      const b = Buffer.from(ADMIN_PASSWORD);
      const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      if (!ok) return sendJson(res, 401, { error: 'Contraseña incorrecta.' });
      const token = crypto.randomBytes(32).toString('hex');
      adminTokens.set(token, Date.now() + 12 * 60 * 60 * 1000);
      return sendJson(res, 200, { ok: true, token });
    }

    // --- Panel: ver registros (solo el dueño). ---
    if (method === 'GET' && pathname === '/api/admin/registrations') {
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Acceso denegado. Entra como administrador primero.' });
      return sendJson(res, 200, {
        count: registrations.length,
        approvedCount: registrations.filter((r) => r.status === 'aprobado').length,
        pendingCount: registrations.filter((r) => r.status === 'pendiente').length,
        registrations: [...registrations].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      });
    }

    // --- Panel: aprobar un registro. ---
    const approveMatch = pathname.match(/^\/api\/admin\/approve\/([A-Za-z0-9-]+)$/);
    if (method === 'POST' && approveMatch) {
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Acceso denegado. Entra como administrador primero.' });
      const reg = registrations.find((r) => r.id === approveMatch[1]);
      if (!reg) return sendJson(res, 404, { error: 'Registro no encontrado.' });
      reg.status = 'aprobado';
      saveRegistrations();
      return sendJson(res, 200, { ok: true, registration: reg });
    }

    // --- Panel: quitar el acceso a una persona (por ejemplo, si no pagó el mes). ---
    const removeMatch = pathname.match(/^\/api\/admin\/remove\/([A-Za-z0-9-]+)$/);
    if (method === 'POST' && removeMatch) {
      if (!isAdmin(req)) return sendJson(res, 401, { error: 'Acceso denegado. Entra como administrador primero.' });
      const idx = registrations.findIndex((r) => r.id === removeMatch[1]);
      if (idx === -1) return sendJson(res, 404, { error: 'Registro no encontrado.' });
      const [removed] = registrations.splice(idx, 1);
      saveRegistrations();
      return sendJson(res, 200, { ok: true, removed });
    }

    // --- Subir un archivo de video (alternativa cuando YouTube bloquea la descarga). ---
    // Cuerpo = el video tal cual (video/mp4, video/quicktime, video/webm...).
    if (method === 'POST' && pathname === '/api/upload') {
      const ip = getClientIp(req);
      if (!rateLimitOk(`up:${ip}`, 5, 60 * 60 * 1000)) {
        return sendJson(res, 429, { error: 'Demasiadas subidas desde esta conexión. Espera una hora.' });
      }
      const buf = await readBody(req, MAX_UPLOAD_BYTES);
      if (!buf.length) return sendJson(res, 400, { error: 'No llegó ningún archivo.' });
      const fileId = newId();
      fs.writeFileSync(path.join(UPLOADS_DIR, fileId + '.mp4'), buf);
      return sendJson(res, 201, { ok: true, fileId, sizeBytes: buf.length });
    }

    // --- Crear un clip. ---
    if (method === 'POST' && pathname === '/api/clip') {
      const ip = getClientIp(req);
      if (!rateLimitOk(`clip:${ip}`, 10, 60 * 60 * 1000)) {
        return sendJson(res, 429, { error: 'Demasiados clips desde esta conexión. Espera una hora.' });
      }
      const body = await readJsonBody(req);
      const startSec = parseTime(body.startTime ?? body.start);
      const endSec = parseTime(body.endTime ?? body.end);
      const format = (body.format || 'tiktok').toString().toLowerCase();
      const quality = (body.quality || '1080').toString();
      const subtitleSize = (body.subtitleSize || body.subtitle_size || 'mediano').toString().toLowerCase();
      const contextMode = (body.contextMode || body.context_mode || 'automatico').toString().toLowerCase();
      if (startSec === null || endSec === null || endSec <= startSec) {
        return sendJson(res, 400, { error: 'Horas no válidas: la hora de fin debe ser mayor que la de inicio. Usa el formato 24 horas, por ejemplo 13:00:00 a 14:00:00.' });
      }
      if (endSec - startSec > MAX_CLIP_SECONDS) {
        return sendJson(res, 400, { error: `El clip es demasiado largo: máximo ${MAX_CLIP_SECONDS / 60} minutos por clip.` });
      }
      if (!FORMATS[format]) return sendJson(res, 400, { error: 'Formato no válido. Usa tiktok, instagram o facebook.' });
      if (!QUALITIES.includes(quality)) return sendJson(res, 400, { error: 'Calidad no válida. Usa 1080 o 720.' });
      if (!SUBTITLE_SIZES[subtitleSize]) return sendJson(res, 400, { error: 'Tamaño de subtítulo no válido. Usa grande, mediano o pequeno.' });
      if (!['automatico', 'manual'].includes(contextMode)) return sendJson(res, 400, { error: 'Modo de contexto no válido. Usa automatico o manual.' });
      if (contextMode === 'manual' && !(body.contextText || '').toString().trim()) {
        return sendJson(res, 400, { error: 'Elegiste contexto manual: escribe el texto que quieres al inicio del clip.' });
      }
      const hasYouTube = Boolean(body.youtubeUrl);
      const hasUpload = Boolean(body.sourceFileId);
      if (!hasYouTube && !hasUpload) {
        return sendJson(res, 400, { error: 'Falta el video: pega un enlace de YouTube o sube un archivo primero.' });
      }
      if (hasYouTube && !isYouTubeUrl(body.youtubeUrl)) {
        return sendJson(res, 400, { error: 'Ese enlace no es de YouTube. Pega un enlace de youtube.com o youtu.be.' });
      }
      const job = {
        id: newId(),
        status: 'pending',
        youtubeUrl: hasYouTube ? body.youtubeUrl : null,
        sourceFileId: hasUpload ? body.sourceFileId : null,
        startSec, endSec,
        startTime: formatHMS(startSec),
        endTime: formatHMS(endSec),
        format, quality, subtitleSize, contextMode,
        contextText: (body.contextText || '').toString(),
        subtitles: Array.isArray(body.subtitles) ? body.subtitles : [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      jobs[job.id] = job;
      saveJobs();
      // El trabajo pesado corre en segundo plano; no bloquea la respuesta.
      runClipJob(job).catch(() => {});
      return sendJson(res, 202, { ok: true, job: publicJob(job), message: 'Clip en proceso. Consulta su estado con GET /api/clip/' + job.id });
    }

    // --- Estado de un clip. ---
    const clipMatch = pathname.match(/^\/api\/clip\/([A-Za-z0-9-]+)$/);
    if (method === 'GET' && clipMatch) {
      const job = jobs[clipMatch[1]];
      if (!job) return sendJson(res, 404, { error: 'Clip no encontrado.' });
      return sendJson(res, 200, { job: publicJob(job) });
    }

    // --- Descargar el MP4 del clip. ---
    const dlMatch = pathname.match(/^\/api\/clip\/([A-Za-z0-9-]+)\/download$/);
    if (method === 'GET' && dlMatch) {
      const job = jobs[dlMatch[1]];
      if (!job) return sendJson(res, 404, { error: 'Clip no encontrado.' });
      if (job.status !== 'ready' || !job.file || !fs.existsSync(job.file)) {
        return sendJson(res, 409, { error: 'El clip todavía no está listo' + (job.error ? `: ${job.error}` : '. Consulta su estado primero.'), status: job.status, errorCode: job.errorCode || null });
      }
      const stat = fs.statSync(job.file);
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="liveclip-${job.id}.mp4"`,
        'Access-Control-Allow-Origin': '*',
      });
      fs.createReadStream(job.file).pipe(res);
      return;
    }

    return sendJson(res, 404, { error: 'Ruta no encontrada.' });
  } catch (err) {
    if (err && err.message === 'BODY_TOO_LARGE') {
      return sendJson(res, 413, { error: 'El archivo o la petición es demasiado grande.' });
    }
    console.error('Error:', err);
    return sendJson(res, 500, { error: 'Error interno del servidor.' });
  }
});

// ------------------- Limpieza: borrar clips viejos (cada 6 horas) -----------------
// Los clips se guardan 48 horas para descargarlos. Después se borran solos
// para que el disco del hosting no se llene.
function cleanupOldJobs() {
  const limit = Date.now() - 48 * 60 * 60 * 1000;
  for (const [id, job] of Object.entries(jobs)) {
    if (new Date(job.createdAt).getTime() < limit) {
      try { fs.rmSync(path.join(JOBS_DIR, id), { recursive: true, force: true }); } catch (_) {}
      delete jobs[id];
    }
  }
  saveJobs();
}
setInterval(cleanupOldJobs, 6 * 60 * 60 * 1000);

// --------------------------------- Arranque --------------------------------------
server.listen(PORT, () => {
  console.log(`LiveClip v2 escuchando en el puerto ${PORT}`);
  console.log(`Dueño: ${OWNER_EMAIL}`);
  console.log(`Panel del administrador: http://localhost:${PORT}/admin`);
  if (!ADMIN_PASSWORD) {
    console.log('AVISO: no hay ADMIN_PASSWORD. El panel de administrador no funcionará hasta que la pongas en el hosting.');
  }
  // Aviso de herramientas (no impide arrancar: el error sale al pedir el clip).
  for (const tool of ['ffmpeg', 'yt-dlp']) {
    const found = (() => { try { require('child_process').execSync(`which ${tool}`, { stdio: 'ignore' }); return true; } catch (_) { return false; } })();
    console.log(`${tool}: ${found ? 'disponible' : 'NO encontrado (se necesita para los clips)'}`);
  }
});
