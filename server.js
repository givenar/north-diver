'use strict';

const express = require('express');
const path = require('path');
const crypto = require('crypto');
const {
  db, now, uid, hashPassword, verifyPassword, hashApiKey,
  get, all, run,
} = require('./lib/db');

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

const PORT = Number(process.env.PORT || 5680);
const SESSION_HOURS = 12;

function ok(res, extra = {}) { res.json({ ok: true, ...extra }); }
function fail(res, message, status = 400) { res.status(status).json({ ok: false, error: String(message || '请求失败') }); }
function asyncRoute(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next); }
function str(v, d = '') { return v === undefined || v === null ? d : String(v); }
function num(v, d = 0) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function parseJson(s, fallback) { try { return JSON.parse(s); } catch (_) { return fallback; } }

// ---------- 登录会话 ----------
function readToken(req) {
  const header = str(req.headers['x-admin-token']);
  if (header) return header;
  const cookie = str(req.headers.cookie);
  const m = /(?:^|;\s*)na_admin_token=([^;]+)/.exec(cookie);
  return m ? decodeURIComponent(m[1]) : '';
}

function createSession(res, adminId) {
  const token = uid('sess_') + crypto.randomBytes(16).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
  run('INSERT INTO admin_sessions(token, admin_id, expires_at, created_at) VALUES (?,?,?,?)',
    token, adminId, expiresAt, now());
  res.cookie('na_admin_token', token, {
    httpOnly: true, sameSite: 'lax', maxAge: SESSION_HOURS * 3600 * 1000,
    path: '/',
  });
  return token;
}

function auth(req, res, next) {
  const token = readToken(req);
  if (!token) return fail(res, '请先登录', 401);
  const session = get('SELECT * FROM admin_sessions WHERE token=?', token);
  if (!session || new Date(session.expires_at).getTime() < Date.now()) {
    return fail(res, '登录已过期，请重新登录', 401);
  }
  const admin = get('SELECT * FROM admin_users WHERE id=?', session.admin_id);
  if (!admin || admin.status !== 'active') return fail(res, '账号不可用', 403);
  req.admin = admin;
  req.token = token;
  next();
}

function superadminOnly(req, res, next) {
  if (req.admin.role !== 'superadmin') return fail(res, '仅超级管理员可执行此操作', 403);
  next();
}

// ---------- 积分账本：同时更新 na_wallet（NorthAIGC 使用的表）与流水 ----------
function adjustCredits(accountId, delta, meta = {}) {
  const amount = Number(delta);
  if (!Number.isFinite(amount) || amount === 0) throw new Error('积分变动值无效');
  const tx = db.transaction(() => {
    let wallet = get('SELECT * FROM na_wallet WHERE account_id=?', accountId);
    if (!wallet) {
      run('INSERT INTO na_wallet(account_id, available_credits, updated_at) VALUES (?,0,?)', accountId, now());
      wallet = { available_credits: 0 };
    }
    const balance = Math.max(0, Number(wallet.available_credits || 0) + amount);
    run('UPDATE na_wallet SET available_credits=?, updated_at=? WHERE account_id=?', balance, now(), accountId);
    run(`INSERT INTO credit_ledger(id, account_id, delta, balance_after, type, reference, note, operator, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      uid('led_'), accountId, amount, balance,
      str(meta.type, 'adjust'), str(meta.reference), str(meta.note), str(meta.operator), now());
    return balance;
  });
  return tx();
}

function balanceOf(accountId) {
  const w = get('SELECT available_credits FROM na_wallet WHERE account_id=?', accountId);
  return w ? Number(w.available_credits || 0) : 0;
}

// ================= 公开接口 =================

app.post('/api/login', asyncRoute(async (req, res) => {
  const username = str(req.body?.username).trim();
  const password = str(req.body?.password);
  const newPassword = str(req.body?.newPassword);
  if (!username || !password) return fail(res, '请输入账号和密码');
  const admin = get('SELECT * FROM admin_users WHERE username=?', username);
  if (!admin || !verifyPassword(password, admin.password_hash)) return fail(res, '账号或密码错误', 401);
  if (admin.status !== 'active') return fail(res, '账号已被禁用', 403);
  if (admin.must_change_password) {
    if (!newPassword) return fail(res, '首次登录需要设置新密码', 428);
    if (String(newPassword).length < 8) return fail(res, '新密码至少 8 位');
    run('UPDATE admin_users SET password_hash=?, must_change_password=0, updated_at=? WHERE id=?',
      hashPassword(newPassword), now(), admin.id);
  }
  run('UPDATE admin_users SET last_login_at=? WHERE id=?', now(), admin.id);
  createSession(res, admin.id);
  ok(res, { admin: safeAdmin(get('SELECT * FROM admin_users WHERE id=?', admin.id)) });
}));

app.post('/api/logout', (req, res) => {
  const token = readToken(req);
  if (token) run('DELETE FROM admin_sessions WHERE token=?', token);
  res.clearCookie('na_admin_token', { path: '/' });
  ok(res);
});

app.get('/api/health', (_req, res) => ok(res, { service: 'northadmin', time: now() }));

// 支付回调：商户密钥未配置/未验签成功时绝不入账。
app.post('/api/pay/:provider/notify', asyncRoute(async (req, res) => {
  const provider = str(req.params.provider);
  if (!['wechat', 'alipay'].includes(provider)) return fail(res, '不支持的支付渠道', 404);
  const cfgRow = get('SELECT * FROM payment_configs WHERE provider=?', provider);
  const cfg = parseJson(cfgRow?.config, {});
  if (!cfgRow?.enabled || !cfg.api_v3_key && !cfg.app_private_key) {
    return res.status(501).json({ ok: false, error: '支付渠道尚未完成商户配置，回调未受理' });
  }
  // 验签实现需要接入商户证书/公钥；未验证签名的请求一律拒绝，防止伪造充值。
  return res.status(501).json({
    ok: false,
    error: '支付回调验签尚未启用：请提供商户证书并完成验签配置，或暂用管理员手动确认订单',
  });
}));

// ================= 以下接口需要管理员登录 =================
app.use('/api', auth);

function safeAdmin(a) {
  return {
    id: a.id, username: a.username, role: a.role, display_name: a.display_name,
    status: a.status, last_login_at: a.last_login_at,
    must_change_password: Number(a.must_change_password || 0),
    created_at: a.created_at,
  };
}

app.get('/api/me', (req, res) => ok(res, { admin: safeAdmin(req.admin) }));

app.post('/api/change-password', (req, res) => {
  const oldPassword = str(req.body?.oldPassword);
  const newPassword = str(req.body?.newPassword);
  if (!verifyPassword(oldPassword, req.admin.password_hash)) return fail(res, '原密码不正确');
  if (newPassword.length < 8) return fail(res, '新密码至少 8 位');
  run('UPDATE admin_users SET password_hash=?, must_change_password=0, updated_at=? WHERE id=?',
    hashPassword(newPassword), now(), req.admin.id);
  ok(res);
});

// ---------- 概览 ----------
app.get('/api/dashboard', (_req, res) => {
  const today = now().slice(0, 10);
  const userCount = get('SELECT COUNT(*) c FROM app_users').c;
  const adminCount = get('SELECT COUNT(*) c FROM admin_users').c;
  const totalCredits = get('SELECT COALESCE(SUM(available_credits),0) c FROM na_wallet').c;
  const modelCount = get("SELECT COUNT(*) c FROM ai_service_configs WHERE deleted_at IS NULL AND is_active=1").c;
  const keyCount = get("SELECT COUNT(*) c FROM api_keys WHERE status='active'").c;
  const ordersCount = get('SELECT COUNT(*) c FROM recharge_orders').c;
  const pendingOrders = get("SELECT COUNT(*) c FROM recharge_orders WHERE status='pending'").c;
  const todayCalls = get('SELECT COUNT(*) c FROM api_call_logs WHERE substr(created_at,1,10)=?', today).c;
  const paidAmount = get("SELECT COALESCE(SUM(amount_cny),0) c FROM recharge_orders WHERE status='paid'").c;
  const recentOrders = all('SELECT * FROM recharge_orders ORDER BY created_at DESC LIMIT 6');
  const recentLedger = all('SELECT * FROM credit_ledger ORDER BY created_at DESC LIMIT 6');
  ok(res, {
    stats: {
      userCount, adminCount, totalCredits, modelCount, keyCount,
      ordersCount, pendingOrders, todayCalls, paidAmount,
    },
    recentOrders, recentLedger,
  });
});

// ---------- 管理员账号 ----------
app.get('/api/admins', (_req, res) => ok(res, {
  items: all('SELECT * FROM admin_users ORDER BY created_at').map(safeAdmin),
}));

app.post('/api/admins', superadminOnly, (req, res) => {
  const username = str(req.body?.username).trim();
  const password = str(req.body?.password);
  if (!username || !/^[A-Za-z0-9_.-]{3,32}$/.test(username)) return fail(res, '账号需为 3-32 位字母、数字、下划线、点或短横线');
  if (get('SELECT 1 FROM admin_users WHERE username=?', username)) return fail(res, '账号已存在');
  if (password.length < 8) return fail(res, '密码至少 8 位');
  const id = uid('adm_');
  run(`INSERT INTO admin_users(id,username,password_hash,role,display_name,status,must_change_password,created_at,updated_at)
       VALUES (?,?,?,?,?,'active',1,?,?)`,
    id, username, hashPassword(password), str(req.body?.role, 'admin') === 'superadmin' ? 'superadmin' : 'admin',
    str(req.body?.display_name, username), now(), now());
  ok(res, { id });
});

app.put('/api/admins/:id', superadminOnly, (req, res) => {
  const a = get('SELECT * FROM admin_users WHERE id=?', req.params.id);
  if (!a) return fail(res, '管理员不存在', 404);
  if (a.username === 'admin' && str(req.body?.status) === 'disabled') return fail(res, '不能禁用初始超级管理员');
  const password = str(req.body?.password);
  if (password && password.length < 8) return fail(res, '密码至少 8 位');
  run(`UPDATE admin_users SET display_name=?, role=?, status=?, password_hash=?, updated_at=? WHERE id=?`,
    str(req.body?.display_name, a.display_name),
    str(req.body?.role, a.role) === 'superadmin' ? 'superadmin' : 'admin',
    str(req.body?.status, a.status) === 'disabled' ? 'disabled' : 'active',
    password ? hashPassword(password) : a.password_hash,
    now(), a.id);
  if (str(req.body?.status) === 'disabled') run('DELETE FROM admin_sessions WHERE admin_id=?', a.id);
  ok(res);
});

app.delete('/api/admins/:id', superadminOnly, (req, res) => {
  const a = get('SELECT * FROM admin_users WHERE id=?', req.params.id);
  if (!a) return fail(res, '管理员不存在', 404);
  if (a.id === req.admin.id) return fail(res, '不能删除当前登录账号');
  if (a.username === 'admin') return fail(res, '不能删除初始超级管理员');
  run('DELETE FROM admin_sessions WHERE admin_id=?', a.id);
  run('DELETE FROM admin_users WHERE id=?', a.id);
  ok(res);
});

// ---------- AI 模型通道（直接管理 NorthAIGC 的 ai_service_configs） ----------
const MODEL_FIELDS = ['service_type', 'provider', 'name', 'base_url', 'api_key', 'model', 'default_model',
  'endpoint', 'query_endpoint', 'priority', 'is_default', 'is_active', 'api_protocol', 'settings'];

function modelItem(row) {
  return {
    ...row,
    models: parseJson(row.model, []),
    settings: parseJson(row.settings, {}),
  };
}

app.get('/api/models', (_req, res) => ok(res, {
  items: all('SELECT * FROM ai_service_configs WHERE deleted_at IS NULL ORDER BY service_type, priority DESC, id').map(modelItem),
}));

function normalizeModelBody(body) {
  const out = {};
  for (const f of MODEL_FIELDS) if (body[f] !== undefined) out[f] = body[f];
  if (Array.isArray(out.model)) out.model = JSON.stringify(out.model);
  if (out.settings && typeof out.settings !== 'string') out.settings = JSON.stringify(out.settings);
  out.priority = num(out.priority, 0);
  out.is_default = num(out.is_default, 0) ? 1 : 0;
  out.is_active = num(out.is_active, 1) ? 1 : 0;
  out.updated_at = now();
  return out;
}

function insertModel(fields) {
  const cols = Object.keys(fields);
  const vals = cols.map(c => fields[c]);
  run(`INSERT INTO ai_service_configs(${cols.join(',')},created_at) VALUES (${cols.map(() => '?').join(',')},?)`,
    ...vals, now());
  return get('SELECT last_insert_rowid() id').id;
}

app.post('/api/models', (req, res) => {
  const fields = normalizeModelBody(req.body || {});
  if (!str(fields.name).trim()) return fail(res, '请填写通道名称');
  if (!str(fields.service_type).trim()) return fail(res, '请选择服务类型');
  fields.created_at = now();
  // created_at 已由 insertModel 补，移除避免重复列
  delete fields.created_at;
  const id = insertModel(fields);
  ok(res, { id });
});

app.put('/api/models/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!get('SELECT 1 FROM ai_service_configs WHERE id=? AND deleted_at IS NULL', id)) return fail(res, '通道不存在', 404);
  const fields = normalizeModelBody(req.body || {});
  const cols = Object.keys(fields);
  run(`UPDATE ai_service_configs SET ${cols.map(c => c + '=?').join(',')} WHERE id=?`, ...cols.map(c => fields[c]), id);
  ok(res);
});

app.delete('/api/models/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!get('SELECT 1 FROM ai_service_configs WHERE id=? AND deleted_at IS NULL', id)) return fail(res, '通道不存在', 404);
  run('UPDATE ai_service_configs SET deleted_at=?, is_active=0 WHERE id=?', now(), id);
  ok(res);
});

app.post('/api/models/:id/test', asyncRoute(async (req, res) => {
  const cfg = get('SELECT * FROM ai_service_configs WHERE id=? AND deleted_at IS NULL', Number(req.params.id));
  if (!cfg) return fail(res, '通道不存在', 404);
  const base = str(cfg.base_url).replace(/\/+$/, '');
  if (!base) return fail(res, '未配置 API 地址');
  const url = /\/v\d+$/.test(base) ? base + '/models' : base + '/v1/models';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const started = Date.now();
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${str(cfg.api_key)}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = (await response.text()).slice(0, 400);
    ok(res, {
      status: response.status,
      latency_ms: Date.now() - started,
      reachable: response.ok,
      preview: text,
    });
  } catch (e) {
    ok(res, { status: 0, reachable: false, latency_ms: Date.now() - started, preview: String(e.message || e) });
  } finally {
    clearTimeout(timer);
  }
}));

app.get('/api/model-mappings', (_req, res) => ok(res, {
  items: all('SELECT * FROM ai_model_map ORDER BY service_type, key'),
}));

app.post('/api/model-mappings', (req, res) => {
  const key = str(req.body?.key).trim();
  if (!key) return fail(res, '请填写映射 key');
  if (get('SELECT 1 FROM ai_model_map WHERE key=?', key)) return fail(res, '映射 key 已存在');
  run(`INSERT INTO ai_model_map(key,service_type,config_id,model_override,description,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?)`,
    key, str(req.body?.service_type, 'text'), num(req.body?.config_id, 0) || null,
    str(req.body?.model_override), str(req.body?.description), now(), now());
  ok(res);
});

app.put('/api/model-mappings/:key', (req, res) => {
  const key = req.params.key;
  if (!get('SELECT 1 FROM ai_model_map WHERE key=?', key)) return fail(res, '映射不存在', 404);
  run(`UPDATE ai_model_map SET service_type=?, config_id=?, model_override=?, description=?, updated_at=? WHERE key=?`,
    str(req.body?.service_type, 'text'), num(req.body?.config_id, 0) || null,
    str(req.body?.model_override), str(req.body?.description), now(), key);
  ok(res);
});

app.delete('/api/model-mappings/:key', (req, res) => {
  run('DELETE FROM ai_model_map WHERE key=?', req.params.key);
  ok(res);
});

// ---------- API 接入 ----------
app.get('/api/api-keys', (_req, res) => ok(res, {
  items: all('SELECT id,name,key_prefix,user_id,permissions,quota_credits,used_credits,status,last_used_at,created_at,updated_at FROM api_keys ORDER BY created_at DESC'),
}));

app.post('/api/api-keys', (req, res) => {
  const name = str(req.body?.name).trim();
  if (!name) return fail(res, '请填写 Key 名称');
  const raw = 'nask_' + crypto.randomBytes(24).toString('hex');
  const id = uid('key_');
  run(`INSERT INTO api_keys(id,name,key_hash,key_prefix,user_id,permissions,quota_credits,used_credits,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,0,'active',?,?)`,
    id, name, hashApiKey(raw), raw.slice(0, 12),
    str(req.body?.user_id), JSON.stringify(Array.isArray(req.body?.permissions) ? req.body.permissions : []),
    num(req.body?.quota_credits, 0), now(), now());
  // 明文只返回这一次
  ok(res, { id, key: raw });
});

app.put('/api/api-keys/:id', (req, res) => {
  const k = get('SELECT * FROM api_keys WHERE id=?', req.params.id);
  if (!k) return fail(res, 'Key 不存在', 404);
  run(`UPDATE api_keys SET name=?, user_id=?, permissions=?, quota_credits=?, status=?, updated_at=? WHERE id=?`,
    str(req.body?.name, k.name), str(req.body?.user_id, k.user_id),
    JSON.stringify(Array.isArray(req.body?.permissions) ? req.body.permissions : parseJson(k.permissions, [])),
    num(req.body?.quota_credits, k.quota_credits),
    str(req.body?.status, k.status) === 'disabled' ? 'disabled' : 'active', now(), k.id);
  ok(res);
});

app.delete('/api/api-keys/:id', (req, res) => {
  run('DELETE FROM api_keys WHERE id=?', req.params.id);
  run('DELETE FROM api_call_logs WHERE api_key_id=?', req.params.id);
  ok(res);
});

app.get('/api/api-logs', (req, res) => ok(res, {
  items: all('SELECT * FROM api_call_logs ORDER BY created_at DESC LIMIT 300'),
}));

// ---------- 平台用户与积分 ----------
function userItem(u) {
  return { ...u, balance: balanceOf(u.account_id) };
}

app.get('/api/users', (_req, res) => ok(res, {
  // 不返回 password_hash：前端注册用户的密码哈希不应出现在任何接口响应里。
  items: all('SELECT id,username,display_name,email,phone,status,account_id,note,created_at,updated_at FROM app_users ORDER BY created_at DESC').map(userItem),
}));

app.post('/api/users', (req, res) => {
  const username = str(req.body?.username).trim();
  if (!username) return fail(res, '请填写用户名');
  if (get('SELECT 1 FROM app_users WHERE username=?', username)) return fail(res, '用户名已存在');
  const id = uid('usr_');
  const accountId = uid('acc_');
  const initial = num(req.body?.initial_credits, 0);
  const tx = db.transaction(() => {
    run(`INSERT INTO app_users(id,username,display_name,email,phone,status,account_id,note,created_at,updated_at)
         VALUES (?,?,?,?,?,'active',?,?,?,?)`,
      id, username, str(req.body?.display_name, username), str(req.body?.email), str(req.body?.phone),
      accountId, str(req.body?.note), now(), now());
    run('INSERT INTO na_wallet(account_id, available_credits, updated_at) VALUES (?,?,?)', accountId, initial, now());
    if (initial) {
      run(`INSERT INTO credit_ledger(id,account_id,delta,balance_after,type,reference,note,operator,created_at)
           VALUES (?,?,?,?,'adjust','','初始积分',?,?)`, uid('led_'), accountId, initial, initial, req.admin.username, now());
    }
  });
  tx();
  ok(res, { id, account_id: accountId });
});

app.put('/api/users/:id', (req, res) => {
  const u = get('SELECT * FROM app_users WHERE id=?', req.params.id);
  if (!u) return fail(res, '用户不存在', 404);
  run(`UPDATE app_users SET display_name=?, email=?, phone=?, status=?, note=?, updated_at=? WHERE id=?`,
    str(req.body?.display_name, u.display_name), str(req.body?.email, u.email), str(req.body?.phone, u.phone),
    str(req.body?.status, u.status) === 'disabled' ? 'disabled' : 'active',
    str(req.body?.note, u.note), now(), u.id);
  ok(res);
});

app.post('/api/users/:id/points', (req, res) => {
  const u = get('SELECT * FROM app_users WHERE id=?', req.params.id);
  if (!u) return fail(res, '用户不存在', 404);
  const delta = num(req.body?.delta);
  if (!delta) return fail(res, '请输入积分变动值');
  const balance = adjustCredits(u.account_id, delta, {
    type: str(req.body?.type, 'adjust'),
    note: str(req.body?.note, '管理员调整'),
    operator: req.admin.username,
  });
  ok(res, { balance });
});

app.delete('/api/users/:id', (req, res) => {
  const u = get('SELECT * FROM app_users WHERE id=?', req.params.id);
  if (!u) return fail(res, '用户不存在', 404);
  if (u.account_id === 'acc_northaigc_local') return fail(res, '不能删除 NorthAIGC 原始本地账户');
  run('DELETE FROM app_users WHERE id=?', u.id);
  ok(res);
});

app.get('/api/ledger', (req, res) => {
  const accountId = str(req.query.account_id);
  const rows = accountId
    ? all('SELECT * FROM credit_ledger WHERE account_id=? ORDER BY created_at DESC LIMIT 500', accountId)
    : all('SELECT * FROM credit_ledger ORDER BY created_at DESC LIMIT 500');
  ok(res, { items: rows });
});

// ---------- 充值套餐 ----------
app.get('/api/packages', (_req, res) => ok(res, {
  items: all('SELECT * FROM recharge_packages ORDER BY sort_order, created_at'),
}));

app.post('/api/packages', (req, res) => {
  const name = str(req.body?.name).trim();
  const credits = num(req.body?.credits);
  const price = num(req.body?.price_cny);
  if (!name || credits <= 0 || price <= 0) return fail(res, '请填写有效的套餐名称、积分和金额');
  const id = uid('pkg_');
  run(`INSERT INTO recharge_packages(id,name,credits,price_cny,bonus_credits,status,sort_order,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    id, name, credits, price, num(req.body?.bonus_credits),
    str(req.body?.status, 'active') === 'disabled' ? 'disabled' : 'active',
    num(req.body?.sort_order), now(), now());
  ok(res, { id });
});

app.put('/api/packages/:id', (req, res) => {
  const p = get('SELECT * FROM recharge_packages WHERE id=?', req.params.id);
  if (!p) return fail(res, '套餐不存在', 404);
  run(`UPDATE recharge_packages SET name=?, credits=?, price_cny=?, bonus_credits=?, status=?, sort_order=?, updated_at=? WHERE id=?`,
    str(req.body?.name, p.name), num(req.body?.credits, p.credits), num(req.body?.price_cny, p.price_cny),
    num(req.body?.bonus_credits, p.bonus_credits),
    str(req.body?.status, p.status) === 'disabled' ? 'disabled' : 'active',
    num(req.body?.sort_order, p.sort_order), now(), p.id);
  ok(res);
});

app.delete('/api/packages/:id', (req, res) => {
  run('DELETE FROM recharge_packages WHERE id=?', req.params.id);
  ok(res);
});

// ---------- 充值订单 ----------
app.get('/api/orders', (_req, res) => ok(res, {
  items: all('SELECT * FROM recharge_orders ORDER BY created_at DESC LIMIT 500'),
}));

app.post('/api/orders', (req, res) => {
  const u = get('SELECT * FROM app_users WHERE id=?', str(req.body?.user_id));
  if (!u) return fail(res, '请选择有效用户');
  const pkg = get('SELECT * FROM recharge_packages WHERE id=?', str(req.body?.package_id));
  if (!pkg) return fail(res, '请选择有效套餐');
  const method = str(req.body?.pay_method, 'manual');
  if (method !== 'manual') {
    const cfg = get('SELECT * FROM payment_configs WHERE provider=?', method);
    if (!cfg?.enabled) return fail(res, `${method === 'wechat' ? '微信支付' : '支付宝'}尚未配置商户资料，暂不能发起在线支付`);
  }
  const id = uid('ord_');
  const orderNo = 'RC' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(3).toString('hex').toUpperCase();
  run(`INSERT INTO recharge_orders(id,order_no,user_id,account_id,package_id,credits,amount_cny,pay_method,status,note,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?)`,
    id, orderNo, u.id, u.account_id, pkg.id,
    num(pkg.credits) + num(pkg.bonus_credits), num(pkg.price_cny), method, str(req.body?.note), now(), now());
  ok(res, { id, order_no: orderNo });
});

app.post('/api/orders/:id/confirm', (req, res) => {
  const o = get('SELECT * FROM recharge_orders WHERE id=?', req.params.id);
  if (!o) return fail(res, '订单不存在', 404);
  if (o.status === 'paid') return fail(res, '订单已到账，请勿重复确认');
  if (o.status === 'cancelled' || o.status === 'refunded') return fail(res, '订单已关闭');
  adjustCredits(o.account_id, num(o.credits), {
    type: 'recharge', reference: o.order_no,
    note: str(req.body?.note, '管理员确认充值'), operator: req.admin.username,
  });
  run(`UPDATE recharge_orders SET status='paid', paid_at=?, transaction_id=?, operator=?, note=?, updated_at=? WHERE id=?`,
    now(), str(req.body?.transaction_id, str(o.transaction_id)), req.admin.username,
    str(req.body?.note, o.note), now(), o.id);
  ok(res);
});

app.post('/api/orders/:id/cancel', (req, res) => {
  const o = get('SELECT * FROM recharge_orders WHERE id=?', req.params.id);
  if (!o) return fail(res, '订单不存在', 404);
  if (o.status === 'paid') return fail(res, '已到账订单不能取消，请使用积分扣减');
  run(`UPDATE recharge_orders SET status='cancelled', operator=?, updated_at=? WHERE id=?`,
    req.admin.username, now(), o.id);
  ok(res);
});

// ---------- 支付配置 ----------
app.get('/api/pay-configs', (_req, res) => ok(res, {
  items: all('SELECT provider, enabled, config, updated_at, updated_by FROM payment_configs').map(r => ({
    ...r, config: parseJson(r.config, {}),
  })),
}));

app.put('/api/pay-configs/:provider', (req, res) => {
  const provider = str(req.params.provider);
  if (!['wechat', 'alipay'].includes(provider)) return fail(res, '不支持的支付渠道', 404);
  const cfg = parseJson(get('SELECT config FROM payment_configs WHERE provider=?', provider)?.config, {});
  const next = { ...cfg, ...(req.body?.config || {}) };
  run('UPDATE payment_configs SET enabled=?, config=?, updated_at=?, updated_by=? WHERE provider=?',
    num(req.body?.enabled, 0) ? 1 : 0, JSON.stringify(next), now(), req.admin.username, provider);
  ok(res);
});

// ---------- 积分定价 / 换算 ----------
app.get('/api/pricing', (_req, res) => ok(res, {
  items: all('SELECT * FROM pricing_rules ORDER BY service_type, model'),
}));

app.post('/api/pricing', (req, res) => {
  const model = str(req.body?.model).trim();
  if (!model) return fail(res, '请填写模型名称');
  if (get('SELECT 1 FROM pricing_rules WHERE service_type=? AND model=?', str(req.body?.service_type, 'text'), model)) {
    return fail(res, '该模型的定价规则已存在');
  }
  const id = uid('prc_');
  run(`INSERT INTO pricing_rules(id,service_type,model,credits_per_unit,unit,enabled,updated_at) VALUES (?,?,?,?,?,1,?)`,
    id, str(req.body?.service_type, 'text'), model, num(req.body?.credits_per_unit, 1),
    str(req.body?.unit, 'call'), now());
  ok(res, { id });
});

app.put('/api/pricing/:id', (req, res) => {
  if (!get('SELECT 1 FROM pricing_rules WHERE id=?', req.params.id)) return fail(res, '规则不存在', 404);
  run(`UPDATE pricing_rules SET service_type=?, model=?, credits_per_unit=?, unit=?, enabled=?, updated_at=? WHERE id=?`,
    str(req.body?.service_type, 'text'), str(req.body?.model), num(req.body?.credits_per_unit, 1),
    str(req.body?.unit, 'call'), num(req.body?.enabled, 1) ? 1 : 0, now(), req.params.id);
  ok(res);
});

app.delete('/api/pricing/:id', (req, res) => {
  run('DELETE FROM pricing_rules WHERE id=?', req.params.id);
  ok(res);
});

// ---------- 静态资源与错误处理 ----------
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: 0 }));
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) return fail(res, '接口不存在', 404);
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.use((err, _req, res, _next) => {
  console.error('[NorthAdmin]', err);
  if (!res.headersSent) fail(res, err?.message || '服务器内部错误', 500);
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[NorthAdmin] 管理后台已启动：http://0.0.0.0:${PORT}`);
  console.log(`[NorthAdmin] 共享数据库：${require('./lib/db').DB_PATH}`);
});
