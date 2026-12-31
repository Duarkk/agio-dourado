const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { db, slugify } = require('./db');

const app = express();
const PORT = process.env.PORT || 3000;

const UPLOADS_DIR = path.join(__dirname, 'public', 'uploads');
const AUDIO_DIR = path.join(__dirname, 'public', 'audio');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(AUDIO_DIR, { recursive: true });

class SQLiteSessionStore extends session.Store {
  constructor() {
    super();
    this.cleanupTimer = setInterval(() => {
      try {
        db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
      } catch (_) {}
    }, 1000 * 60 * 30);
    if (this.cleanupTimer.unref) this.cleanupTimer.unref();
  }

  get(sid, cb) {
    try {
      const row = db.prepare('SELECT data, expires FROM sessions WHERE sid = ?').get(sid);
      if (!row || row.expires < Date.now()) {
        if (row) db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
        return cb(null, null);
      }
      return cb(null, JSON.parse(row.data));
    } catch (err) {
      return cb(err);
    }
  }

  set(sid, sess, cb) {
    try {
      const maxAge = sess.cookie && sess.cookie.maxAge ? sess.cookie.maxAge : 1000 * 60 * 60 * 24 * 7;
      const expires = Date.now() + maxAge;
      const data = JSON.stringify(sess);
      db.prepare(`
        INSERT INTO sessions (sid, data, expires)
        VALUES (?, ?, ?)
        ON CONFLICT(sid) DO UPDATE SET data = excluded.data, expires = excluded.expires
      `).run(sid, data, expires);
      return cb && cb(null);
    } catch (err) {
      return cb && cb(err);
    }
  }

  destroy(sid, cb) {
    try {
      db.prepare('DELETE FROM sessions WHERE sid = ?').run(sid);
      return cb && cb(null);
    } catch (err) {
      return cb && cb(err);
    }
  }

  touch(sid, sess, cb) {
    this.set(sid, sess, cb);
  }
}

app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true }));

app.use(session({
  store: new SQLiteSessionStore(),
  name: 'agio.sid',
  secret: process.env.SESSION_SECRET || 'agio-dourado-segredo-sombrio-mude-em-producao',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: false,
    maxAge: 1000 * 60 * 60 * 24 * 7
  }
}));

app.use(express.static(path.join(__dirname, 'public')));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.png';
    const safeExt = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext) ? ext : '.png';
    const unique = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${safeExt}`;
    cb(null, unique);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) {
      return cb(null, true);
    }
    cb(new Error('Apenas arquivos de imagem são permitidos.'));
  }
});

const itemUploadFields = upload.fields([
  { name: 'images', maxCount: 3 },          // recortes finais exibidos na loja/modal
  { name: 'original_images', maxCount: 3 }   // arquivos originais (usados para permitir re-recorte sem perda)
]);

const contractUploadFields = upload.fields([
  { name: 'image', maxCount: 1 },       // original enviado pelo mestre
  { name: 'card_image', maxCount: 1 },  // recorte paisagem exibido no card
  { name: 'modal_image', maxCount: 1 }  // recorte 9:16 exibido no modal
]);

function getContractUploaded(req) {
  const files = (req.files && !Array.isArray(req.files)) ? req.files : {};
  return {
    original: Array.isArray(files.image) ? files.image[0] : null,
    card: Array.isArray(files.card_image) ? files.card_image[0] : null,
    modal: Array.isArray(files.modal_image) ? files.modal_image[0] : null
  };
}

function getUploadedMap(req) {
  const files = (req.files && !Array.isArray(req.files)) ? req.files : {};
  return {
    display: Array.isArray(files.images) ? files.images : [],
    originals: Array.isArray(files.original_images) ? files.original_images : []
  };
}

// ==================== SSE ====================
const sseClients = new Set();

function sendSseEvent(client, eventName, payload) {
  try {
    client.res.write(`event: ${eventName}\n`);
    client.res.write(`data: ${JSON.stringify(payload)}\n\n`);
  } catch (_) {}
}

function broadcastToUser(userId, eventName, payload) {
  for (const client of sseClients) {
    if (client.userId === Number(userId)) {
      sendSseEvent(client, eventName, payload);
    }
  }
}

function broadcastToAdmins(eventName, payload) {
  for (const client of sseClients) {
    if (client.role === 'admin') {
      sendSseEvent(client, eventName, payload);
    }
  }
}

function broadcastToAll(eventName, payload) {
  for (const client of sseClients) {
    sendSseEvent(client, eventName, payload);
  }
}

function broadcastToPlayers(eventName, payload) {
  for (const client of sseClients) {
    if (client.role === 'player') {
      sendSseEvent(client, eventName, payload);
    }
  }
}

setInterval(() => {
  for (const client of sseClients) {
    try {
      client.res.write(': ping\n\n');
    } catch (_) {
      sseClients.delete(client);
    }
  }
}, 25000).unref();

// ==================== MIDDLEWARES AUTH ====================
function getSessionUser(req) {
  if (!req.session || !req.session.userId) return null;
  const user = db.prepare(`
    SELECT id, username, display_name, role, balance, reputation_title, merchant_note, created_at, share_inventory
    FROM users WHERE id = ?
  `).get(req.session.userId);
  return user || null;
}

function requireAuth(req, res, next) {
  const user = getSessionUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Sessão expirada ou não autenticada.' });
  }
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  const user = getSessionUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Não autenticado.' });
  }
  if (user.role !== 'admin') {
    return res.status(403).json({ error: 'Acesso restrito ao Mestre do Ágio.' });
  }
  req.user = user;
  next();
}

// ==================== HELPERS ====================
function formatRublos(value) {
  return `${Number(value || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Rublos`;
}

function logActivity(type, actorName, description, details = {}) {
  const info = db.prepare(`
    INSERT INTO activity_logs (type, actor_name, description, details_json)
    VALUES (?, ?, ?, ?)
  `).run(type, actorName, description, JSON.stringify(details));
  const row = db.prepare('SELECT * FROM activity_logs WHERE id = ?').get(Number(info.lastInsertRowid));
  broadcastToAdmins('activity_logged', row);
  return row;
}

function getTagsAll() {
  return db.prepare(`
    SELECT id, name, slug, sort_order,
           (SELECT COUNT(*) FROM item_tags it WHERE it.tag_id = tags.id) AS item_count
    FROM tags
    ORDER BY sort_order ASC, name ASC
  `).all();
}

function getItemsWithTags(forUser = null) {
    const items = db.prepare(`
    SELECT id, name, description, effects, history_lore, price, image_url, image_original_url, image_crop_json, image_fit, image_ratio,
           in_stock, estoque_inicial, estoque_atual, is_exclusive, created_at, updated_at
    FROM items
    ORDER BY id DESC
  `).all();
  const galleryRows = db.prepare(`
    SELECT item_id, image_url, original_image_url, crop_json
    FROM item_gallery_images
    ORDER BY position ASC
  `).all();
  const galleryMap = new Map();
  const galleryMetaMap = new Map();
  for (const image of galleryRows) {
    if (!galleryMap.has(image.item_id)) galleryMap.set(image.item_id, []);
    if (!galleryMetaMap.has(image.item_id)) galleryMetaMap.set(image.item_id, []);
    galleryMap.get(image.item_id).push(image.image_url);
    galleryMetaMap.get(image.item_id).push({
      image_url: image.image_url,
      original_image_url: image.original_image_url || image.image_url,
      crop: safeParseJson(image.crop_json, null)
    });
  }

const relations = db.prepare(`
    SELECT it.item_id, t.id AS tag_id, t.name AS tag_name, t.slug AS tag_slug, t.sort_order
    FROM item_tags it
    JOIN tags t ON t.id = it.tag_id
    ORDER BY t.sort_order ASC, t.name ASC
  `).all();

  const visRows = db.prepare('SELECT item_id, user_id FROM item_visibility').all();
  const visMap = new Map();
  for (const v of visRows) {
    if (!visMap.has(v.item_id)) visMap.set(v.item_id, []);
    visMap.get(v.item_id).push(v.user_id);
  }

  let unlockedSet = new Set();
  if (forUser && forUser.role === 'player') {
    const unRows = db.prepare('SELECT item_id FROM unlocked_items WHERE user_id = ?').all(forUser.id);
    unlockedSet = new Set(unRows.map(r => r.item_id));
  }

  const tagMap = new Map();
  for (const rel of relations) {
    if (!tagMap.has(rel.item_id)) tagMap.set(rel.item_id, []);
    tagMap.get(rel.item_id).push({
      id: rel.tag_id,
      name: rel.tag_name,
      slug: rel.tag_slug,
      sort_order: rel.sort_order
    });
  }

  const mapped = items.map(item => {
    const visibleUserIds = visMap.get(item.id) || [];
    const inStockBool = Boolean(item.in_stock) && Number(item.estoque_atual) > 0;
    return {
      ...item,
      in_stock: Boolean(item.in_stock),
      is_available: inStockBool,
      is_exclusive: Boolean(item.is_exclusive),
      image_original_url: item.image_original_url || item.image_url,
      image_crop: safeParseJson(item.image_crop_json, null),
      images: [item.image_url, ...(galleryMap.get(item.id) || [])].filter(Boolean),
      images_meta: [
        {
          image_url: item.image_url,
          original_image_url: item.image_original_url || item.image_url,
          crop: safeParseJson(item.image_crop_json, null)
        },
        ...(galleryMetaMap.get(item.id) || [])
      ].filter(m => m && m.image_url),
      visible_user_ids: visibleUserIds,
      tags: tagMap.get(item.id) || []
    };
  });

  if (forUser && forUser.role === 'player') {
    return mapped.filter(item => {
      if (!item.is_exclusive) return true;
      return item.visible_user_ids.includes(forUser.id) || unlockedSet.has(item.id);
    });
  }

  return mapped;
}

function getItemById(id) {
  const item = db.prepare(`
    SELECT id, name, description, effects, history_lore, price, image_url, image_original_url, image_crop_json, image_fit, image_ratio,
           in_stock, estoque_inicial, estoque_atual, is_exclusive, created_at, updated_at
    FROM items WHERE id = ?
  `).get(id);
  if (!item) return null;
  const tags = db.prepare(`
    SELECT t.id, t.name, t.slug, t.sort_order
    FROM item_tags it
    JOIN tags t ON t.id = it.tag_id
    WHERE it.item_id = ?
    ORDER BY t.sort_order ASC, t.name ASC
  `).all(id);
  const extraRows = db.prepare(`
    SELECT image_url, original_image_url, crop_json
    FROM item_gallery_images
    WHERE item_id = ?
    ORDER BY position ASC
  `).all(id);
  const extraImages = extraRows.map(row => row.image_url);
  const visibleUserIds = db.prepare('SELECT user_id FROM item_visibility WHERE item_id = ?').all(id).map(r => r.user_id);
  return {
    ...item,
    image_original_url: item.image_original_url || item.image_url,
    image_crop: safeParseJson(item.image_crop_json, null),
    images: [item.image_url, ...extraImages].filter(Boolean),
    images_meta: [
      { image_url: item.image_url, original_image_url: item.image_original_url || item.image_url, crop: safeParseJson(item.image_crop_json, null) },
      ...extraRows.map(r => ({ image_url: r.image_url, original_image_url: r.original_image_url || r.image_url, crop: safeParseJson(r.crop_json, null) }))
    ].filter(m => m && m.image_url),
    in_stock: Boolean(item.in_stock),
    is_available: Boolean(item.in_stock) && Number(item.estoque_atual) > 0,
    is_exclusive: Boolean(item.is_exclusive),
    visible_user_ids: visibleUserIds,
    tags
  };
}

function getContractsForUser(user) {
  const isAdmin = user.role === 'admin';
  const rows = db.prepare(`
    SELECT c.*,
           (SELECT COUNT(*) FROM contract_acceptances ca WHERE ca.contract_id = c.id) AS acceptance_count,
           (SELECT 1 FROM contract_acceptances ca WHERE ca.contract_id = c.id AND ca.user_id = ?) AS accepted_by_me,
           (SELECT ca.accepted_at FROM contract_acceptances ca WHERE ca.contract_id = c.id AND ca.user_id = ?) AS my_accepted_at
    FROM contracts c
    ${isAdmin ? '' : "WHERE c.status = 'open' OR EXISTS (SELECT 1 FROM contract_acceptances ca WHERE ca.contract_id = c.id AND ca.user_id = " + Number(user.id) + ")"}
    ORDER BY CASE WHEN c.status = 'open' THEN 0 ELSE 1 END, c.id DESC
  `).all(user.id, user.id);

  if (isAdmin) {
    const accRows = db.prepare(`
      SELECT ca.contract_id, ca.accepted_at, u.id AS user_id, u.display_name, u.username
      FROM contract_acceptances ca
      JOIN users u ON u.id = ca.user_id
      ORDER BY ca.accepted_at DESC
    `).all();
    const accMap = new Map();
    for (const a of accRows) {
      if (!accMap.has(a.contract_id)) accMap.set(a.contract_id, []);
      accMap.get(a.contract_id).push(a);
    }
    return rows.map(r => ({
      ...r,
      image_crop: normalizeCrop(safeParseJson(r.image_crop_json, null)),
      image_modal_crop: normalizeCrop(safeParseJson(r.image_modal_crop_json, null)),
      accepted_by_me: Boolean(r.accepted_by_me),
      acceptances: accMap.get(r.id) || []
    }));
  }

  return rows.map(r => ({
    ...r,
    image_crop: normalizeCrop(safeParseJson(r.image_crop_json, null)),
    image_modal_crop: normalizeCrop(safeParseJson(r.image_modal_crop_json, null)),
    accepted_by_me: Boolean(r.accepted_by_me)
  }));
}

function getCouponsAll() {
  const rows = db.prepare(`
    SELECT c.*, i.name AS unlock_item_name,
           (SELECT COUNT(*) FROM coupon_usages cu WHERE cu.coupon_id = c.id) AS usage_count
    FROM coupons c
    LEFT JOIN items i ON i.id = c.unlock_item_id
    ORDER BY c.id DESC
  `).all();

  const tagLinks = db.prepare(`
    SELECT ct.coupon_id, t.id AS tag_id, t.name AS tag_name
    FROM coupon_tags ct
    JOIN tags t ON t.id = ct.tag_id
    ORDER BY t.name ASC
  `).all();

  const tagMap = new Map();
  for (const tl of tagLinks) {
    if (!tagMap.has(tl.coupon_id)) tagMap.set(tl.coupon_id, []);
    tagMap.get(tl.coupon_id).push({ id: tl.tag_id, name: tl.tag_name });
  }

  return rows.map(r => ({
    ...r,
    applies_to_all: Boolean(r.applies_to_all),
    active: Boolean(r.active),
    tags: tagMap.get(r.id) || [],
    tag_ids: (tagMap.get(r.id) || []).map(t => t.id)
  }));
}

function getCouponByCode(code) {
  const coupon = db.prepare('SELECT * FROM coupons WHERE UPPER(code) = UPPER(?)').get(String(code || '').trim());
  if (!coupon) return null;
  const tagIds = db.prepare('SELECT tag_id FROM coupon_tags WHERE coupon_id = ?').all(coupon.id).map(r => r.tag_id);
  return {
    ...coupon,
    applies_to_all: Boolean(coupon.applies_to_all),
    active: Boolean(coupon.active),
    tag_ids: tagIds
  };
}

function removeUploadedFileIfLocal(imageUrl) {
  if (!imageUrl || !imageUrl.startsWith('/uploads/')) return;
  const filename = path.basename(imageUrl);
  const fullPath = path.join(UPLOADS_DIR, filename);
  if (fs.existsSync(fullPath)) {
    try { fs.unlinkSync(fullPath); } catch (_) {}
  }
}

function replaceItemGallery(itemId, uploadedImages) {
  db.prepare('DELETE FROM item_gallery_images WHERE item_id = ?').run(itemId);
  const insertImage = db.prepare(`
    INSERT INTO item_gallery_images (item_id, position, image_url)
    VALUES (?, ?, ?)
  `);
  uploadedImages.slice(1).forEach((image, index) => {
    insertImage.run(itemId, index + 2, `/uploads/${image.filename}`);
  });
}

function safeParseJson(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return fallback; }
}

function normalizeCrop(raw) {
  const c = safeParseJson(raw, raw);
  if (!c || typeof c !== 'object') return null;
  const x = Number(c.x); const y = Number(c.y); const zoom = Number(c.zoom);
  if (![x,y,zoom].every(Number.isFinite)) return null;
  return { x, y, zoom: Math.min(3, Math.max(1, zoom)) };
}

function parseJsonArray(raw) {
  const v = safeParseJson(raw, []);
  return Array.isArray(v) ? v : [];
}

function parseGalleryMeta(body) {
  const meta = parseJsonArray(body?.gallery_meta).map((m, i) => ({
    slot: Number.isInteger(Number(m?.slot)) ? Number(m.slot) : i,
    original_url: typeof m?.original_url === 'string' ? m.original_url : '',
    image_url: typeof m?.image_url === 'string' ? m.image_url : '',
    crop: normalizeCrop(m?.crop),
    is_new: Boolean(m?.is_new)
  }));
  return meta;
}

function parseNewFileSlotIndexes(body) {
  // maps uploaded files (in req.files order) to target slots. if absent, assume sequential from 0.
  const raw = body?.new_file_slot_indexes;
  const arr = parseJsonArray(raw);
  if (arr.length === 0) return null;
  return arr.map(n => Number(n));
}

function parseOriginalSlotIndexes(body) {
  const raw = body?.original_file_slot_indexes;
  const arr = parseJsonArray(raw);
  if (arr.length === 0) return null;
  return arr.map(n => Number(n));
}

function mapOriginalsBySlot(originals, indexes) {
  const map = new Map();
  (originals || []).forEach((file, i) => {
    const slot = Array.isArray(indexes) ? Number(indexes[i]) : i;
    if (Number.isInteger(slot)) map.set(slot, file);
  });
  return map;
}

function getGalleryRows(itemId) {
  return db.prepare(`
    SELECT position, image_url, original_image_url, crop_json
    FROM item_gallery_images WHERE item_id = ? ORDER BY position ASC
  `).all(itemId);
}

function parseIdArray(raw) {
  if (!raw) return [];
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed)) return parsed.map(Number).filter(n => Number.isInteger(n) && n > 0);
  } catch (_) {
    return String(raw).split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);
  }
  return [];
}

// ==================== ROTAS: AUTH ====================
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Informe usuário e senha.' });
  }
  const user = db.prepare(`
    SELECT id, username, display_name, password_hash, role, balance, reputation_title, merchant_note, created_at
    FROM users WHERE LOWER(username) = LOWER(?)
  `).get(String(username).trim());

  if (!user || !bcrypt.compareSync(String(password), user.password_hash)) {
    return res.status(401).json({ error: 'Credenciais inválidas. O mercador não reconhece este nome.' });
  }

  req.session.userId = user.id;
  req.session.role = user.role;

  const { password_hash, ...safeUser } = user;
  res.json({ user: safeUser });
});

app.post('/api/auth/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('agio.sid');
    res.json({ ok: true });
  });
});

app.get('/api/auth/me', (req, res) => {
  const user = getSessionUser(req);
  if (!user) return res.status(401).json({ error: 'Não autenticado.' });
  res.json({ user });
});

app.get('/api/audio-status', (req, res) => {
  const expected = [
    'compra.mp3',
    'erro_esgotado.mp3',
    'remover_carrinho.mp3',
    'notificacao_divina.mp3',
    'adicionar_carrinho.mp3',
    'seta.mp3',
    'hover.mp3',
    'click.mp3',
    'musica_ambiente.mp3',
    'audio_mercante.mp4'
  ];
  const status = {};
  for (const file of expected) {
    status[file] = fs.existsSync(path.join(AUDIO_DIR, file));
  }
  res.json(status);
});

// ==================== ROTAS: SSE ====================
app.get('/api/events', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const client = {
    id: crypto.randomUUID(),
    userId: req.user.id,
    role: req.user.role,
    res
  };
  sseClients.add(client);

  sendSseEvent(client, 'connected', { userId: req.user.id, role: req.user.role });

  req.on('close', () => {
    sseClients.delete(client);
  });
});

// ==================== ROTAS: TAGS ====================
app.get('/api/tags', requireAuth, (req, res) => {
  res.json(getTagsAll());
});

app.post('/api/tags', requireAdmin, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Nome da categoria é obrigatório.' });
  const slug = slugify(name);
  try {
    const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM tags WHERE sort_order < 99').get().m;
    const info = db.prepare('INSERT INTO tags (name, slug, sort_order) VALUES (?, ?, ?)').run(name, slug, maxOrder + 1);
    const created = db.prepare('SELECT * FROM tags WHERE id = ?').get(Number(info.lastInsertRowid));
    broadcastToAll('catalog_updated', { type: 'tag_created', tag: created });
    res.status(201).json(created);
  } catch (err) {
    return res.status(409).json({ error: 'Já existe uma categoria com este nome.' });
  }
});

app.delete('/api/tags/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const tag = db.prepare('SELECT * FROM tags WHERE id = ?').get(id);
  if (!tag) return res.status(404).json({ error: 'Categoria não encontrada.' });
  db.prepare('DELETE FROM tags WHERE id = ?').run(id);
  broadcastToAll('catalog_updated', { type: 'tag_deleted', id });
  res.json({ ok: true });
});

// ==================== ROTAS: ITENS ====================
app.get('/api/items', requireAuth, (req, res) => {
  res.json(getItemsWithTags(req.user));
});

app.post('/api/items', requireAdmin, itemUploadFields, (req, res) => {
  const name = String(req.body?.name || '').trim();
  const description = String(req.body?.description || '').trim();
  const effects = String(req.body?.effects || '').trim();
  const historyLore = String(req.body?.history_lore || '').trim();
  const price = Number(req.body?.price);
  const imageFit = req.body?.image_fit === 'contain' ? 'contain' : 'cover';
  const imageRatio = '9:16';
  const inStock = req.body?.in_stock === '0' || req.body?.in_stock === 'false' || req.body?.in_stock === false ? 0 : 1;
  const estoqueInicial = Math.max(1, Math.floor(Number(req.body?.estoque_inicial) || 1));
  const estoqueAtual = req.body?.estoque_atual !== undefined
    ? Math.max(0, Math.floor(Number(req.body.estoque_atual)))
    : estoqueInicial;
  const isExclusive = req.body?.is_exclusive === '1' || req.body?.is_exclusive === 'true' || req.body?.is_exclusive === true ? 1 : 0;

  if (!name || Number.isNaN(price) || price < 0) {
    return res.status(400).json({ error: 'Nome e preço válido em Rublos são obrigatórios.' });
  }

  let tagIds = parseIdArray(req.body?.tag_ids);
  if (tagIds.length === 0) {
    const fallback = db.prepare("SELECT id FROM tags WHERE slug = 'sem-classificacao' LIMIT 1").get();
    if (fallback) tagIds.push(fallback.id);
  }

  const visibleUserIds = parseIdArray(req.body?.visible_user_ids);
  const { display, originals } = getUploadedMap(req);
  const meta = parseGalleryMeta(req.body);
  const slotIndexes = parseNewFileSlotIndexes(req.body);
  const originalIndexes = parseOriginalSlotIndexes(req.body);
  const originalsBySlot = mapOriginalsBySlot(originals, originalIndexes);
  if (display.length === 0) {
    return res.status(400).json({ error: 'Envie ao menos 1 imagem para o item.' });
  }
  if (display.length > 3) {
    return res.status(400).json({ error: 'Cada item pode ter no máximo 3 imagens.' });
  }

  // Build final slots (create flow: all new)
  const fileBySlot = new Map();
  display.forEach((file, i) => {
    const slot = Array.isArray(slotIndexes) ? Number(slotIndexes[i]) : i;
    const slotNum = Number.isInteger(slot) ? slot : i;
    const originalFile = Array.isArray(originalIndexes)
      ? (originalsBySlot.get(slotNum) || file)
      : (originals[i] || file);
    fileBySlot.set(slotNum, { display: file, original: originalFile });
  });
  const finalSlots = [0,1,2].map((slot) => {
    const f = fileBySlot.get(slot);
    if (!f) return null;
    const m = meta.find(x => x.slot === slot) || meta[slot] || {};
    const displayUrl = `/uploads/${f.display.filename}`;
    const originalUrl = `/uploads/${f.original.filename}`;
    return { image_url: displayUrl, original_image_url: originalUrl, crop: normalizeCrop(m.crop) };
  }).filter(Boolean);

  if (finalSlots.length === 0) return res.status(400).json({ error: 'Não foi possível processar as imagens enviadas.' });

  const main = finalSlots[0];
  const info = db.prepare(`
    INSERT INTO items (name, description, effects, history_lore, price, image_url, image_original_url, image_crop_json, image_fit, image_ratio, in_stock, estoque_inicial, estoque_atual, is_exclusive)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    name, description, effects, historyLore, price,
    main.image_url, main.original_image_url, main.crop ? JSON.stringify(main.crop) : null,
    imageFit, imageRatio, inStock, estoqueInicial, estoqueAtual, isExclusive
  );
  const itemId = Number(info.lastInsertRowid);

  const insertImage = db.prepare(`
    INSERT INTO item_gallery_images (item_id, position, image_url, original_image_url, crop_json)
    VALUES (?, ?, ?, ?, ?)
  `);
  finalSlots.slice(1).forEach((s, index) => {
    insertImage.run(itemId, index + 2, s.image_url, s.original_image_url, s.crop ? JSON.stringify(s.crop) : null);
  });

  const insertItemTag = db.prepare('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)');
  for (const tid of tagIds) insertItemTag.run(itemId, tid);

  if (isExclusive && visibleUserIds.length > 0) {
    const insVis = db.prepare('INSERT OR IGNORE INTO item_visibility (item_id, user_id) VALUES (?, ?)');
    for (const uid of visibleUserIds) insVis.run(itemId, uid);
  }

  const created = getItemById(itemId);
  broadcastToAll('catalog_updated', { type: 'item_created', item: created });
  res.status(201).json(created);
});

app.put('/api/items/:id', requireAdmin, itemUploadFields, (req, res) => {
  const id = Number(req.params.id);
  const existing = getItemById(id);
  if (!existing) return res.status(404).json({ error: 'Item não encontrado.' });

  const name = req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
  const description = req.body?.description !== undefined ? String(req.body.description).trim() : existing.description;
  const effects = req.body?.effects !== undefined ? String(req.body.effects).trim() : (existing.effects || '');
  const historyLore = req.body?.history_lore !== undefined ? String(req.body.history_lore).trim() : (existing.history_lore || '');
  const price = req.body?.price !== undefined ? Number(req.body.price) : existing.price;
  const imageFit = req.body?.image_fit === 'contain' || req.body?.image_fit === 'cover'
    ? req.body.image_fit
    : (existing.image_fit || 'cover');
  // Formato único da vitrine: sempre 9:16.
  const imageRatio = '9:16';
  const inStock = req.body?.in_stock !== undefined
    ? (req.body.in_stock === '0' || req.body.in_stock === 'false' || req.body.in_stock === false ? 0 : 1)
    : (existing.in_stock ? 1 : 0);
  const estoqueInicial = req.body?.estoque_inicial !== undefined
    ? Math.max(1, Math.floor(Number(req.body.estoque_inicial) || 1))
    : existing.estoque_inicial;
  const estoqueAtual = req.body?.estoque_atual !== undefined
    ? Math.max(0, Math.floor(Number(req.body.estoque_atual)))
    : existing.estoque_atual;
  const isExclusive = req.body?.is_exclusive !== undefined
    ? (req.body.is_exclusive === '1' || req.body.is_exclusive === 'true' || req.body.is_exclusive === true ? 1 : 0)
    : (existing.is_exclusive ? 1 : 0);

  if (!name || Number.isNaN(price) || price < 0) {
    return res.status(400).json({ error: 'Nome e preço válido em Rublos são obrigatórios.' });
  }

  const { display, originals } = getUploadedMap(req);
  const meta = parseGalleryMeta(req.body);
  const slotIndexes = parseNewFileSlotIndexes(req.body);
  const originalIndexes = parseOriginalSlotIndexes(req.body);
  const originalsBySlot = mapOriginalsBySlot(originals, originalIndexes);

  // If client sent gallery_meta, use it as source of truth (supports crop-only edits and reordering/removal).
  if (meta.length > 0) {
    if (meta.length > 3) {
      return res.status(400).json({ error: 'Cada item pode ter no máximo 3 imagens.' });
    }
    // Map uploaded display files by slot; originals align by upload index.
    const fileBySlot = new Map();
    display.forEach((file, i) => {
      const slot = Array.isArray(slotIndexes) ? Number(slotIndexes[i]) : i;
      const slotNum = Number.isInteger(slot) ? slot : i;
      fileBySlot.set(slotNum, { display: file, original: originalsBySlot.get(slotNum) || null });
    });
    const oldRows = getGalleryRows(id);
    const oldMain = db.prepare('SELECT image_url, image_original_url, image_crop_json FROM items WHERE id = ?').get(id);
    const oldAll = [];
    if (oldMain?.image_url) oldAll.push({ image_url: oldMain.image_url, original_image_url: oldMain.image_original_url || oldMain.image_url, crop_json: oldMain.image_crop_json });
    for (const r of oldRows) oldAll.push({ image_url: r.image_url, original_image_url: r.original_image_url || r.image_url, crop_json: r.crop_json });

    const finalSlots = meta.slice(0,3).map((m, idx) => {
      const uploaded = fileBySlot.get(idx);
      if (uploaded) {
        const displayUrl = `/uploads/${uploaded.display.filename}`;
        const originalUrl = uploaded.original
          ? `/uploads/${uploaded.original.filename}`
          : (m.original_url || displayUrl);
        return { image_url: displayUrl, original_image_url: originalUrl, crop: normalizeCrop(m.crop) };
      }
      // Existing image: keep original, refresh display url only if client sent a new cropped render for this slot? 
      // We detect by m.image_url being an /uploads/ path that is newly uploaded? No. 
      // For existing slots with changed crop, client uploads a new display render in display[] mapped to slot.
      // So if no uploaded file, keep existing image_url/original_url.
      const original = m.original_url || m.image_url || '';
      const image = m.image_url || original;
      // if crop changed but no new render uploaded, keep old display but update crop (render happens client-side; server stores crop for future)
      return { image_url: image, original_image_url: original || image, crop: normalizeCrop(m.crop) };
    }).filter(s => s.image_url);

    if (finalSlots.length === 0) return res.status(400).json({ error: 'O item precisa ter ao menos 1 imagem.' });

    const keep = new Set();
    for (const s of finalSlots) { keep.add(s.image_url); keep.add(s.original_image_url); }
    // also keep files referenced by other items? unlikely, but uploads are per item. Safe to delete only local unreferenced from this item.
    for (const o of oldAll) {
      if (o.image_url && !keep.has(o.image_url)) removeUploadedFileIfLocal(o.image_url);
      if (o.original_image_url && !keep.has(o.original_image_url) && o.original_image_url !== o.image_url) removeUploadedFileIfLocal(o.original_image_url);
    }

    const main = finalSlots[0];
    db.prepare(`
      UPDATE items
      SET name = ?, description = ?, effects = ?, history_lore = ?, price = ?, image_url = ?, image_original_url = ?, image_crop_json = ?, image_fit = ?, image_ratio = ?,
          in_stock = ?, estoque_inicial = ?, estoque_atual = ?, is_exclusive = ?, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(name, description, effects, historyLore, price, main.image_url, main.original_image_url, main.crop ? JSON.stringify(main.crop) : null, imageFit, imageRatio, inStock, estoqueInicial, estoqueAtual, isExclusive, id);
    db.prepare('DELETE FROM item_gallery_images WHERE item_id = ?').run(id);
    const insertImage = db.prepare(`
      INSERT INTO item_gallery_images (item_id, position, image_url, original_image_url, crop_json)
      VALUES (?, ?, ?, ?, ?)
    `);
    finalSlots.slice(1).forEach((s, index) => {
      insertImage.run(id, index + 2, s.image_url, s.original_image_url, s.crop ? JSON.stringify(s.crop) : null);
    });
  } else {
    // Legacy/simple update (no gallery_meta): update fields only; if new display images uploaded, replace gallery.
    let imageUrl = existing.image_url;
    let imageOriginal = existing.image_original_url || existing.image_url;
    let imageCrop = existing.image_crop_json;
    if (display[0]) {
      imageUrl = `/uploads/${display[0].filename}`;
      imageOriginal = originals[0] ? `/uploads/${originals[0].filename}` : imageUrl;
      imageCrop = null;
    }
    db.prepare(`
      UPDATE items
      SET name = ?, description = ?, effects = ?, history_lore = ?, price = ?, image_url = ?, image_original_url = ?, image_crop_json = ?, image_fit = ?, image_ratio = ?,
          in_stock = ?, estoque_inicial = ?, estoque_atual = ?, is_exclusive = ?, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(name, description, effects, historyLore, price, imageUrl, imageOriginal, imageCrop, imageFit, imageRatio, inStock, estoqueInicial, estoqueAtual, isExclusive, id);
    if (display.length > 0) {
      // replace full gallery from uploaded files
      const oldRows = getGalleryRows(id);
      const oldMain = db.prepare('SELECT image_url, image_original_url FROM items WHERE id = ?').get(id);
      const keep = new Set([imageUrl, imageOriginal]);
      db.prepare('DELETE FROM item_gallery_images WHERE item_id = ?').run(id);
      const insertImage = db.prepare(`
        INSERT INTO item_gallery_images (item_id, position, image_url, original_image_url, crop_json)
        VALUES (?, ?, ?, ?, ?)
      `);
      display.slice(1).forEach((file, index) => {
        const du=`/uploads/${file.filename}`; const ou=originals[index+1] ? `/uploads/${originals[index+1].filename}` : du;
        keep.add(du); keep.add(ou);
        insertImage.run(id, index + 2, du, ou, null);
      });
      const oldAll = [];
      if (oldMain?.image_url) oldAll.push(oldMain);
      for (const r of oldRows) oldAll.push(r);
      for (const o of oldAll) {
        if (o.image_url && !keep.has(o.image_url)) removeUploadedFileIfLocal(o.image_url);
        if (o.original_image_url && !keep.has(o.original_image_url) && o.original_image_url !== o.image_url) removeUploadedFileIfLocal(o.original_image_url);
      }
    }
  }

  if (req.body?.tag_ids !== undefined) {
    let tagIds = parseIdArray(req.body.tag_ids);
    if (tagIds.length === 0) {
      const fallback = db.prepare("SELECT id FROM tags WHERE slug = 'sem-classificacao' LIMIT 1").get();
      if (fallback) tagIds.push(fallback.id);
    }
    db.prepare('DELETE FROM item_tags WHERE item_id = ?').run(id);
    const insertItemTag = db.prepare('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)');
    for (const tid of tagIds) insertItemTag.run(id, tid);
  }

  if (req.body?.visible_user_ids !== undefined || req.body?.is_exclusive !== undefined) {
    db.prepare('DELETE FROM item_visibility WHERE item_id = ?').run(id);
    if (isExclusive) {
      const visibleUserIds = parseIdArray(req.body?.visible_user_ids);
      const insVis = db.prepare('INSERT OR IGNORE INTO item_visibility (item_id, user_id) VALUES (?, ?)');
      for (const uid of visibleUserIds) insVis.run(id, uid);
    }
  }

  const updated = getItemById(id);
  broadcastToAll('catalog_updated', { type: 'item_updated', item: updated });
  res.json(updated);
});

app.delete('/api/items/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = getItemById(id);
  if (!existing) return res.status(404).json({ error: 'Item não encontrado.' });

  const urlsToRemove = new Set();
  if (existing.image_url) urlsToRemove.add(existing.image_url);
  if (existing.image_original_url) urlsToRemove.add(existing.image_original_url);
  for (const m of (existing.images_meta || [])) {
    if (m?.image_url) urlsToRemove.add(m.image_url);
    if (m?.original_image_url) urlsToRemove.add(m.original_image_url);
  }
  for (const u of urlsToRemove) removeUploadedFileIfLocal(u);
  db.prepare('DELETE FROM items WHERE id = ?').run(id);
  broadcastToAll('catalog_updated', { type: 'item_deleted', id });
  res.json({ ok: true });
});

// ==================== ROTAS: CUPONS ====================
app.get('/api/admin/coupons', requireAdmin, (req, res) => {
  res.json(getCouponsAll());
});

app.post('/api/admin/coupons', requireAdmin, (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  const benefitType = req.body?.benefit_type;
  const benefitValue = Math.max(0, Number(req.body?.benefit_value) || 0);
  const unlockItemId = req.body?.unlock_item_id ? Number(req.body.unlock_item_id) : null;
  const appliesToAll = req.body?.applies_to_all ? 1 : 0;
  const usageRule = req.body?.usage_rule === 'unlimited' ? 'unlimited' : 'once_per_player';
  const validCartRules = ['single_item_multi_qty', 'multi_item_multi_qty', 'multi_item_single_qty', 'single_item_single_qty'];
  const cartRule = req.body?.cart_rule || 'multi_item_multi_qty';
  const active = req.body?.active === false || req.body?.active === 0 ? 0 : 1;
  const tagIds = parseIdArray(req.body?.tag_ids);

  if (!code || !['percent', 'fixed', 'unlock_item'].includes(benefitType)) {
    return res.status(400).json({ error: 'Informe código e tipo de benefício válido.' });
  }
  if (!validCartRules.includes(cartRule)) {
    return res.status(400).json({ error: 'Selecione uma regra de composição válida para o carrinho.' });
  }
  if (benefitType === 'unlock_item' && !unlockItemId) {
    return res.status(400).json({ error: 'Selecione qual item oculto este cupom desbloqueia.' });
  }

  try {
    const info = db.prepare(`
      INSERT INTO coupons (code, benefit_type, benefit_value, unlock_item_id, applies_to_all, usage_rule, cart_rule, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(code, benefitType, benefitValue, unlockItemId, appliesToAll, usageRule, cartRule, active);
    const couponId = Number(info.lastInsertRowid);

    if (!appliesToAll && tagIds.length > 0) {
      const ins = db.prepare('INSERT OR IGNORE INTO coupon_tags (coupon_id, tag_id) VALUES (?, ?)');
      for (const tid of tagIds) ins.run(couponId, tid);
    }

    res.status(201).json(getCouponsAll().find(c => c.id === couponId));
  } catch (err) {
    return res.status(409).json({ error: 'Já existe um cupom com este código.' });
  }
});

app.put('/api/admin/coupons/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM coupons WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Cupom não encontrado.' });

  const code = req.body?.code !== undefined ? String(req.body.code).trim().toUpperCase() : existing.code;
  const benefitType = req.body?.benefit_type !== undefined ? req.body.benefit_type : existing.benefit_type;
  const benefitValue = req.body?.benefit_value !== undefined ? Math.max(0, Number(req.body.benefit_value) || 0) : existing.benefit_value;
  const unlockItemId = req.body?.unlock_item_id !== undefined ? (req.body.unlock_item_id ? Number(req.body.unlock_item_id) : null) : existing.unlock_item_id;
  const appliesToAll = req.body?.applies_to_all !== undefined ? (req.body.applies_to_all ? 1 : 0) : existing.applies_to_all;
  const usageRule = req.body?.usage_rule !== undefined ? (req.body.usage_rule === 'unlimited' ? 'unlimited' : 'once_per_player') : existing.usage_rule;
  const validCartRules = ['single_item_multi_qty', 'multi_item_multi_qty', 'multi_item_single_qty', 'single_item_single_qty'];
  const cartRule = req.body?.cart_rule !== undefined
    ? (validCartRules.includes(req.body.cart_rule) ? req.body.cart_rule : null)
    : (existing.cart_rule || 'multi_item_multi_qty');
  if (!cartRule) return res.status(400).json({ error: 'Selecione uma regra de composição válida para o carrinho.' });
  const active = req.body?.active !== undefined ? (req.body.active ? 1 : 0) : existing.active;

  try {
    db.prepare(`
      UPDATE coupons
      SET code = ?, benefit_type = ?, benefit_value = ?, unlock_item_id = ?, applies_to_all = ?, usage_rule = ?, cart_rule = ?, active = ?
      WHERE id = ?
    `).run(code, benefitType, benefitValue, unlockItemId, appliesToAll, usageRule, cartRule, active, id);

    if (req.body?.tag_ids !== undefined || req.body?.applies_to_all !== undefined) {
      db.prepare('DELETE FROM coupon_tags WHERE coupon_id = ?').run(id);
      if (!appliesToAll) {
        const tagIds = parseIdArray(req.body?.tag_ids);
        const ins = db.prepare('INSERT OR IGNORE INTO coupon_tags (coupon_id, tag_id) VALUES (?, ?)');
        for (const tid of tagIds) ins.run(id, tid);
      }
    }

    res.json(getCouponsAll().find(c => c.id === id));
  } catch (err) {
    return res.status(409).json({ error: 'Código duplicado ou inválido.' });
  }
});

app.delete('/api/admin/coupons/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT id FROM coupons WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Cupom não encontrado.' });
  db.prepare('DELETE FROM coupons WHERE id = ?').run(id);
  res.json({ ok: true });
});

// Validar / aplicar cupom pelo jogador
app.post('/api/coupons/validate', requireAuth, (req, res) => {
  if (req.user.role === 'admin') {
    return res.status(400).json({ error: 'Use uma conta de jogador para testar cupons.' });
  }
  const code = String(req.body?.code || '').trim().toUpperCase();
  if (!code) return res.status(400).json({ error: 'Digite um código secreto.' });

  const coupon = getCouponByCode(code);
  if (!coupon || !coupon.active) {
    return res.status(404).json({ error: 'Código inválido ou expirado pelo mercador.' });
  }

  if (coupon.usage_rule === 'once_per_player') {
    const used = db.prepare('SELECT id FROM coupon_usages WHERE coupon_id = ? AND user_id = ?').get(coupon.id, req.user.id);
    if (used) {
      return res.status(409).json({ error: 'Você já utilizou este código secreto anteriormente.' });
    }
  }

  // Se o cupom desbloqueia item oculto, desbloqueia imediatamente!
  if (coupon.benefit_type === 'unlock_item' && coupon.unlock_item_id) {
    const item = getItemById(coupon.unlock_item_id);
    if (!item) {
      return res.status(404).json({ error: 'O item vinculado a este código não existe mais.' });
    }
    db.prepare('INSERT OR IGNORE INTO unlocked_items (user_id, item_id) VALUES (?, ?)').run(req.user.id, item.id);
    db.prepare('INSERT INTO coupon_usages (coupon_id, user_id) VALUES (?, ?)').run(coupon.id, req.user.id);

    logActivity('coupon_used', req.user.display_name, `${req.user.display_name} usou o código ${coupon.code} e desbloqueou "${item.name}".`, {
      code: coupon.code,
      userId: req.user.id,
      unlockedItemId: item.id
    });

    broadcastToUser(req.user.id, 'catalog_updated', { type: 'item_unlocked', itemId: item.id });

    return res.json({
      ok: true,
      unlocked_item: item,
      coupon: {
        id: coupon.id,
        code: coupon.code,
        benefit_type: coupon.benefit_type,
        benefit_value: coupon.benefit_value,
        applies_to_all: coupon.applies_to_all,
        usage_rule: coupon.usage_rule,
        cart_rule: coupon.cart_rule || 'multi_item_multi_qty',
        tag_ids: coupon.tag_ids
      },
      message: `Segredo revelado! O item "${item.name}" agora aparece na sua loja.`
    });
  }

  const label = coupon.benefit_type === 'percent'
    ? `${coupon.benefit_value}% de desconto`
    : `${formatRublos(coupon.benefit_value)} de desconto`;

  res.json({
    ok: true,
    coupon: {
      id: coupon.id,
      code: coupon.code,
      benefit_type: coupon.benefit_type,
      benefit_value: coupon.benefit_value,
      applies_to_all: coupon.applies_to_all,
      usage_rule: coupon.usage_rule,
      cart_rule: coupon.cart_rule || 'multi_item_multi_qty',
      tag_ids: coupon.tag_ids
    },
    message: `Código aceito pelo mercador — ${label} aplicado nos itens elegíveis.`
  });
});

// ==================== ROTAS: COMPRAS / CARRINHO ====================
function calculateDiscountedUnitPrice(itemPrice, itemTagIds, coupon) {
  if (!coupon || coupon.benefit_type === 'unlock_item') return itemPrice;
  const eligible = coupon.applies_to_all || itemTagIds.some(tid => coupon.tag_ids.includes(tid));
  if (!eligible) return itemPrice;
  if (coupon.benefit_type === 'percent') {
    return Math.max(0, Number((itemPrice * (1 - coupon.benefit_value / 100)).toFixed(2)));
  }
  if (coupon.benefit_type === 'fixed') {
    return Math.max(0, Number((itemPrice - coupon.benefit_value).toFixed(2)));
  }
  return itemPrice;
}

app.post('/api/purchases/checkout', requireAuth, (req, res) => {
  if (req.user.role === 'admin') {
    return res.status(400).json({ error: 'O Mestre não precisa comprar da própria loja.' });
  }
  const cart = req.body?.items;
  const couponCode = req.body?.coupon_code ? String(req.body.coupon_code).trim().toUpperCase() : null;

  if (!Array.isArray(cart) || cart.length === 0) {
    return res.status(400).json({ error: 'Sua sacola está vazia.' });
  }

  const quantitiesByItem = new Map();
  for (const entry of cart) {
    const itemId = Number(entry?.id);
    const quantity = Number(entry?.quantity);
    if (!Number.isInteger(itemId) || itemId <= 0 || !Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: 'A sacola contém uma quantidade ou item inválido.' });
    }
    quantitiesByItem.set(itemId, (quantitiesByItem.get(itemId) || 0) + quantity);
  }
  const normalizedCart = [...quantitiesByItem].map(([id, quantity]) => ({ id, quantity }));

  let coupon = null;
  if (couponCode) {
    coupon = getCouponByCode(couponCode);
    if (!coupon || !coupon.active) {
      return res.status(400).json({ error: 'O código de cupom informado não está mais ativo.' });
    }
    if (coupon.usage_rule === 'once_per_player') {
      const used = db.prepare('SELECT id FROM coupon_usages WHERE coupon_id = ? AND user_id = ?').get(coupon.id, req.user.id);
      if (used) {
        return res.status(409).json({ error: 'Você já utilizou este código secreto.' });
      }
    }
    const rule = coupon.cart_rule || 'multi_item_multi_qty';
    const singleItem = rule === 'single_item_multi_qty' || rule === 'single_item_single_qty';
    const singleUnit = rule === 'multi_item_single_qty' || rule === 'single_item_single_qty';
    if (coupon.usage_rule === 'once_per_player' && ((singleItem && normalizedCart.length !== 1) || (singleUnit && normalizedCart.some(item => item.quantity !== 1)))) {
      const ruleLabels = {
        single_item_multi_qty: 'um único item, em qualquer quantidade',
        multi_item_multi_qty: 'vários itens, em qualquer quantidade',
        multi_item_single_qty: 'vários itens, uma unidade de cada',
        single_item_single_qty: 'um único item, uma unidade'
      };
      return res.status(400).json({ error: `Este cupom permite comprar ${ruleLabels[rule]}. Ajuste a sacola para usá-lo.` });
    }
  }

  let originalTotal = 0;
  let finalTotal = 0;
  const resolvedItems = [];

  for (const entry of normalizedCart) {
    const itemId = Number(entry.id);
    const qty = entry.quantity;
    const item = getItemById(itemId);
    if (!item) {
      return res.status(400).json({ error: 'Um dos itens na sacola não existe mais.' });
    }
    if (item.is_exclusive) {
      const unlocked = db.prepare('SELECT 1 FROM unlocked_items WHERE user_id = ? AND item_id = ?').get(req.user.id, item.id);
      if (!item.visible_user_ids.includes(req.user.id) && !unlocked) {
        return res.status(403).json({ error: `Você não tem acesso ao item "${item.name}".` });
      }
    }
    if (!item.in_stock || Number(item.estoque_atual) <= 0) {
      return res.status(409).json({
        error: `O item "${item.name}" está esgotado ou indisponível.`,
        code: 'OUT_OF_STOCK'
      });
    }
    if (qty > Number(item.estoque_atual)) {
      return res.status(409).json({
        error: `Restam apenas ${item.estoque_atual} unidade(s) de "${item.name}".`,
        code: 'OUT_OF_STOCK'
      });
    }

    const baseUnit = Number(item.price);
    const itemTagIds = item.tags.map(t => t.id);
    const discountedUnit = calculateDiscountedUnitPrice(baseUnit, itemTagIds, coupon);

    const baseSub = Number((baseUnit * qty).toFixed(2));
    const finalSub = Number((discountedUnit * qty).toFixed(2));

    originalTotal += baseSub;
    finalTotal += finalSub;
    resolvedItems.push({ item, qty, unitPrice: discountedUnit, subtotal: finalSub });
  }

  finalTotal = Number(finalTotal.toFixed(2));

  try {
    db.exec('BEGIN IMMEDIATE');
    if (coupon && coupon.usage_rule === 'once_per_player') {
      const alreadyUsed = db.prepare('SELECT id FROM coupon_usages WHERE coupon_id = ? AND user_id = ?').get(coupon.id, req.user.id);
      if (alreadyUsed) {
        db.exec('ROLLBACK');
        return res.status(409).json({ error: 'Você já utilizou este código secreto.' });
      }
    }
    const freshUser = db.prepare('SELECT balance FROM users WHERE id = ?').get(req.user.id);
    if (!freshUser || Number(freshUser.balance) < finalTotal) {
      db.exec('ROLLBACK');
      return res.status(400).json({
        error: 'Saldo insuficiente em Rublos na carteira para concluir esta negociação.',
        code: 'INSUFFICIENT_FUNDS'
      });
    }

    const newBalance = Number((Number(freshUser.balance) - finalTotal).toFixed(2));
    db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(newBalance, req.user.id);

    const updateStockStmt = db.prepare(`
      UPDATE items
      SET estoque_atual = MAX(0, estoque_atual - ?), updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `);
    const insertPurchase = db.prepare(`
      INSERT INTO purchases (user_id, item_id, item_name, item_image, unit_price, quantity, total_price)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    for (const r of resolvedItems) {
      updateStockStmt.run(r.qty, r.item.id);
      insertPurchase.run(
        req.user.id,
        r.item.id,
        r.item.name,
        r.item.image_url,
        r.unitPrice,
        r.qty,
        r.subtotal
      );
    }

    if (coupon && coupon.benefit_type !== 'unlock_item') {
      db.prepare('INSERT INTO coupon_usages (coupon_id, user_id) VALUES (?, ?)').run(coupon.id, req.user.id);
    }

    db.exec('COMMIT');

    const itemsSummary = resolvedItems.map(r => `${r.qty}x ${r.item.name}`).join(', ');
    logActivity(
      'purchase',
      req.user.display_name,
      `${req.user.display_name} comprou ${itemsSummary} por ${formatRublos(finalTotal)}. Restaram ${formatRublos(newBalance)} na carteira.`,
      { userId: req.user.id, total: finalTotal, remainingBalance: newBalance, items: resolvedItems.map(r => ({ name: r.item.name, qty: r.qty })) }
    );

    if (coupon && coupon.benefit_type !== 'unlock_item') {
      logActivity(
        'coupon_used',
        req.user.display_name,
        `${req.user.display_name} aplicou o código ${coupon.code} na compra (desconto de ${formatRublos(originalTotal - finalTotal)}).`,
        { code: coupon.code, userId: req.user.id }
      );
    }

    broadcastToAll('catalog_updated', { type: 'purchase_completed' });

    res.json({
      ok: true,
      total: finalTotal,
      balance: newBalance,
      message: 'Negociação concluída. Os bens já pertencem a você.'
    });
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    return res.status(500).json({ error: 'Erro ao processar a compra.' });
  }
});

// ==================== ROTAS: PERFIL DO JOGADOR ====================
app.get('/api/profile', requireAuth, (req, res) => {
  const user = getSessionUser(req);
  const purchases = db.prepare(`
    SELECT id, item_id, item_name, item_image, unit_price, quantity, total_price, purchased_at
    FROM purchases
    WHERE user_id = ?
    ORDER BY id DESC
  `).all(user.id);

  const totalSpent = purchases.reduce((acc, p) => acc + Number(p.total_price || 0), 0);
  const inventory = db.prepare(`
    SELECT item_name, item_image, SUM(quantity - quantity_used) AS quantity,
           MAX(purchased_at) AS last_purchased_at
    FROM purchases
    WHERE user_id = ? AND quantity > quantity_used
    GROUP BY item_name, item_image
    ORDER BY last_purchased_at DESC, item_name ASC
  `).all(user.id);

  const acceptedContracts = db.prepare(`
    SELECT c.*, ca.accepted_at
    FROM contract_acceptances ca
    JOIN contracts c ON c.id = ca.contract_id
    WHERE ca.user_id = ?
    ORDER BY ca.accepted_at DESC
  `).all(user.id);

  res.json({
    user,
    total_spent: Number(totalSpent.toFixed(2)),
    purchases,
    inventory,
    share_inventory: Boolean(user.share_inventory),
    contracts: acceptedContracts
  });
});

app.patch('/api/profile/inventory-visibility', requireAuth, (req, res) => {
  if (req.user.role !== 'player') return res.status(403).json({ error: 'Apenas jogadores podem alterar a visibilidade do inventário.' });
  const shareInventory = req.body?.share_inventory ? 1 : 0;
  db.prepare('UPDATE users SET share_inventory = ? WHERE id = ?').run(shareInventory, req.user.id);
  res.json({ ok: true, share_inventory: Boolean(shareInventory) });
});

app.post('/api/profile/inventory/use', requireAuth, (req, res) => {
  if (req.user.role !== 'player') return res.status(403).json({ error: 'Apenas jogadores podem dar baixa no próprio inventário.' });
  const itemName = String(req.body?.item_name || '');
  const quantity = Number(req.body?.quantity ?? 1);
  if (!itemName || !Number.isInteger(quantity) || quantity < 1) return res.status(400).json({ error: 'Informe um item e uma quantidade válida.' });

  try {
    db.exec('BEGIN IMMEDIATE');
    let remaining = quantity;
    const purchases = db.prepare(`
      SELECT id, quantity, quantity_used
      FROM purchases
      WHERE user_id = ? AND item_name = ? AND quantity > quantity_used
      ORDER BY purchased_at ASC, id ASC
    `).all(req.user.id, itemName);
    const available = purchases.reduce((sum, purchase) => sum + purchase.quantity - purchase.quantity_used, 0);
    if (available < quantity) {
      db.exec('ROLLBACK');
      return res.status(400).json({ error: 'Você não possui essa quantidade disponível no inventário.' });
    }
    const updateUsed = db.prepare('UPDATE purchases SET quantity_used = quantity_used + ? WHERE id = ?');
    for (const purchase of purchases) {
      const used = Math.min(remaining, purchase.quantity - purchase.quantity_used);
      updateUsed.run(used, purchase.id);
      remaining -= used;
      if (remaining === 0) break;
    }
    db.exec('COMMIT');
    const inventory = db.prepare(`
      SELECT item_name, item_image, SUM(quantity - quantity_used) AS quantity,
             MAX(purchased_at) AS last_purchased_at
      FROM purchases
      WHERE user_id = ? AND quantity > quantity_used
      GROUP BY item_name, item_image
      ORDER BY last_purchased_at DESC, item_name ASC
    `).all(req.user.id);
    res.json({ ok: true, inventory });
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    return res.status(500).json({ error: 'Erro ao atualizar o inventário.' });
  }
});

app.patch('/api/profile/name', requireAuth, (req, res) => {
  const displayName = String(req.body?.display_name || '').trim();
  if (displayName.length < 2 || displayName.length > 60) {
    return res.status(400).json({ error: 'O nome deve ter entre 2 e 60 caracteres.' });
  }
  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(displayName, req.user.id);
  const updated = getSessionUser(req);
  res.json({ ok: true, user: updated });
});

// ==================== ROTAS: CONTRATOS ====================
app.get('/api/contracts', requireAuth, (req, res) => {
  res.json(getContractsForUser(req.user));
});

app.post('/api/contracts', requireAdmin, contractUploadFields, (req, res) => {
  const title = String(req.body?.title || '').trim();
  const description = String(req.body?.description || '').trim();
  const difficulty = String(req.body?.difficulty || 'Perigoso').trim();
  const rewardMoney = Number(req.body?.reward_money) || 0;
  const rewardExtras = String(req.body?.reward_extras || '').trim();
  const deadline = String(req.body?.deadline || '').trim();
  const punishment = String(req.body?.punishment || '').trim();

  if (!title || !description) {
    return res.status(400).json({ error: 'Título e descrição do contrato são obrigatórios.' });
  }

  const files = getContractUploaded(req);
  const originalUrl = files.original ? `/uploads/${files.original.filename}` : null;
  const imageUrl = files.card ? `/uploads/${files.card.filename}` : (originalUrl || '/img/contract-necroterio.svg');
  const imageOriginalUrl = originalUrl || imageUrl;
  const imageModalUrl = files.modal ? `/uploads/${files.modal.filename}` : imageUrl;
  const cardCrop = normalizeCrop(safeParseJson(req.body?.image_crop_json, null));
  const modalCrop = normalizeCrop(safeParseJson(req.body?.image_modal_crop_json, null));

  const info = db.prepare(`
    INSERT INTO contracts (title, description, image_url, image_original_url, image_crop_json, image_modal_url, image_modal_crop_json, difficulty, reward_money, reward_extras, deadline, punishment, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')
  `).run(
    title, description, imageUrl, imageOriginalUrl, cardCrop ? JSON.stringify(cardCrop) : null,
    imageModalUrl, modalCrop ? JSON.stringify(modalCrop) : null,
    difficulty, rewardMoney, rewardExtras, deadline, punishment
  );

  const created = db.prepare('SELECT * FROM contracts WHERE id = ?').get(Number(info.lastInsertRowid));

  broadcastToPlayers('new_contract', {
    title: 'Um novo contrato está disponível',
    message: `"${created.title}" foi pregado no mural de contratos.`,
    contractId: created.id
  });
  broadcastToAll('contracts_updated', { type: 'created', contractId: created.id });

  res.status(201).json(created);
});

app.put('/api/contracts/:id', requireAdmin, contractUploadFields, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Contrato não encontrado.' });

  const title = req.body?.title !== undefined ? String(req.body.title).trim() : existing.title;
  const description = req.body?.description !== undefined ? String(req.body.description).trim() : existing.description;
  const difficulty = req.body?.difficulty !== undefined ? String(req.body.difficulty).trim() : existing.difficulty;
  const rewardMoney = req.body?.reward_money !== undefined ? Number(req.body.reward_money) || 0 : existing.reward_money;
  const rewardExtras = req.body?.reward_extras !== undefined ? String(req.body.reward_extras).trim() : existing.reward_extras;
  const deadline = req.body?.deadline !== undefined ? String(req.body.deadline).trim() : existing.deadline;
  const punishment = req.body?.punishment !== undefined ? String(req.body.punishment).trim() : existing.punishment;
  const status = req.body?.status === 'closed' ? 'closed' : (req.body?.status === 'open' ? 'open' : existing.status);

  const files = getContractUploaded(req);
  let imageUrl = existing.image_url || '/img/contract-necroterio.svg';
  let imageOriginalUrl = existing.image_original_url || imageUrl;
  let imageModalUrl = existing.image_modal_url || imageUrl;
  let imageCropJson = existing.image_crop_json || null;
  let imageModalCropJson = existing.image_modal_crop_json || null;

  if (files.original) imageOriginalUrl = `/uploads/${files.original.filename}`;
  if (files.card) {
    imageUrl = `/uploads/${files.card.filename}`;
  } else if (files.original) {
    imageUrl = `/uploads/${files.original.filename}`;
  }
  if (files.modal) {
    imageModalUrl = `/uploads/${files.modal.filename}`;
  } else if (files.original && !files.card) {
    imageModalUrl = `/uploads/${files.original.filename}`;
  }
  if (req.body?.image_crop_json !== undefined) {
    const c = normalizeCrop(safeParseJson(req.body.image_crop_json, null));
    imageCropJson = c ? JSON.stringify(c) : null;
  }
  if (req.body?.image_modal_crop_json !== undefined) {
    const c = normalizeCrop(safeParseJson(req.body.image_modal_crop_json, null));
    imageModalCropJson = c ? JSON.stringify(c) : null;
  }
  if (!imageOriginalUrl) imageOriginalUrl = imageUrl;
  if (!imageModalUrl) imageModalUrl = imageUrl;

  // Remove arquivos antigos que não são mais usados por nenhum dos três campos.
  const keep = new Set([imageUrl, imageOriginalUrl, imageModalUrl].filter(Boolean));
  [existing.image_url, existing.image_original_url, existing.image_modal_url].forEach(oldUrl => {
    if (oldUrl && oldUrl.startsWith('/uploads/') && !keep.has(oldUrl)) removeUploadedFileIfLocal(oldUrl);
  });

  db.prepare(`
    UPDATE contracts
    SET title = ?, description = ?, image_url = ?, image_original_url = ?, image_crop_json = ?,
        image_modal_url = ?, image_modal_crop_json = ?, difficulty = ?, reward_money = ?,
        reward_extras = ?, deadline = ?, punishment = ?, status = ?, updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(
    title, description, imageUrl, imageOriginalUrl, imageCropJson, imageModalUrl, imageModalCropJson,
    difficulty, rewardMoney, rewardExtras, deadline, punishment, status, id
  );

  const updated = getContractsForUser({ ...req.user, role: 'admin' }).find(c => c.id === id) || db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  broadcastToAll('contracts_updated', { type: 'updated', contractId: id });
  res.json(updated);
});

app.patch('/api/contracts/:id/status', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Contrato não encontrado.' });

  const status = req.body?.status === 'closed' ? 'closed' : 'open';
  db.prepare("UPDATE contracts SET status = ?, updated_at = datetime('now', 'localtime') WHERE id = ?").run(status, id);

  broadcastToAll('contracts_updated', { type: 'status', contractId: id, status });
  res.json({ ok: true, status });
});

app.delete('/api/contracts/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = db.prepare('SELECT * FROM contracts WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Contrato não encontrado.' });

  new Set([existing.image_url, existing.image_original_url, existing.image_modal_url]).forEach(u => removeUploadedFileIfLocal(u));
  db.prepare('DELETE FROM contracts WHERE id = ?').run(id);
  broadcastToAll('contracts_updated', { type: 'deleted', contractId: id });
  res.json({ ok: true });
});

app.post('/api/contracts/:id/accept', requireAuth, (req, res) => {
  if (req.user.role === 'admin') {
    return res.status(400).json({ error: 'O Mestre não aceita contratos.' });
  }
  const contractId = Number(req.params.id);
  const contract = db.prepare('SELECT * FROM contracts WHERE id = ?').get(contractId);
  if (!contract) return res.status(404).json({ error: 'Contrato não encontrado.' });
  if (contract.status !== 'open') {
    return res.status(409).json({ error: 'Este contrato já foi encerrado pelo mercador.' });
  }

  const already = db.prepare('SELECT 1 FROM contract_acceptances WHERE contract_id = ? AND user_id = ?').get(contractId, req.user.id);
  if (already) {
    return res.status(409).json({ error: 'Você já selou este contrato. Não há como voltar atrás.' });
  }

  db.prepare('INSERT INTO contract_acceptances (contract_id, user_id) VALUES (?, ?)').run(contractId, req.user.id);

  logActivity(
    'contract_accepted',
    req.user.display_name,
    `${req.user.display_name} aceitou o contrato "${contract.title}" (${contract.difficulty}).`,
    { contractId, userId: req.user.id }
  );

  broadcastToAll('contracts_updated', { type: 'accepted', contractId });
  res.json({
    ok: true,
    message: 'O pacto foi selado. Este contrato agora consta em seu perfil e não pode ser desfeito.'
  });
});

// ==================== ROTAS: ADMIN / JOGADORES & LOGS ====================
app.get('/api/admin/players', requireAdmin, (req, res) => {
  const players = db.prepare(`
    SELECT u.id, u.username, u.display_name, u.balance, u.reputation_title, u.merchant_note, u.created_at,
           COALESCE((SELECT SUM(p.total_price) FROM purchases p WHERE p.user_id = u.id), 0) AS total_spent,
           (SELECT COUNT(*) FROM contract_acceptances ca WHERE ca.user_id = u.id) AS contracts_count
    FROM users u
    WHERE u.role = 'player'
    ORDER BY u.display_name ASC
  `).all();
  res.json(players);
});

app.post('/api/admin/players', requireAdmin, (req, res) => {
  const username = String(req.body?.username || '').trim();
  const displayName = String(req.body?.display_name || username).trim();
  const password = String(req.body?.password || '').trim();
  const balance = Number(req.body?.balance) || 0;
  const reputationTitle = String(req.body?.reputation_title || 'Recém-Chegado').trim() || 'Recém-Chegado';
  const merchantNote = String(req.body?.merchant_note || 'Ainda não troquei palavras suficientes com esta alma para julgar seu valor.').trim();

  if (!username || !password || displayName.length < 2 || displayName.length > 60) {
    return res.status(400).json({ error: 'Informe usuário e senha, e um nome de jogador entre 2 e 60 caracteres.' });
  }

  if (db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username)) {
    return res.status(409).json({ error: 'Este nome de usuário já existe.' });
  }
  try {
    const hash = bcrypt.hashSync(password, 10);
    const info = db.prepare(`
      INSERT INTO users (username, display_name, password_hash, role, balance, reputation_title, merchant_note, created_at)
      VALUES (?, ?, ?, 'player', ?, ?, ?, datetime('now', 'localtime'))
    `).run(username, displayName, hash, balance, reputationTitle, merchantNote);

    const created = db.prepare(`
      SELECT id, username, display_name, balance, reputation_title, merchant_note, created_at
      FROM users WHERE id = ?
    `).get(Number(info.lastInsertRowid));
    res.status(201).json({ ...created, total_spent: 0, contracts_count: 0 });
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'Este nome de usuário já existe.' });
    }
    console.error('Erro ao criar perfil de jogador:', err);
    return res.status(500).json({ error: 'Não foi possível salvar o perfil do jogador.' });
  }
});

app.patch('/api/admin/players/:id/name', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const displayName = String(req.body?.display_name || '').trim();
  if (displayName.length < 2 || displayName.length > 60) {
    return res.status(400).json({ error: 'O nome deve ter entre 2 e 60 caracteres.' });
  }
  const player = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'player'").get(id);
  if (!player) return res.status(404).json({ error: 'Jogador não encontrado.' });

  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(displayName, id);
  broadcastToUser(id, 'reputation_updated', {
    title: 'Nome atualizado pelo mercador',
    message: `Seu nome de registro agora é "${displayName}".`,
    display_name: displayName
  });
  res.json({ ok: true, display_name: displayName });
});

app.patch('/api/admin/players/:id/balance', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const player = db.prepare("SELECT id, display_name, balance FROM users WHERE id = ? AND role = 'player'").get(id);
  if (!player) return res.status(404).json({ error: 'Jogador não encontrado.' });

  const mode = req.body?.mode || 'set';
  const amount = Number(req.body?.amount);
  if (Number.isNaN(amount)) {
    return res.status(400).json({ error: 'Informe um valor numérico válido.' });
  }

  let newBalance = Number(player.balance);
  if (mode === 'add') newBalance += amount;
  else if (mode === 'sub') newBalance -= amount;
  else newBalance = amount;

  newBalance = Number(Math.max(0, newBalance).toFixed(2));
  const balanceChange = Number((newBalance - Number(player.balance)).toFixed(2));
  db.prepare('UPDATE users SET balance = ? WHERE id = ?').run(newBalance, id);

  broadcastToUser(id, 'balance_updated', {
    title: balanceChange > 0 ? 'Rublos adicionados à sua carteira' : balanceChange < 0 ? 'Rublos retirados da sua carteira' : 'O mercador atualizou seu saldo',
    message: balanceChange > 0
      ? `O mercante adicionou ${formatRublos(balanceChange)} à sua bolsa/carteira. Seu saldo agora é ${formatRublos(newBalance)}.`
      : balanceChange < 0
        ? `O mercante retirou ${formatRublos(Math.abs(balanceChange))} da sua bolsa/carteira. Seu saldo agora é ${formatRublos(newBalance)}.`
        : `Seu saldo continua em ${formatRublos(newBalance)}.`,
    balance: newBalance,
    change: balanceChange
  });

  res.json({ ok: true, id, balance: newBalance });
});

app.patch('/api/admin/players/:id/reputation', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const player = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'player'").get(id);
  if (!player) return res.status(404).json({ error: 'Jogador não encontrado.' });

  const reputationTitle = String(req.body?.reputation_title || '').trim() || 'Recém-Chegado';
  const merchantNote = String(req.body?.merchant_note || '').trim();

  db.prepare('UPDATE users SET reputation_title = ?, merchant_note = ? WHERE id = ?')
    .run(reputationTitle, merchantNote, id);

  broadcastToUser(id, 'reputation_updated', {
    title: 'O mercador reavaliou sua reputação',
    message: `Novo título atribuído: "${reputationTitle}".`,
    reputation_title: reputationTitle,
    merchant_note: merchantNote
  });

  res.json({ ok: true, reputation_title: reputationTitle, merchant_note: merchantNote });
});

app.patch('/api/admin/players/:id/password', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const password = String(req.body?.password || '').trim();
  if (!password) return res.status(400).json({ error: 'Informe a nova senha.' });

  const hash = bcrypt.hashSync(password, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, id);
  res.json({ ok: true });
});

app.delete('/api/admin/players/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const player = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'player'").get(id);
  if (!player) return res.status(404).json({ error: 'Jogador não encontrado.' });

  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ ok: true });
});

app.patch('/api/admin/change-password', requireAdmin, (req, res) => {
  const newPassword = String(req.body?.password || '').trim();
  if (newPassword.length < 4) {
    return res.status(400).json({ error: 'A senha deve ter pelo menos 4 caracteres.' });
  }
  const hash = bcrypt.hashSync(newPassword, 10);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.user.id);
  res.json({ ok: true });
});

app.get('/api/admin/players/:id/details', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const player = db.prepare(`
    SELECT id, username, display_name, balance, reputation_title, merchant_note, created_at, share_inventory
    FROM users WHERE id = ? AND role = 'player'
  `).get(id);
  if (!player) return res.status(404).json({ error: 'Jogador não encontrado.' });

  const purchases = db.prepare('SELECT * FROM purchases WHERE user_id = ? ORDER BY id DESC').all(id);
  const inventory = player.share_inventory ? db.prepare(`
    SELECT item_name, item_image, SUM(quantity - quantity_used) AS quantity,
           MAX(purchased_at) AS last_purchased_at
    FROM purchases
    WHERE user_id = ? AND quantity > quantity_used
    GROUP BY item_name, item_image
    ORDER BY last_purchased_at DESC, item_name ASC
  `).all(id) : [];
  const contracts = db.prepare(`
    SELECT c.id, c.title, c.difficulty, c.reward_money, c.status, ca.accepted_at
    FROM contract_acceptances ca
    JOIN contracts c ON c.id = ca.contract_id
    WHERE ca.user_id = ?
    ORDER BY ca.accepted_at DESC
  `).all(id);

  res.json({ player: { ...player, share_inventory: Boolean(player.share_inventory) }, purchases, inventory, contracts });
});

app.get('/api/admin/activity-logs', requireAdmin, (req, res) => {
  const logs = db.prepare('SELECT * FROM activity_logs ORDER BY id DESC LIMIT 120').all();
  res.json(logs);
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_UNEXPECTED_FILE' && (err.field === 'images' || err.field === 'original_images')) {
      return res.status(400).json({ error: 'Cada item pode ter até 3 imagens.' });
    }
    return res.status(400).json({ error: 'Erro no upload da imagem (limite de 10MB).' });
  }
  if (err) {
    return res.status(400).json({ error: err.message || 'Erro interno.' });
  }
  next();
});

app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `Rota da API não encontrada: ${req.method} ${req.path}` });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n⚜️  Ágio Dourado está de portas abertas em: http://localhost:${PORT}`);
  console.log(`   Conta do Mestre padrão: mestre / admin123`);
  console.log(`   Conta de Jogador exemplo: investigador / 123456\n`);
});
