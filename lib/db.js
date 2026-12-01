'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');

// 本地运行时与 NorthAIGC 共用同一个 SQLite 文件；部署到沙箱时该文件不可见，
// 自动回退到随项目打包的同一份数据副本，保证后台可正常启动。
const SHARED_DB = path.resolve(__dirname, '..', '..', 'LocalMiniDrama', 'backend-node', 'data', 'drama_generator.db');
const LOCAL_DB = path.resolve(__dirname, '..', 'data', 'drama_generator.db');
const DB_PATH = process.env.NA_DB_PATH
  ? path.resolve(process.env.NA_DB_PATH)
  : (fs.existsSync(SHARED_DB) ? SHARED_DB : LOCAL_DB);

if (!fs.existsSync(DB_PATH)) {
  console.error('[NorthAdmin] 找不到数据库文件：' + DB_PATH);
  console.error('[NorthAdmin] 可通过环境变量 NA_DB_PATH 指定路径。');
  process.exit(1);
}
console.log('[NorthAdmin] 使用数据库：' + DB_PATH +
  (DB_PATH === SHARED_DB ? '（与本地 NorthAIGC 实时共享）' : '（随项目打包的独立副本）'));

const db = new Database(DB_PATH);
// 后台与主站是两个进程，开启 WAL 并等待锁，避免互相阻塞。
try { db.pragma('journal_mode = WAL'); } catch (_) {}
db.pragma('busy_timeout = 8000');
db.pragma('foreign_keys = OFF');

const now = () => new Date().toISOString();
const uid = (prefix) => prefix + crypto.randomBytes(12).toString('hex');

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain || ''), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(plain, stored) {
  try {
    const [algo, salt, hash] = String(stored || '').split('$');
    if (algo !== 'scrypt' || !salt || !hash) return false;
    const actual = crypto.scryptSync(String(plain || ''), salt, 64);
    const expected = Buffer.from(hash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (_) { return false; }
}

function hashApiKey(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS admin_users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      display_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      last_login_at TEXT DEFAULT '',
      must_change_password INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_sessions (
      token TEXT PRIMARY KEY,
      admin_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      phone TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      account_id TEXT NOT NULL UNIQUE,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS credit_ledger (
      id TEXT PRIMARY KEY,
      account_id TEXT NOT NULL,
      delta REAL NOT NULL,
      balance_after REAL NOT NULL,
      type TEXT NOT NULL,
      reference TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      operator TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_account ON credit_ledger(account_id, created_at);

    CREATE TABLE IF NOT EXISTS recharge_packages (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      credits REAL NOT NULL,
      price_cny REAL NOT NULL,
      bonus_credits REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recharge_orders (
      id TEXT PRIMARY KEY,
      order_no TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL DEFAULT '',
      account_id TEXT NOT NULL,
      package_id TEXT NOT NULL DEFAULT '',
      credits REAL NOT NULL,
      amount_cny REAL NOT NULL,
      pay_method TEXT NOT NULL DEFAULT 'manual',
      status TEXT NOT NULL DEFAULT 'pending',
      paid_at TEXT NOT NULL DEFAULT '',
      transaction_id TEXT NOT NULL DEFAULT '',
      operator TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_orders_status ON recharge_orders(status, created_at);

    CREATE TABLE IF NOT EXISTS payment_configs (
      provider TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0,
      config TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL DEFAULT '',
      updated_by TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      key_hash TEXT NOT NULL,
      key_prefix TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT '',
      permissions TEXT NOT NULL DEFAULT '[]',
      quota_credits REAL NOT NULL DEFAULT 0,
      used_credits REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active',
      last_used_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS api_call_logs (
      id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL DEFAULT '',
      endpoint TEXT NOT NULL DEFAULT '',
      method TEXT NOT NULL DEFAULT '',
      status INTEGER NOT NULL DEFAULT 0,
      credits REAL NOT NULL DEFAULT 0,
      ip TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_api_logs_time ON api_call_logs(created_at);

    CREATE TABLE IF NOT EXISTS pricing_rules (
      id TEXT PRIMARY KEY,
      service_type TEXT NOT NULL DEFAULT 'text',
      model TEXT NOT NULL,
      credits_per_unit REAL NOT NULL DEFAULT 1,
      unit TEXT NOT NULL DEFAULT 'call',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
  `);

  // 首次启动创建超级管理员。默认口令只用于首次登录，登录后强制修改。
  const count = db.prepare('SELECT COUNT(*) c FROM admin_users').get().c;
  if (!count) {
    db.prepare(`INSERT INTO admin_users
      (id, username, password_hash, role, display_name, status, must_change_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'active', 1, ?, ?)`)
      .run(uid('adm_'), 'admin', hashPassword('Admin@123456'), 'superadmin', '超级管理员', now(), now());
    console.log('[NorthAdmin] 已创建默认管理员 admin / Admin@123456（首次登录需修改密码）');
  }

  // 把 NorthAIGC 原有本地账户登记为平台用户，钱包数据不改动。
  const localWallet = db.prepare('SELECT account_id FROM na_wallet LIMIT 1').get();
  if (localWallet && !db.prepare('SELECT 1 FROM app_users WHERE account_id=?').get(localWallet.account_id)) {
    db.prepare(`INSERT INTO app_users
      (id, username, display_name, email, phone, status, account_id, note, created_at, updated_at)
      VALUES (?, ?, ?, '', '', 'active', ?, ?, ?, ?)`)
      .run(uid('usr_'), 'local', 'NorthAIGC 本地账户', localWallet.account_id,
        '由 NorthAIGC 原本地钱包自动导入', now(), now());
  }

  for (const provider of ['wechat', 'alipay']) {
    if (!db.prepare('SELECT 1 FROM payment_configs WHERE provider=?').get(provider)) {
      db.prepare('INSERT INTO payment_configs(provider, enabled, config, updated_at) VALUES (?,0,?,?)')
        .run(provider, '{}', now());
    }
  }
}

initSchema();

module.exports = {
  db, now, uid, hashPassword, verifyPassword, hashApiKey, DB_PATH,
  get: (sql, ...args) => db.prepare(sql).get(...args),
  all: (sql, ...args) => db.prepare(sql).all(...args),
  run: (sql, ...args) => db.prepare(sql).run(...args),
};
