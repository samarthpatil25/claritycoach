// Moreway reviews backend: private invite links, review submissions (text, voice or video), owner approval.
// Storage is a key-value store (Netlify Blobs in production):
//   r/<id>          review JSON            t/<token>   invite JSON
//   mu/<mid>        media upload meta      mc/<mid>/<n> media chunk bytes
//   s/<token>       admin session          mt/<token>  short-lived media token (admin playback)
//   admin           { salt, hash }         (password set once, on first visit to the admin page)

export const PROMISES = ['Confidentiality', 'Trust', 'Understanding', 'Root found', 'Lasting solution'];
const MAX_TEXT = 700, SESSION_DAYS = 30;
export const CHUNK = 3 * 1024 * 1024;                      // raw bytes per upload request (base64 stays under 6 MB)
export const MAX_MEDIA = { audio: 15 * 1024 * 1024, video: 60 * 1024 * 1024 };

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
});
const bad = (msg, status = 400) => json({ ok: false, error: msg }, status);
const rid = (n = 16) => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const clean = (v, max = MAX_TEXT) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const b64ToBytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const capW = w => w.charAt(0).toUpperCase() + w.slice(1);
const maskW = w => { const n = w.length; if (n <= 3) return w.charAt(0) + '*'.repeat(n - 1); const k = Math.ceil(n / 2); return w.slice(0, k) + '*'.repeat(n - k - 1) + w.charAt(n - 1); };
export const shownName = (name, style) => {
  const ws = String(name || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).map(capW);
  if (!ws.length) return 'Anonymous';
  return style === 'first' ? ws[0] : style === 'masked' ? ws.map(maskW).join(' ') : ws.join(' ');
};
const isTok = (t, n) => new RegExp('^[a-f0-9]{' + n + '}$').test(t);

async function hashPw(pw, saltHex) {
  const salt = Uint8Array.from(saltHex.match(/../g).map(h => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 210000, hash: 'SHA-256' }, key, 256);
  return [...new Uint8Array(bits)].map(b => b.toString(16).padStart(2, '0')).join('');
}
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };

async function isAdmin(req, store) {
  const h = req.headers.get('authorization') || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!isTok(tok, 48)) return false;
  const s = await store.get('s/' + tok, { type: 'json' });
  return !!(s && s.exp > Date.now());
}

async function openInvite(store, t) {
  if (!isTok(t, 24)) return { err: bad('This review link is not valid.', 404) };
  const inv = await store.get('t/' + t, { type: 'json' });
  if (!inv) return { err: bad('This review link is not valid.', 404) };
  if (inv.closed) return { err: bad('This review link has been closed. Thank you for your interest!', 410) };
  if (inv.multi ? (inv.uses || 0) >= inv.max : inv.used) return { err: bad(inv.multi ? 'This review link has reached its limit. Thank you!' : 'This review link has already been used. Thank you!', 410) };
  return { inv };
}

const publicView = r => ({
  id: r.id, date: r.approvedAt || r.createdAt, stars: r.stars, rating: r.stars.filter(Boolean).length,
  text: r.text, headline: r.headline || '', who: r.who, media: r.media ? r.media.kind : null, featured: !!r.featured
});

async function allReviews(store) {
  const { blobs } = await store.list({ prefix: 'r/' });
  const out = await Promise.all(blobs.map(b => store.get(b.key, { type: 'json' })));
  return out.filter(Boolean).sort((a, b) => b.createdAt - a.createdAt);
}

async function deleteMedia(store, m) {
  if (!m) return;
  for (let n = 0; n < m.chunks; n++) await store.delete(`mc/${m.mid}/${n}`);
  await store.delete('mu/' + m.mid);
}

// Serves stored media with HTTP Range support, one stored chunk at most per response.
async function serveMedia(req, store, m, cache) {
  const range = req.headers.get('range');
  let start = 0;
  if (range) { const g = /bytes=(\d*)-(\d*)/.exec(range); if (g) start = g[1] === '' ? Math.max(0, m.size - (+g[2] || 0)) : +g[1]; }
  if (start >= m.size) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${m.size}` } });
  const n = Math.floor(start / m.chunkSize), cStart = n * m.chunkSize;
  const buf = await store.get(`mc/${m.mid}/${n}`, { type: 'arrayBuffer' });
  if (!buf) return bad('Not found', 404);
  let end = cStart + buf.byteLength - 1;
  if (range) { const g = /bytes=\d*-(\d+)/.exec(range); if (g && +g[1] < end) end = +g[1]; }
  const part = buf.slice(start - cStart, end - cStart + 1);
  const whole = !range && m.chunks === 1;
  return new Response(part, {
    status: whole ? 200 : 206,
    headers: {
      'content-type': m.type, 'accept-ranges': 'bytes', 'content-length': String(part.byteLength), 'cache-control': cache,
      ...(whole ? {} : { 'content-range': `bytes ${start}-${end}/${m.size}` })
    }
  });
}

export async function handle(req, store) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/api\/reviews\/?/, '').replace(/\/$/, '');
  const method = req.method;
  let body = {};
  if (method === 'POST') { try { body = await req.json(); } catch { return bad('Bad request'); } }

  // ---------- public ----------
  if (method === 'GET' && path === 'public') {
    const list = (await allReviews(store)).filter(r => r.status === 'approved').map(publicView)
      .sort((a, b) => (b.featured - a.featured) || (b.date - a.date));
    return new Response(JSON.stringify({ ok: true, promises: PROMISES, reviews: list }), {
      headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=60' }
    });
  }

  if (method === 'GET' && path === 'invite') {
    const { inv, err } = await openInvite(store, url.searchParams.get('t') || '');
    if (err) return err;
    return json({ ok: true, name: inv.multi ? '' : inv.name, promises: PROMISES, chunkSize: CHUNK, max: MAX_MEDIA });
  }

  if (method === 'POST' && path === 'media/start') {
    const t = String(body.token || ''); const { err } = await openInvite(store, t); if (err) return err;
    const kind = body.kind === 'video' ? 'video' : body.kind === 'audio' ? 'audio' : '';
    const type = String(body.type || '').split(';')[0].toLowerCase();
    const size = Math.floor(+body.size || 0);
    if (!kind || !new RegExp('^' + kind + '/[a-z0-9.+-]+$').test(type)) return bad('That file type is not supported.');
    if (size < 1) return bad('That recording is empty. Please record again.');
    if (size > MAX_MEDIA[kind]) return bad(kind === 'video' ? 'That video is too big. Please keep it under 2 minutes, or record it here.' : 'That voice note is too big. Please keep it under 2 minutes.');
    const mid = rid(8);
    await store.setJSON('mu/' + mid, { token: t, kind, type, size, chunkSize: CHUNK, chunks: Math.ceil(size / CHUNK), at: Date.now() });
    return json({ ok: true, mid, chunkSize: CHUNK });
  }

  if (method === 'POST' && path === 'media/chunk') {
    const t = String(body.token || ''); const { err } = await openInvite(store, t); if (err) return err;
    const mid = String(body.mid || ''), n = Math.floor(+body.n);
    if (!isTok(mid, 16)) return bad('Upload not found.', 404);
    const m = await store.get('mu/' + mid, { type: 'json' });
    if (!m || m.token !== t) return bad('Upload not found.', 404);
    if (!(n >= 0 && n < m.chunks) || typeof body.data !== 'string') return bad('Bad upload piece.');
    const bytes = b64ToBytes(body.data);
    const expect = n < m.chunks - 1 ? m.chunkSize : m.size - m.chunkSize * (m.chunks - 1);
    if (bytes.length !== expect) return bad('Upload piece was damaged. Please try again.');
    await store.set(`mc/${mid}/${n}`, bytes);
    return json({ ok: true });
  }

  if (method === 'POST' && path === 'submit') {
    const t = String(body.token || ''); const { inv, err } = await openInvite(store, t); if (err) return err;
    if (body.consent !== true) return bad('Please tick the consent box.');
    const stars = Array.isArray(body.stars) && body.stars.length === 5 ? body.stars.map(Boolean) : null;
    if (!stars) return bad('Please choose your stars.');
    const a = body.answers || {};
    const answers = {
      nameStyle: ['first', 'masked', 'full'].includes(a.nameStyle) ? a.nameStyle : 'first', name: clean(a.name, 60), age: clean(a.age, 3).replace(/\D/g, ''), gender: clean(a.gender, 20),
      problem: clean(a.problem), duration: clean(a.duration, 60), root: clean(a.root), after: clean(a.after),
      plan: clean(a.plan), now: clean(a.now, 200)
    };
    if (answers.age && (+answers.age < 10 || +answers.age > 99)) answers.age = '';
    if (!answers.name) return bad('Please type your name in step 2. You choose how much of it is shown.');
    const text = clean(body.text, 2500), headline = clean(body.headline, 160);
    let media = null;
    if (body.media && body.media.mid) {
      const mid = String(body.media.mid);
      const m = isTok(mid, 16) ? await store.get('mu/' + mid, { type: 'json' }) : null;
      if (!m || m.token !== t) return bad('Your recording did not finish uploading. Please try again.');
      const { blobs } = await store.list({ prefix: `mc/${mid}/` });
      if (blobs.length !== m.chunks) return bad('Your recording did not finish uploading. Please try again.');
      media = { mid, kind: m.kind, type: m.type, size: m.size, chunks: m.chunks, chunkSize: m.chunkSize };
    }
    if (!text && !media) return bad('Please write a few lines, or add a voice note or video.');
    const id = Date.now().toString(36) + rid(4);
    const review = { id, createdAt: Date.now(), status: 'pending', featured: false, stars, answers, text, original: text, headline, who: shownName(answers.name, answers.nameStyle), media, invite: inv.name, shared: !!inv.multi };
    await store.setJSON('r/' + id, review);
    if (inv.multi) {
      const fresh = (await store.get('t/' + t, { type: 'json' })) || inv;
      await store.setJSON('t/' + t, { ...fresh, uses: (fresh.uses || 0) + 1, lastAt: Date.now() });
    } else await store.setJSON('t/' + t, { ...inv, used: true, review: id, usedAt: Date.now() });
    return json({ ok: true });
  }

  if (method === 'GET' && (path === 'media' || path === 'audio')) {
    const id = url.searchParams.get('id') || '';
    if (!/^[a-z0-9]{6,20}$/.test(id)) return bad('Not found', 404);
    const r = await store.get('r/' + id, { type: 'json' });
    if (!r || !r.media) return bad('Not found', 404);
    if (r.status !== 'approved') {
      const mt = url.searchParams.get('m') || '';
      const ok = isTok(mt, 32) && (await store.get('mt/' + mt, { type: 'json' }))?.exp > Date.now();
      if (!ok && !(await isAdmin(req, store))) return bad('Not found', 404);
    }
    return serveMedia(req, store, r.media, r.status === 'approved' ? 'public, max-age=86400' : 'no-store');
  }

  // ---------- owner ----------
  if (method === 'GET' && path === 'admin/status') {
    return json({ ok: true, setup: !!(await store.get('admin', { type: 'json' })) });
  }

  if (method === 'POST' && (path === 'admin/setup' || path === 'admin/login')) {
    const pw = String(body.password || '');
    const rec = await store.get('admin', { type: 'json' });
    if (path === 'admin/setup') {
      if (rec) return bad('A password is already set. Please log in.', 409);
      if (pw.length < 8) return bad('Use at least 8 characters.');
      const salt = rid(16);
      await store.setJSON('admin', { salt, hash: await hashPw(pw, salt), at: Date.now() });
    } else {
      if (!rec) return bad('Set your password first.', 409);
      await new Promise(r => setTimeout(r, 400));
      if (!same(await hashPw(pw, rec.salt), rec.hash)) return bad('Wrong password.', 401);
    }
    const tok = rid(24);
    await store.setJSON('s/' + tok, { exp: Date.now() + SESSION_DAYS * 864e5 });
    return json({ ok: true, session: tok });
  }

  if (path.startsWith('admin/')) {
    if (!(await isAdmin(req, store))) return bad('Please log in again.', 401);

    if (method === 'GET' && path === 'admin/list') {
      return json({ ok: true, promises: PROMISES, reviews: await allReviews(store) });
    }

    if (method === 'POST' && path === 'admin/mediatoken') {
      const tok = rid(16);
      await store.setJSON('mt/' + tok, { exp: Date.now() + 15 * 60e3 });
      return json({ ok: true, token: tok });
    }

    if (method === 'POST' && path === 'admin/invite') {
      const name = clean(body.name, 40);
      const token = rid(12);
      if (body.shared) {
        const max = Math.floor(+body.max);
        if (!(max >= 1 && max <= 1000)) return bad('Set a limit between 1 and 1000 reviews.');
        await store.setJSON('t/' + token, { name, createdAt: Date.now(), multi: true, max, uses: 0, closed: false });
      } else await store.setJSON('t/' + token, { name, createdAt: Date.now(), used: false });
      return json({ ok: true, token });
    }

    if (method === 'POST' && path === 'admin/link') {
      const token = String(body.token || '');
      if (!isTok(token, 24)) return bad('Link not found.', 404);
      const inv = await store.get('t/' + token, { type: 'json' });
      if (!inv) return bad('Link not found.', 404);
      if (body.action === 'close') inv.closed = true;
      else if (body.action === 'open') inv.closed = false;
      else if (body.action === 'limit' && inv.multi) {
        const max = Math.floor(+body.max);
        if (!(max >= 1 && max <= 1000)) return bad('Set a limit between 1 and 1000 reviews.');
        inv.max = max;
      } else return bad('Unknown action');
      await store.setJSON('t/' + token, inv);
      return json({ ok: true, invite: { token, ...inv } });
    }

    if (method === 'GET' && path === 'admin/invites') {
      const { blobs } = await store.list({ prefix: 't/' });
      const inv = await Promise.all(blobs.map(async b => ({ token: b.key.slice(2), ...(await store.get(b.key, { type: 'json' })) })));
      return json({ ok: true, invites: inv.filter(i => i.createdAt).sort((a, b) => b.createdAt - a.createdAt) });
    }

    if (method === 'POST' && path === 'admin/update') {
      const id = String(body.id || '');
      if (!/^[a-z0-9]{6,20}$/.test(id)) return bad('Not found', 404);
      const r = await store.get('r/' + id, { type: 'json' });
      if (!r) return bad('Not found', 404);
      if (typeof body.text === 'string') r.text = clean(body.text, 2500);
      if (typeof body.headline === 'string') r.headline = clean(body.headline, 160);
      if (typeof body.who === 'string') r.who = clean(body.who, 80) || r.who;
      const act = body.action;
      if (act === 'approve') { r.status = 'approved'; r.approvedAt = r.approvedAt || Date.now(); }
      else if (act === 'hide') { r.status = 'hidden'; r.featured = false; }
      else if (act === 'pending') { r.status = 'pending'; }
      else if (act === 'feature') { r.featured = true; if (r.status !== 'approved') { r.status = 'approved'; r.approvedAt = Date.now(); } }
      else if (act === 'unfeature') { r.featured = false; }
      else if (act === 'delete') { await store.delete('r/' + id); await deleteMedia(store, r.media); return json({ ok: true, deleted: true }); }
      else if (act !== 'save') return bad('Unknown action');
      await store.setJSON('r/' + id, r);
      return json({ ok: true, review: r });
    }

    if (method === 'POST' && path === 'admin/logout') {
      const tok = (req.headers.get('authorization') || '').slice(7).trim();
      await store.delete('s/' + tok);
      return json({ ok: true });
    }
  }

  return bad('Not found', 404);
}
