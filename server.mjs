import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 80);
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || '/app/public');
const COMMENTS_DIR = path.resolve(process.env.COMMENTS_DIR || '/data/comments');
const MAX_BODY_BYTES = 32 * 1024;
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

const VALID_KINDS = new Set([
  'text',
  'table-cell',
  'table-row',
  'table',
  'diagram-pin',
  'diagram',
  'page',
]);

// Per-slug serialized write queues to avoid race conditions
const queues = new Map();
function withSlugLock(slug, fn) {
  const prev = queues.get(slug) || Promise.resolve();
  const next = prev.then(fn, fn);
  queues.set(slug, next.catch(() => {}));
  return next;
}

// Soft in-memory per-IP rate limiter (60 writes / 10 min)
const rateBuckets = new Map();
function checkRateLimit(req) {
  const ip =
    String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
  const now = Date.now();
  const windowMs = 10 * 60 * 1000;
  let list = rateBuckets.get(ip) || [];
  list = list.filter((ts) => now - ts < windowMs);
  if (list.length >= 60) {
    rateBuckets.set(ip, list);
    return false;
  }
  list.push(now);
  rateBuckets.set(ip, list);
  return true;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function readBodyJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('Payload too large');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    const err = new Error('Invalid JSON');
    err.status = 400;
    throw err;
  }
}

function commentFilePath(slug) {
  return path.join(COMMENTS_DIR, `${slug}.json`);
}

async function readDoc(slug) {
  try {
    const raw = await fs.readFile(commentFilePath(slug), 'utf8');
    const parsed = JSON.parse(raw);
    return { comments: Array.isArray(parsed.comments) ? parsed.comments : [] };
  } catch {
    return { comments: [] };
  }
}

async function writeDoc(slug, doc) {
  await fs.mkdir(COMMENTS_DIR, { recursive: true });
  const target = commentFilePath(slug);
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, target);
}

function cleanStr(val, maxLen) {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function cleanPin(pin) {
  if (!pin || typeof pin !== 'object') return null;
  const x = Number(pin.xPct);
  const y = Number(pin.yPct);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x < 0 || x > 100 || y < 0 || y > 100) return null;
  return {
    xPct: Math.round(x * 100) / 100,
    yPct: Math.round(y * 100) / 100,
  };
}

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  // /api/comments/:slug or /api/comments/:slug/:id
  if (parts[0] !== 'api' || parts[1] !== 'comments' || parts.length < 3 || parts.length > 4) {
    return sendJson(res, 404, { error: 'Not found' });
  }

  const slug = decodeURIComponent(parts[2]);
  if (!SLUG_RE.test(slug)) {
    return sendJson(res, 400, { error: 'Invalid guide slug' });
  }

  if (req.method === 'GET' && parts.length === 3) {
    const doc = await readDoc(slug);
    return sendJson(res, 200, doc);
  }

  if (req.method === 'POST' && parts.length === 3) {
    if (!checkRateLimit(req)) {
      return sendJson(res, 429, { error: 'Too many requests, please wait a moment.' });
    }
    let payload;
    try {
      payload = await readBodyJson(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }

    const author = cleanStr(payload.author, 80);
    const body = cleanStr(payload.body, 4000);
    if (!author) return sendJson(res, 400, { error: 'Please enter your name.' });
    if (!body) return sendJson(res, 400, { error: 'Please enter a comment.' });

    const kind = VALID_KINDS.has(payload.kind) ? payload.kind : 'text';
    const pin = kind === 'diagram-pin' ? cleanPin(payload.pin) : null;
    if (kind === 'diagram-pin' && !pin) {
      return sendJson(res, 400, { error: 'Invalid diagram pin coordinates.' });
    }

    const comment = {
      id: `c_${crypto.randomBytes(6).toString('hex')}`,
      kind,
      author,
      body,
      quote: cleanStr(payload.quote, 600),
      anchorId: cleanStr(payload.anchorId, 120),
      anchorLabel: cleanStr(payload.anchorLabel, 160),
      anchorText: cleanStr(payload.anchorText, 300),
      offset: Number.isFinite(Number(payload.offset)) ? Math.max(0, Math.floor(Number(payload.offset))) : 0,
      pin,
      createdAt: new Date().toISOString(),
      resolved: false,
      resolvedAt: null,
      resolvedBy: null,
      archived: false,
      archivedAt: null,
      archivedBy: null,
      replies: [],
    };

    await withSlugLock(slug, async () => {
      const doc = await readDoc(slug);
      doc.comments.push(comment);
      await writeDoc(slug, doc);
    });

    return sendJson(res, 201, { comment });
  }

  if (req.method === 'PATCH' && parts.length === 4) {
    if (!checkRateLimit(req)) {
      return sendJson(res, 429, { error: 'Too many requests, please wait a moment.' });
    }
    const id = decodeURIComponent(parts[3]);
    let payload;
    try {
      payload = await readBodyJson(req);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }

    const action = cleanStr(payload.action, 32);
    let updated = null;
    let errMsg = '';
    let errCode = 400;

    await withSlugLock(slug, async () => {
      const doc = await readDoc(slug);
      const item = doc.comments.find((c) => c.id === id);
      if (!item) {
        errCode = 404;
        errMsg = 'Comment not found';
        return;
      }

      if (action === 'reply') {
        const by = cleanStr(payload.by, 80);
        const body = cleanStr(payload.body, 4000);
        if (!by || !body) {
          errCode = 400;
          errMsg = 'Name and reply text are required.';
          return;
        }
        if (!Array.isArray(item.replies)) item.replies = [];
        item.replies.push({
          id: `r_${crypto.randomBytes(5).toString('hex')}`,
          by,
          at: new Date().toISOString(),
          body,
        });
      } else if (action === 'resolve') {
        item.resolved = true;
        item.resolvedAt = new Date().toISOString();
        item.resolvedBy = cleanStr(payload.by, 80) || 'reviewer';
      } else if (action === 'reopen') {
        item.resolved = false;
        item.resolvedAt = null;
        item.resolvedBy = null;
      } else if (action === 'archive') {
        item.archived = true;
        item.archivedAt = new Date().toISOString();
        item.archivedBy = cleanStr(payload.by, 80) || 'reviewer';
      } else if (action === 'unarchive') {
        item.archived = false;
        item.archivedAt = null;
        item.archivedBy = null;
      } else {
        errCode = 400;
        errMsg = 'Unsupported action';
        return;
      }

      await writeDoc(slug, doc);
      updated = item;
    });

    if (errMsg) return sendJson(res, errCode, { error: errMsg });
    return sendJson(res, 200, { comment: updated });
  }

  return sendJson(res, 405, { error: 'Method not allowed' });
}

async function handleStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method Not Allowed');
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad Request');
    return;
  }

  const safeRel = path.normalize(pathname).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = path.join(PUBLIC_DIR, safeRel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }

  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  if (stat.isDirectory()) {
    // Always issue relative redirect so .dev HSTS never downgrades to http://
    if (!pathname.endsWith('/')) {
      res.writeHead(301, {
        Location: `${pathname}/`,
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }
    filePath = path.join(filePath, 'index.html');
    try {
      stat = await fs.stat(filePath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('ok\n');
      return;
    }
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    await handleStatic(req, res, url);
  } catch (err) {
    console.error('Server error:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    }
  }
});

await fs.mkdir(COMMENTS_DIR, { recursive: true });
server.listen(PORT, '0.0.0.0', () => {
  console.log(`digify-guides listening on :${PORT} (public=${PUBLIC_DIR}, comments=${COMMENTS_DIR})`);
});
