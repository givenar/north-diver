'use strict';

const state = { me: null, module: 'dashboard', needNewPassword: false };
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => Number(n || 0).toLocaleString('zh-CN', { maximumFractionDigits: 2 });

const MODULES = [
  { group: '总览', items: [{ id: 'dashboard', label: '概览', desc: '平台整体运行情况' }] },
  { group: 'AI 资源', items: [
    { id: 'models', label: '模型通道', desc: '管理接入的 AI 模型 API 与密钥' },
    { id: 'mappings', label: '模型映射', desc: '业务场景到具体模型的映射关系' },
    { id: 'apikeys', label: 'API 接入', desc: '生成对外调用密钥并查看调用日志' },
  ] },
  { group: '积分与充值', items: [
    { id: 'users', label: '用户管理', desc: '平台用户与积分余额' },
    { id: 'ledger', label: '积分流水', desc: '所有积分增减记录' },
    { id: 'pricing', label: '积分定价', desc: '模型调用的积分消耗规则' },
    { id: 'packages', label: '充值套餐', desc: '充值金额与积分换算配置' },
    { id: 'orders', label: '充值订单', desc: '在线支付与管理员确认到账' },
    { id: 'payment', label: '支付配置', desc: '微信支付与支付宝商户参数' },
  ] },
  { group: '系统', items: [{ id: 'admins', label: '管理员账号', desc: '后台登录账号与权限' }] },
];

async function api(path, method = 'GET', body) {
  const res = await fetch('/api' + path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch (_) {}
  if (!res.ok || data.ok === false) {
    if (res.status === 401 && state.me) { showLogin(); }
    throw new Error(data.error || `请求失败（${res.status}）`);
  }
  return data;
}

function toast(msg, isError = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = 'toast'; }, 3200);
}

function statusBadge(s) {
  const map = { active: ['green', '启用'], enabled: ['green', '启用'], paid: ['green', '已到账'],
    pending: ['blue', '待处理'], disabled: ['red', '停用'], cancelled: ['red', '已取消'],
    refunded: ['red', '已退款'], failed: ['red', '失败'] };
  const [cls, label] = map[s] || ['', s || '-'];
  return `<span class="badge ${cls}">${esc(label)}</span>`;
}

function table(columns, rows, renderRow, emptyText = '暂无数据') {
  if (!rows || !rows.length) {
    return `<div class="empty"><b>${esc(emptyText)}</b>添加第一条记录后，这里会显示实际数据</div>`;
  }
  return `<div class="table-wrap"><table><thead><tr>${columns.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(renderRow).join('')}</tbody></table></div>`;
}

function openModal(title, bodyHtml, footHtml = '') {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = bodyHtml;
  $('modalFoot').innerHTML = footHtml || '<button class="btn" data-close>关闭</button>';
  $('modal').style.display = 'grid';
}
function closeModal() { $('modal').style.display = 'none'; }

function openForm(title, fields, values, onSubmit) {
  const body = `<form id="modalForm"><div class="form-grid">${fields.map(f => {
    const v = values?.[f.key] ?? f.default ?? '';
    let control;
    if (f.type === 'select') {
      control = `<select name="${f.key}" ${f.disabled ? 'disabled' : ''}>${f.options.map(o =>
        `<option value="${esc(o[0])}" ${String(v) === String(o[0]) ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select>`;
    } else if (f.type === 'textarea') {
      control = `<textarea name="${f.key}" rows="${f.rows || 3}" placeholder="${esc(f.placeholder || '')}" ${f.disabled ? 'disabled' : ''}>${esc(v)}</textarea>`;
    } else {
      control = `<input name="${f.key}" type="${f.type || 'text'}" value="${esc(v)}" placeholder="${esc(f.placeholder || '')}" ${f.disabled ? 'disabled' : ''}>`;
    }
    return `<div class="field ${f.full ? 'full' : ''}"><label>${esc(f.label)}${f.required ? ' *' : ''}</label>${control}</div>`;
  }).join('')}</div><div id="formError" class="form-error"></div></form>`;
  openModal(title, body, '<button class="btn" data-close>取消</button><button class="btn primary" id="formSave">保存</button>');
  $('formSave').onclick = async () => {
    const out = {};
    for (const f of fields) {
      if (f.disabled) continue;
      const input = $('modalForm').elements[f.key];
      if (!input) continue;
      out[f.key] = input.value;
      if (f.required && !String(out[f.key]).trim()) {
        $('formError').textContent = '请填写：' + f.label;
        return;
      }
    }
    try {
      const result = await onSubmit(out);
      if (result !== false) { closeModal(); await render(); }
    }
    catch (e) { $('formError').textContent = e.message; }
  };
}

function confirmAction(message, fn) {
  openModal('确认操作', `<p style="margin:0 0 8px">${esc(message)}</p><div id="formError" class="form-error"></div>`,
    '<button class="btn" data-close>取消</button><button class="btn danger" id="confirmBtn">确认</button>');
  $('confirmBtn').onclick = async () => {
    try { await fn(); closeModal(); await render(); toast('操作成功'); }
    catch (e) { $('formError').textContent = e.message; }
  };
}

// ---------- 登录 ----------
function showLogin(needNew = false) {
  state.me = null;
  $('appShell').style.display = 'none';
  $('loginScreen').style.display = 'grid';
  $('newPassWrap').style.display = needNew ? 'block' : 'none';
  $('loginError').textContent = '';
  setTimeout(() => $('loginUser').focus(), 50);
}

$('loginForm').onsubmit = async (e) => {
  e.preventDefault();
  $('loginError').textContent = '';
  try {
    const body = { username: $('loginUser').value, password: $('loginPass').value };
    if ($('newPassWrap').style.display !== 'none') body.newPassword = $('newPass').value;
    const d = await api('/login', 'POST', body);
    state.me = d.admin;
    $('loginScreen').style.display = 'none';
    $('appShell').style.display = 'flex';
    $('adminLabel').textContent = `${d.admin.display_name || d.admin.username} · ${d.admin.role === 'superadmin' ? '超级管理员' : '管理员'}`;
    buildNav();
    await render();
  } catch (err) {
    if (err.message.includes('首次登录')) {
      $('newPassWrap').style.display = 'block';
      $('newPass').focus();
    }
    $('loginError').textContent = err.message;
  }
};

$('logoutBtn').onclick = async () => {
  await api('/logout', 'POST', {}).catch(() => {});
  showLogin();
};

$('changePwdBtn').onclick = () => openForm('修改密码', [
  { key: 'oldPassword', label: '原密码', type: 'password', required: true },
  { key: 'newPassword', label: '新密码（至少 8 位）', type: 'password', required: true, full: true },
], {}, async (v) => { await api('/change-password', 'POST', v); toast('密码已修改'); });

$('modalClose').onclick = closeModal;
$('modal').onclick = (e) => { if (e.target === $('modal') || e.target.hasAttribute('data-close')) closeModal(); };

function buildNav() {
  $('nav').innerHTML = MODULES.map(g => `<div class="nav-group">${esc(g.group)}</div>` +
    g.items.map(i => `<button class="nav-item ${i.id === state.module ? 'active' : ''}" data-module="${i.id}"><span class="dot"></span><span>${esc(i.label)}</span></button>`).join('')).join('');
  document.querySelectorAll('[data-module]').forEach(b => b.onclick = () => {
    state.module = b.dataset.module;
    buildNav(); render();
  });
}

// ---------- 页面渲染 ----------
async function render() {
  const mod = MODULES.flatMap(g => g.items).find(i => i.id === state.module);
  $('pageTitle').textContent = mod.label;
  $('pageDesc').textContent = mod.desc;
  const c = $('content');
  c.innerHTML = '<div class="empty">加载中…</div>';
  try {
    await ({
      dashboard: renderDashboard, models: renderModels, mappings: renderMappings,
      apikeys: renderApiKeys, users: renderUsers, ledger: renderLedger,
      pricing: renderPricing, packages: renderPackages, orders: renderOrders,
      payment: renderPayment, admins: renderAdmins,
    })[state.module](c);
  } catch (e) { c.innerHTML = `<div class="card"><div class="empty"><b>加载失败</b>${esc(e.message)}</div></div>`; }
}

async function renderDashboard(c) {
  const d = await api('/dashboard');
  const s = d.stats;
  const stats = [
    ['用户数', s.userCount, '平台用户总数'],
    ['积分总量', fmt(s.totalCredits), '所有钱包余额合计'],
    ['在线模型通道', s.modelCount, 'AI 模型 API 配置'],
    ['有效 API Key', s.keyCount, '对外接入密钥'],
    ['待处理充值', s.pendingOrders, '需要确认到账'],
    ['今日 API 调用', s.todayCalls, '调用日志条数'],
  ];
  const orderRows = table(['订单号', '用户', '积分', '金额', '状态', '创建时间'], d.recentOrders, o =>
    `<tr><td class="mono">${esc(o.order_no)}</td><td>${esc(o.user_id ? o.user_id.slice(0, 12) : '-')}</td><td>${fmt(o.credits)}</td><td>¥${fmt(o.amount_cny)}</td><td>${statusBadge(o.status)}</td><td>${esc(o.created_at)}</td></tr>`,
    '暂无充值订单');
  const ledgerRows = table(['账户', '变动', '余额', '类型', '说明', '时间'], d.recentLedger, l =>
    `<tr><td class="mono">${esc(l.account_id)}</td><td style="color:${l.delta >= 0 ? 'var(--success)' : 'var(--danger)'}">${l.delta >= 0 ? '+' : ''}${fmt(l.delta)}</td><td>${fmt(l.balance_after)}</td><td>${esc(l.type)}</td><td>${esc(l.note)}</td><td>${esc(l.created_at)}</td></tr>`,
    '暂无积分流水');
  c.innerHTML = `<div class="stats">${stats.map(([label, value, sub]) =>
    `<div class="stat"><div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div></div>`).join('')}</div>
    <div class="card"><div class="card-head"><h3>最近充值订单</h3><button class="btn sm" id="goOrders">查看全部</button></div>${orderRows}</div>
    <div class="card"><div class="card-head"><h3>最近积分流水</h3><button class="btn sm" id="goLedger">查看全部</button></div>${ledgerRows}</div>`;
  $('goOrders').onclick = () => { state.module = 'orders'; buildNav(); render(); };
  $('goLedger').onclick = () => { state.module = 'ledger'; buildNav(); render(); };
}

const MODEL_TYPE_OPTIONS = [['text', '文本'], ['image', '图片'], ['storyboard_image', '分镜图'], ['video', '视频']];
const BOOL_OPTIONS = [['1', '是'], ['0', '否']];

function modelFields() {
  return [
    { key: 'name', label: '通道名称', required: true },
    { key: 'service_type', label: '服务类型', type: 'select', options: MODEL_TYPE_OPTIONS },
    { key: 'provider', label: '供应商标识', placeholder: 'openai' },
    { key: 'base_url', label: 'API 地址', placeholder: 'https://api.example.com/v1', required: true },
    { key: 'api_key', label: 'API Key', type: 'password', full: true },
    { key: 'model', label: '可用模型（逗号分隔）', full: true, placeholder: 'model-a, model-b' },
    { key: 'default_model', label: '默认模型' },
    { key: 'api_protocol', label: '接口协议', placeholder: 'openai / sora' },
    { key: 'endpoint', label: '生成接口路径', placeholder: '/chat/completions' },
    { key: 'query_endpoint', label: '查询接口路径', placeholder: '/v1/videos/{taskId}' },
    { key: 'priority', label: '优先级（大者优先）', type: 'number' },
    { key: 'is_default', label: '设为默认', type: 'select', options: BOOL_OPTIONS },
    { key: 'is_active', label: '启用', type: 'select', options: BOOL_OPTIONS },
    { key: 'settings', label: '扩展配置（JSON）', type: 'textarea', full: true },
  ];
}

async function renderModels(c) {
  const d = await api('/models');
  const rows = table(['名称', '类型', 'API 地址', '模型', '状态', '操作'], d.items, m =>
    `<tr><td><b>${esc(m.name)}</b><span class="sub">${esc(m.provider)} · 优先级 ${m.priority}</span></td>
     <td>${esc(MODEL_TYPE_OPTIONS.find(o => o[0] === m.service_type)?.[1] || m.service_type)}</td>
     <td class="mono">${esc(m.base_url)}</td><td>${esc((m.models || []).join(', ')).slice(0, 80)}<span class="sub">默认：${esc(m.default_model)}</span></td>
     <td>${statusBadge(m.is_active ? 'active' : 'disabled')}${m.is_default ? ' <span class="badge blue">默认</span>' : ''}</td>
     <td><div class="actions"><button class="btn sm" data-edit="${m.id}">编辑</button><button class="btn sm" data-test="${m.id}">测试</button><button class="btn sm danger" data-del="${m.id}">删除</button></div></td></tr>`,
    '还没有模型通道');
  c.innerHTML = `<div class="card"><div class="card-head"><div><h3>模型通道</h3><span class="hint">直接管理 NorthAIGC 使用的模型配置</span></div>
    <button class="btn primary" id="addModel">+ 新增通道</button></div>${rows}</div>`;
  $('addModel').onclick = () => openForm('新增模型通道', modelFields(), { is_active: '1', is_default: '0', priority: 0, settings: '{}' },
    async v => { await api('/models', 'POST', { ...v, model: v.model.split(',').map(s => s.trim()).filter(Boolean) }); toast('通道已添加'); });
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const m = d.items.find(x => x.id === Number(b.dataset.edit));
    openForm('编辑模型通道', modelFields(), { ...m, model: (m.models || []).join(', '), settings: JSON.stringify(m.settings || {}) },
      async v => { await api('/models/' + m.id, 'PUT', { ...v, model: v.model.split(',').map(s => s.trim()).filter(Boolean) }); toast('已保存'); });
  });
  document.querySelectorAll('[data-test]').forEach(b => b.onclick = async () => {
    openModal('测试模型连通性', '<div class="empty">正在请求模型列表…</div>');
    try {
      const r = await api('/models/' + b.dataset.test + '/test', 'POST', {});
      openModal('测试结果', `<div class="kv"><span class="k">可达</span><span>${r.reachable ? '是' : '否'}</span>
        <span class="k">HTTP 状态</span><span>${r.status || '-'}</span><span class="k">耗时</span><span>${r.latency_ms} ms</span></div>
        <p style="color:var(--muted);font-size:12px">响应预览（不会修改任何配置）</p><div class="code-block">${esc(r.preview)}</div>`);
    } catch (e) { openModal('测试结果', `<div class="empty"><b>测试失败</b>${esc(e.message)}</div>`); }
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => confirmAction('确定删除该模型通道吗？', () => api('/models/' + b.dataset.del, 'DELETE')));
}

async function renderMappings(c) {
  const d = await api('/model-mappings');
  const models = (await api('/models')).items;
  const rows = table(['Key', '服务类型', '绑定通道', '模型覆盖', '说明', '操作'], d.items, m =>
    `<tr><td class="mono">${esc(m.key)}</td><td>${esc(m.service_type)}</td><td>${esc(models.find(x => x.id === m.config_id)?.name || '-')}</td>
     <td>${esc(m.model_override || '-')}</td><td>${esc(m.description || '-')}</td>
     <td><div class="actions"><button class="btn sm" data-edit="${esc(m.key)}">编辑</button><button class="btn sm danger" data-del="${esc(m.key)}">删除</button></div></td></tr>`,
    '还没有模型映射');
  const fields = [
    { key: 'key', label: '映射 Key', required: true },
    { key: 'service_type', label: '服务类型', type: 'select', options: MODEL_TYPE_OPTIONS },
    { key: 'config_id', label: '绑定通道', type: 'select', options: [['0', '不绑定']].concat(models.map(m => [String(m.id), m.name])) },
    { key: 'model_override', label: '模型覆盖' },
    { key: 'description', label: '说明', full: true },
  ];
  c.innerHTML = `<div class="card"><div class="card-head"><h3>模型映射</h3><button class="btn primary" id="addMap">+ 新增映射</button></div>${rows}</div>`;
  $('addMap').onclick = () => openForm('新增映射', fields, {}, v => api('/model-mappings', 'POST', v));
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const m = d.items.find(x => x.key === b.dataset.edit);
    openForm('编辑映射', fields, { ...m, config_id: String(m.config_id || 0) },
      v => api('/model-mappings/' + encodeURIComponent(m.key), 'PUT', v));
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => confirmAction('删除该映射？', () => api('/model-mappings/' + encodeURIComponent(b.dataset.del), 'DELETE')));
}

async function renderApiKeys(c) {
  const d = await api('/api-keys');
  const logs = (await api('/api-logs')).items;
  const users = (await api('/users')).items;
  const rows = table(['名称', 'Key 前缀', '绑定用户', '额度 / 已用', '状态', '最近使用', '操作'], d.items, k =>
    `<tr><td><b>${esc(k.name)}</b></td><td class="mono">${esc(k.key_prefix)}…</td><td>${esc(users.find(u => u.id === k.user_id)?.display_name || '-')}</td>
     <td>${k.quota_credits ? `${fmt(k.quota_credits)} / ${fmt(k.used_credits)}` : '不限额'} <span class="sub">已用 ${fmt(k.used_credits)}</span></td>
     <td>${statusBadge(k.status)}</td><td>${esc(k.last_used_at || '-')}</td>
     <td><div class="actions"><button class="btn sm" data-edit="${k.id}">编辑</button><button class="btn sm danger" data-del="${k.id}">删除</button></div></td></tr>`,
    '还没有 API Key');
  const logRows = table(['时间', 'Key', '接口', '状态', '积分', 'IP'], logs, l =>
    `<tr><td>${esc(l.created_at)}</td><td class="mono">${esc(l.api_key_id.slice(0, 12))}</td><td class="mono">${esc(l.method)} ${esc(l.endpoint)}</td><td>${l.status}</td><td>${fmt(l.credits)}</td><td>${esc(l.ip)}</td></tr>`,
    '暂无调用记录');
  const fields = [
    { key: 'name', label: 'Key 名称', required: true },
    { key: 'user_id', label: '绑定用户', type: 'select', options: [['', '不绑定']].concat(users.map(u => [u.id, u.display_name || u.username])) },
    { key: 'quota_credits', label: '积分额度（0 为不限）', type: 'number' },
    { key: 'status', label: '状态', type: 'select', options: [['active', '启用'], ['disabled', '停用']] },
  ];
  c.innerHTML = `<div class="card"><div class="card-head"><div><h3>API 接入密钥</h3><span class="hint">明文 Key 只在创建时显示一次</span></div>
    <button class="btn primary" id="addKey">+ 创建 Key</button></div>${rows}</div>
    <div class="card"><div class="card-head"><h3>调用日志</h3><span class="hint">最近 300 条</span></div>${logRows}</div>`;
  $('addKey').onclick = () => openForm('创建 API Key', fields, { quota_credits: 0 }, async v => {
    const r = await api('/api-keys', 'POST', v);
    openModal('API Key 已创建', `<p style="color:var(--danger)">请立即复制保存，关闭后不再显示明文：</p>
      <div class="code-block" id="newKey">${esc(r.key)}</div>`,
      '<button class="btn primary" id="copyKey">复制</button><button class="btn" data-close>关闭</button>');
    $('copyKey').onclick = async () => { await navigator.clipboard.writeText(r.key); toast('已复制'); };
    await render();
    return false;
  });
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const k = d.items.find(x => x.id === b.dataset.edit);
    openForm('编辑 API Key', fields, k, v => api('/api-keys/' + k.id, 'PUT', v));
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => confirmAction('删除该 Key 及其调用日志？', () => api('/api-keys/' + b.dataset.del, 'DELETE')));
}

async function renderUsers(c) {
  const d = await api('/users');
  const rows = table(['用户', '登录名', '账户 ID', '积分余额', '状态', '操作'], d.items, u =>
    `<tr><td><b>${esc(u.display_name || '-')}</b><span class="sub">${esc(u.email || '')}</span></td><td>${esc(u.username)}</td>
     <td class="mono">${esc(u.account_id)}</td><td><b>${fmt(u.balance)}</b></td><td>${statusBadge(u.status)}</td>
     <td><div class="actions"><button class="btn sm" data-points="${u.id}">调整积分</button><button class="btn sm" data-edit="${u.id}">编辑</button>${u.account_id === 'acc_northaigc_local' ? '' : `<button class="btn sm danger" data-del="${u.id}">删除</button>`}</div></td></tr>`,
    '还没有平台用户');
  const fields = [
    { key: 'username', label: '登录用户名', required: true },
    { key: 'display_name', label: '显示名称' },
    { key: 'email', label: '邮箱' },
    { key: 'phone', label: '手机号' },
    { key: 'initial_credits', label: '初始积分', type: 'number', default: 0 },
    { key: 'note', label: '备注', full: true },
  ];
  c.innerHTML = `<div class="card"><div class="card-head"><div><h3>平台用户</h3><span class="hint">与 NorthAIGC 钱包实时同步</span></div>
    <button class="btn primary" id="addUser">+ 新增用户</button></div>${rows}</div>`;
  $('addUser').onclick = () => openForm('新增用户', fields, {}, async v => {
    await api('/users', 'POST', v); toast('用户已创建');
  });
  document.querySelectorAll('[data-points]').forEach(b => b.onclick = () => {
    const u = d.items.find(x => x.id === b.dataset.points);
    openForm('调整积分 · ' + (u.display_name || u.username), [
      { key: 'delta', label: '积分变动（负数表示扣减）', type: 'number', required: true, full: true },
      { key: 'type', label: '类型', type: 'select', options: [['adjust', '管理员调整'], ['refund', '退款返还'], ['consume', '消费扣减']] },
      { key: 'note', label: '说明', full: true },
    ], { note: '' }, async v => {
      await api('/users/' + u.id + '/points', 'POST', v); toast('积分已更新');
    });
  });
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const u = d.items.find(x => x.id === b.dataset.edit);
    openForm('编辑用户', [
      { key: 'display_name', label: '显示名称', required: true },
      { key: 'email', label: '邮箱' },
      { key: 'phone', label: '手机号' },
      { key: 'status', label: '状态', type: 'select', options: [['active', '启用'], ['disabled', '停用']] },
      { key: 'note', label: '备注', full: true },
    ], u, v => api('/users/' + u.id, 'PUT', v));
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => confirmAction('删除用户？钱包余额会保留但不再关联用户。', () => api('/users/' + b.dataset.del, 'DELETE')));
}

async function renderLedger(c) {
  const d = await api('/ledger');
  const rows = table(['时间', '账户', '变动', '变动后余额', '类型', '关联单号', '说明', '操作人'], d.items, l =>
    `<tr><td>${esc(l.created_at)}</td><td class="mono">${esc(l.account_id)}</td>
     <td style="color:${l.delta >= 0 ? 'var(--success)' : 'var(--danger)'}">${l.delta >= 0 ? '+' : ''}${fmt(l.delta)}</td>
     <td>${fmt(l.balance_after)}</td><td>${esc(l.type)}</td><td class="mono">${esc(l.reference || '-')}</td>
     <td>${esc(l.note || '-')}</td><td>${esc(l.operator || '-')}</td></tr>`,
    '暂无积分流水');
  c.innerHTML = `<div class="card"><div class="card-head"><h3>积分流水</h3><span class="hint">最近 500 条，与 NorthAIGC 钱包同步</span></div>${rows}</div>`;
}

async function renderPricing(c) {
  const d = await api('/pricing');
  const rows = table(['服务类型', '模型', '消耗积分', '计量单位', '状态', '操作'], d.items, p =>
    `<tr><td>${esc(p.service_type)}</td><td class="mono">${esc(p.model)}</td><td>${fmt(p.credits_per_unit)}</td><td>${esc(p.unit)}</td>
     <td>${statusBadge(p.enabled ? 'active' : 'disabled')}</td>
     <td><div class="actions"><button class="btn sm" data-edit="${p.id}">编辑</button><button class="btn sm danger" data-del="${p.id}">删除</button></div></td></tr>`,
    '还没有定价规则');
  const fields = [
    { key: 'service_type', label: '服务类型', type: 'select', options: MODEL_TYPE_OPTIONS },
    { key: 'model', label: '模型名称', required: true },
    { key: 'credits_per_unit', label: '每单位消耗积分', type: 'number' },
    { key: 'unit', label: '计量单位', type: 'select', options: [['call', '每次调用'], ['1k_tokens', '每千 Token'], ['image', '每张图'], ['second', '每秒视频']] },
    { key: 'enabled', label: '启用', type: 'select', options: BOOL_OPTIONS },
  ];
  c.innerHTML = `<div class="card"><div class="card-head"><div><h3>积分定价</h3><span class="hint">配置模型调用的积分换算规则</span></div>
    <button class="btn primary" id="addPrice">+ 新增规则</button></div>${rows}</div>`;
  $('addPrice').onclick = () => openForm('新增定价规则', fields, { credits_per_unit: 1, enabled: '1' }, v => api('/pricing', 'POST', v));
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const p = d.items.find(x => x.id === b.dataset.edit);
    openForm('编辑定价规则', fields, p, v => api('/pricing/' + p.id, 'PUT', v));
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => confirmAction('删除该定价规则？', () => api('/pricing/' + b.dataset.del, 'DELETE')));
}

async function renderPackages(c) {
  const d = await api('/packages');
  const rows = table(['套餐名称', '价格', '基础积分', '赠送积分', '实际获得', '状态', '操作'], d.items, p =>
    `<tr><td><b>${esc(p.name)}</b></td><td>¥${fmt(p.price_cny)}</td><td>${fmt(p.credits)}</td><td>${fmt(p.bonus_credits)}</td>
     <td><b>${fmt(Number(p.credits) + Number(p.bonus_credits))}</b></td><td>${statusBadge(p.status)}</td>
     <td><div class="actions"><button class="btn sm" data-edit="${p.id}">编辑</button><button class="btn sm danger" data-del="${p.id}">删除</button></div></td></tr>`,
    '还没有充值套餐');
  const fields = [
    { key: 'name', label: '套餐名称', required: true },
    { key: 'price_cny', label: '价格（元）', type: 'number', required: true },
    { key: 'credits', label: '基础积分', type: 'number', required: true },
    { key: 'bonus_credits', label: '赠送积分', type: 'number' },
    { key: 'sort_order', label: '排序', type: 'number' },
    { key: 'status', label: '状态', type: 'select', options: [['active', '启用'], ['disabled', '停用']] },
  ];
  c.innerHTML = `<div class="card"><div class="card-head"><div><h3>充值套餐</h3><span class="hint">金额与积分的换算关系</span></div>
    <button class="btn primary" id="addPkg">+ 新增套餐</button></div>${rows}</div>`;
  $('addPkg').onclick = () => openForm('新增充值套餐', fields, { sort_order: 0, bonus_credits: 0 }, v => api('/packages', 'POST', v));
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const p = d.items.find(x => x.id === b.dataset.edit);
    openForm('编辑套餐', fields, p, v => api('/packages/' + p.id, 'PUT', v));
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => confirmAction('删除该套餐？已生成订单不受影响。', () => api('/packages/' + b.dataset.del, 'DELETE')));
}

async function renderOrders(c) {
  const d = await api('/orders');
  const users = (await api('/users')).items;
  const pkgs = (await api('/packages')).items;
  const payLabel = { manual: '手动记账', wechat: '微信支付', alipay: '支付宝' };
  const rows = table(['订单号', '用户', '套餐', '积分', '金额', '支付方式', '状态', '操作'], d.items, o =>
    `<tr><td class="mono">${esc(o.order_no)}</td><td>${esc(users.find(u => u.id === o.user_id)?.display_name || o.user_id || '-')}</td>
     <td>${esc(pkgs.find(p => p.id === o.package_id)?.name || '-')}</td><td>${fmt(o.credits)}</td><td>¥${fmt(o.amount_cny)}</td>
     <td>${esc(payLabel[o.pay_method] || o.pay_method)}</td><td>${statusBadge(o.status)}</td>
     <td><div class="actions">${o.status === 'pending' ? `<button class="btn sm" data-pay="${o.id}">确认到账</button><button class="btn sm" data-cancel="${o.id}">取消</button>` : '-'}</div></td></tr>`,
    '还没有充值订单');
  c.innerHTML = `<div class="card"><div class="card-head"><div><h3>充值订单</h3><span class="hint">在线支付需先配置商户资料；未配置时可用手动记账</span></div>
    <button class="btn primary" id="addOrder">+ 创建订单</button></div>${rows}</div>`;
  $('addOrder').onclick = () => openForm('创建充值订单', [
    { key: 'user_id', label: '用户', type: 'select', required: true, options: users.map(u => [u.id, u.display_name || u.username]), full: true },
    { key: 'package_id', label: '套餐', type: 'select', required: true, options: pkgs.map(p => [p.id, `${p.name} · ¥${p.price_cny}`]), full: true },
    { key: 'pay_method', label: '支付方式', type: 'select', options: [['manual', '手动记账'], ['wechat', '微信支付'], ['alipay', '支付宝']] },
    { key: 'note', label: '备注' },
  ], {}, v => api('/orders', 'POST', v));
  document.querySelectorAll('[data-pay]').forEach(b => b.onclick = () => openForm('确认到账', [
    { key: 'transaction_id', label: '交易流水号', full: true },
    { key: 'note', label: '备注', full: true },
  ], {}, async v => { await api('/orders/' + b.dataset.pay + '/confirm', 'POST', v); toast('积分已到账'); }));
  document.querySelectorAll('[data-cancel]').forEach(b => b.onclick = () => confirmAction('确定取消该订单？', () => api('/orders/' + b.dataset.cancel + '/cancel', 'POST', {})));
}

async function renderPayment(c) {
  const d = await api('/pay-configs');
  const blocks = d.items.map(p => {
    const cfg = p.config || {};
    const fields = p.provider === 'wechat' ? [
      { key: 'appid', label: 'AppID' }, { key: 'mch_id', label: '商户号 MCH ID' },
      { key: 'api_v3_key', label: 'API v3 密钥' }, { key: 'serial_no', label: '证书序列号' },
      { key: 'app_private_key', label: '商户私钥（PEM）', type: 'textarea', full: true, rows: 4 },
      { key: 'notify_url', label: '支付回调地址', full: true, placeholder: 'https://你的域名/api/pay/wechat/notify' },
    ] : [
      { key: 'app_id', label: 'AppID' }, { key: 'private_key', label: '应用私钥', type: 'textarea', full: true, rows: 4 },
      { key: 'alipay_public_key', label: '支付宝公钥', type: 'textarea', full: true, rows: 4 },
      { key: 'notify_url', label: '支付回调地址', full: true, placeholder: 'https://你的域名/api/pay/alipay/notify' },
    ];
    const providerName = p.provider === 'wechat' ? '微信支付' : '支付宝';
    const cardId = 'pay-' + p.provider;
    return `<div class="card"><div class="card-head"><div><h3>${providerName}</h3>
      <span class="hint">${p.enabled ? '已启用' : '未启用'} · 最近更新 ${esc(p.updated_at || '-')}</span></div>
      <button class="btn primary" id="save-${p.provider}">保存配置</button></div>
      <div id="${cardId}">${fields.map(f => `<div class="field" style="margin-bottom:12px"><label>${esc(f.label)}</label>
        ${f.type === 'textarea' ? `<textarea data-key="${f.key}" rows="${f.rows || 3}" placeholder="${esc(cfg[f.key] ? '已配置（留空则不修改）' : f.placeholder || '')}"></textarea>` : `<input data-key="${f.key}" value="" placeholder="${esc(cfg[f.key] ? '已配置（留空则不修改）' : f.placeholder || '')}">`}
        </div>`).join('')}</div>
      <label style="display:flex;align-items:center;gap:8px;font-size:13px"><input type="checkbox" id="enable-${p.provider}" ${p.enabled ? 'checked' : ''}> 启用该支付渠道</label>
      </div>`;
  });
  c.innerHTML = `<div class="card" style="border-left:3px solid var(--primary)">
    <b>关于真实在线支付</b><p style="color:var(--muted);margin:6px 0 0;font-size:13px">
    回调接口已预留：<span class="mono">/api/pay/wechat/notify</span>、<span class="mono">/api/pay/alipay/notify</span>。
    由于尚未接入商户证书，系统不会接受未验签的回调，避免伪造充值。请填写商户资料并完成验签后再启用；在此之前请使用「手动记账」创建订单。</p></div>${blocks.join('')}`;
  for (const p of d.items) {
    $('save-' + p.provider).onclick = async () => {
      const cfg = {};
      document.querySelectorAll(`#pay-${p.provider} [data-key]`).forEach(el => { if (el.value.trim()) cfg[el.dataset.key] = el.value.trim(); });
      try {
        await api('/pay-configs/' + p.provider, 'PUT', { config: cfg, enabled: $('enable-' + p.provider).checked ? 1 : 0 });
        toast('支付配置已保存'); await render();
      } catch (e) { toast(e.message, true); }
    };
  }
}

async function renderAdmins(c) {
  const d = await api('/admins');
  const rows = table(['账号', '显示名', '角色', '状态', '最后登录', '操作'], d.items, a =>
    `<tr><td class="mono">${esc(a.username)}</td><td>${esc(a.display_name)}</td><td>${a.role === 'superadmin' ? '超级管理员' : '管理员'}</td>
     <td>${statusBadge(a.status)}</td><td>${esc(a.last_login_at || '-')}</td>
     <td><div class="actions"><button class="btn sm" data-edit="${a.id}">编辑</button>${a.username !== 'admin' ? `<button class="btn sm danger" data-del="${a.id}">删除</button>` : ''}</div></td></tr>`,
    '还没有管理员');
  const fields = [
    { key: 'username', label: '登录账号', required: true, disabled: false },
    { key: 'display_name', label: '显示名称' },
    { key: 'password', label: '密码（新增必填，编辑留空不改）', type: 'password' },
    { key: 'role', label: '角色', type: 'select', options: [['admin', '管理员'], ['superadmin', '超级管理员']] },
    { key: 'status', label: '状态', type: 'select', options: [['active', '启用'], ['disabled', '停用']] },
  ];
  c.innerHTML = `<div class="card"><div class="card-head"><h3>管理员账号</h3><button class="btn primary" id="addAdmin">+ 新增管理员</button></div>${rows}</div>`;
  $('addAdmin').onclick = () => openForm('新增管理员', fields, { role: 'admin' }, v => api('/admins', 'POST', v));
  document.querySelectorAll('[data-edit]').forEach(b => b.onclick = () => {
    const a = d.items.find(x => x.id === b.dataset.edit);
    openForm('编辑管理员', fields.map(f => f.key === 'username' ? { ...f, disabled: true } : f), a,
      v => api('/admins/' + a.id, 'PUT', v));
  });
  document.querySelectorAll('[data-del]').forEach(b => b.onclick = () => confirmAction('删除该管理员？', () => api('/admins/' + b.dataset.del, 'DELETE')));
}

// ---------- 启动 ----------
(async function boot() {
  try {
    const d = await api('/me');
    state.me = d.admin;
    $('adminLabel').textContent = `${d.admin.display_name || d.admin.username} · ${d.admin.role === 'superadmin' ? '超级管理员' : '管理员'}`;
    $('appShell').style.display = 'flex';
    buildNav();
    await render();
  } catch (_) { showLogin(); }
})();
