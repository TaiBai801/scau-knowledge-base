// EdgeOne Pages 云函数 — 学生用户账号（注册 / 登录 / 登出 / 校验）
// 路由: /api/user
// 账号存 COS data/users.json（与管理员 data/admins.json 完全分库）
// 密码：scrypt + 随机盐（复用 _auth.js）；会话：学生 realm HMAC token（见 _userauth.js）
//
// 接口契约：
//   POST { action: 'register', username, password, displayName? }
//        → 200 { ok, token, user:{ username, displayName, createdAt } }
//        → 400 { error } 参数不合法 / 409 { error } 用户名已存在 / 429 { error } 请求过于频繁
//   POST { action: 'login', username, password }
//        → 200 { ok, token, user:{ username, displayName, createdAt } }
//        → 401 { error: '账号或密码错误' }（不区分「用户不存在」与「密码错误」，防枚举）
//   POST { action: 'logout' }        → 200 { ok: true }（无状态 token，客户端清除本地令牌即完成登出）
//   POST { action: 'verify', token } → 200 { valid: true, username, displayName } / 401 { error }
import { readJsonWithEtagSigned, writeJsonIfMatch, hasSecret } from './_cos.js';
import { hashPassword, verifyPassword, signUserToken, verifyUserToken, rateLimit, json, parseBody, validateStudentId } from './_userauth.js';
import { auditLog, verifyToken } from './_auth.js';

const USER_KEY = 'data/users.json';
const DATA_KEY = 'data/users-data.json'; // 学生个人数据同步（按用户隔离，private）
const NAME_RE = /^[\u4e00-\u9fa5a-zA-Z0-9_-]{2,16}$/; // 2-16 位：中文/字母/数字/下划线/连字符
const NAME_MAX = 24;

// 对外脱敏：绝不返回 salt/hash
function publicUser(u) {
  return {
    username: u.username,
    displayName: u.displayName || u.username,
    studentId: u.studentId || '',
    realName: u.realName || '',
    createdAt: u.createdAt,
  };
}

// 读 users.json 并归一化结构（兼容旧数据：无 studentIdIndex 时补齐）
function normalizeUsersState(raw) {
  const s = (raw && typeof raw === 'object') ? raw : {};
  if (!s.users || typeof s.users !== 'object') s.users = {};
  if (!s.studentIdIndex || typeof s.studentIdIndex !== 'object') s.studentIdIndex = {};
  return s;
}

export async function handle(request) {
  if (!hasSecret()) return json({ error: 'COS 密钥未配置' }, 500);
  const body = await parseBody(request);
  if (!body) return json({ error: '请求体不是合法 JSON' }, 400);

  // 客户端 IP（EdgeOne 代理链下取首段；取不到用固定串兜底）
  const ip = (request.headers.get('x-forwarded-for') || '0.0.0.0').split(',')[0].trim();

  try {
    const action = body.action;

    // ── 注册 ──
    if (action === 'register') {
      if (!rateLimit('register:' + ip, 10, 60_000)) return json({ error: '注册请求过于频繁，请稍后再试' }, 429);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      const displayName = String(body.displayName || '').trim() || username;
      const studentId = String(body.studentId || '').trim();
      const realName = String(body.realName || '').trim().slice(0, NAME_MAX);
      if (!NAME_RE.test(username)) return json({ error: '用户名需 2-16 位，可用中文、字母、数字、下划线或连字符' }, 400);
      if (password.length < 6 || password.length > 64) return json({ error: '密码长度需 6-64 位' }, 400);
      if (displayName.length > NAME_MAX) return json({ error: '昵称过长（≤24 字）' }, 400);
      // 学号选填：填了就校验
      if (studentId) {
        const sidErr = validateStudentId(studentId);
        if (sidErr) return json({ error: sidErr }, 400);
      }

      const { data, etag } = await readJsonWithEtagSigned(USER_KEY);
      const state = normalizeUsersState(data);
      if (state.users[username]) return json({ error: '用户名已被注册' }, 409);
      if (studentId && state.studentIdIndex[studentId]) return json({ error: '该学号已被其他账号绑定' }, 409);

      const { salt, hash } = hashPassword(password);
      const now = Date.now();
      const u = { username, displayName, salt, hash, createdAt: now, lastLoginAt: now };
      if (studentId) { u.studentId = studentId; u.realName = realName; u.boundAt = now; state.studentIdIndex[studentId] = username; }
      state.users[username] = u;
      const r = await writeJsonIfMatch(USER_KEY, state, etag, 'private');
      if (!r.ok) {
        // 并发冲突：重读一次再试（仅重试 1 次）
        const { data: d2, etag: e2 } = await readJsonWithEtagSigned(USER_KEY);
        const s2 = normalizeUsersState(d2);
        if (s2.users[username]) return json({ error: '用户名已被注册' }, 409);
        if (studentId && s2.studentIdIndex[studentId]) return json({ error: '该学号已被其他账号绑定' }, 409);
        s2.users[username] = u;
        if (studentId) s2.studentIdIndex[studentId] = username;
        const r2 = await writeJsonIfMatch(USER_KEY, s2, e2, 'private');
        if (!r2.ok) return json({ error: '写入冲突，请重试', status: r2.status }, 409);
      }
      await auditLog(username, 0, 'register', studentId ? '学生账号注册（含学号绑定）' : '学生账号注册');
      return json({ ok: true, token: signUserToken(username), user: publicUser(u) });
    }

    // ── 登录 ──
    if (action === 'login') {
      if (!rateLimit('login:' + ip, 10, 60_000)) return json({ error: '登录请求过于频繁，请稍后再试' }, 429);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!username || !password) return json({ error: '请输入账号和密码' }, 400);
      const data = await readJsonWithEtagSigned(USER_KEY);
      const u = (data.data || { users: {} }).users[username];
      if (!u || !verifyPassword(password, u.salt, u.hash)) {
        return json({ error: '账号或密码错误' }, 401);
      }
      // best-effort 更新最近登录时间（失败不影响登录）
      try {
        const state = data.data;
        state.users[username].lastLoginAt = Date.now();
        await writeJsonIfMatch(USER_KEY, state, data.etag, 'private');
      } catch (e) { /* 忽略 */ }
      await auditLog(username, 0, 'login', '学生登录');
      return json({ ok: true, token: signUserToken(username), user: publicUser(u) });
    }

    // ── 登出（无状态 token：客户端清除本地令牌即完成；保留 action 使契约完整）──
    if (action === 'logout') {
      return json({ ok: true });
    }

    // ── 校验 token（页面加载时恢复会话用）──
    if (action === 'verify') {
      const who = verifyUserToken(String(body.token || ''));
      if (!who) return json({ error: '未登录或登录已过期' }, 401);
      const data = await readJsonWithEtagSigned(USER_KEY);
      const u = (data.data || { users: {} }).users[who.username];
      if (!u) return json({ error: '账号不存在' }, 401); // 注册后又被清理的极端情况
      return json({ valid: true, user: publicUser(u) });
    }

    // ── 绑定 / 补绑学号（四六级活动：进入练习前要求绑定）──
    if (action === 'bindStudentId') {
      const who = verifyUserToken(String(body.token || ''));
      if (!who) return json({ error: '未登录或登录已过期' }, 401);
      const studentId = String(body.studentId || '').trim();
      const realName = String(body.realName || '').trim().slice(0, NAME_MAX);
      const sidErr = validateStudentId(studentId);
      if (sidErr) return json({ error: sidErr }, 400);

      for (let i = 0; i < 4; i++) {
        const { data, etag } = await readJsonWithEtagSigned(USER_KEY);
        const state = normalizeUsersState(data);
        const u = state.users[who.username];
        if (!u) return json({ error: '账号不存在' }, 401);
        // 幂等：已是同一学号
        if (u.studentId === studentId) return json({ ok: true, user: publicUser(u), unchanged: true });
        // 学号被他人占用（不泄露占用者身份）
        const owner = state.studentIdIndex[studentId];
        if (owner && owner !== who.username) return json({ error: '该学号已被其他账号绑定' }, 409);
        // 改绑：释放旧学号索引
        const oldId = u.studentId || '';
        if (oldId && state.studentIdIndex[oldId] === who.username) delete state.studentIdIndex[oldId];
        u.studentId = studentId;
        u.realName = realName || u.realName || '';
        u.boundAt = Date.now();
        if (!Array.isArray(u.bindHistory)) u.bindHistory = [];
        if (oldId && oldId !== studentId) u.bindHistory.push({ from: oldId, to: studentId, at: Date.now() });
        if (u.bindHistory.length > 3) u.bindHistory = u.bindHistory.slice(-3);
        state.studentIdIndex[studentId] = who.username;
        const r = await writeJsonIfMatch(USER_KEY, state, etag, 'private');
        if (r.ok) {
          await auditLog(who.username, 0, 'bindStudentId', oldId ? ('改绑学号 ' + oldId + '→' + studentId) : ('绑定学号 ' + studentId));
          return json({ ok: true, user: publicUser(u) });
        }
        if (r.status !== 412) return json({ error: '写入失败 ' + r.status }, 502);
      }
      return json({ error: '写入冲突（并发操作），请重试', conflict: true }, 409);
    }

    // ── 学生个人数据同步（kv，按用户隔离）────────────────────
    // 存储：data/users-data.json，结构 { users: { [username]: { [key]: { value, updatedAt } } } }
    // private ACL + ETag 乐观锁；v1 只放「我的本学期」课表（key=term），后续按需扩 key。
    if (action === 'dataPut') {
      const who = verifyUserToken(String(body.token || ''));
      if (!who) return json({ error: '未登录或登录已过期' }, 401);
      const key = String(body.key || '').trim();
      if (!/^[a-z][a-z0-9_]{0,23}$/.test(key)) return json({ error: 'key 非法' }, 400);
      const value = body.value;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return json({ error: 'value 必须是对象' }, 400);
      }
      // 单 key 体积护栏，防止把这里当免费数据库刷
      if (JSON.stringify(value).length > 32 * 1024) return json({ error: '数据过大' }, 400);

      for (let i = 0; i < 4; i++) {
        const { data, etag } = await readJsonWithEtagSigned(DATA_KEY);
        const state = data && data.users ? data : { users: {} };
        state.users[who.username] = state.users[who.username] || {};
        state.users[who.username][key] = { value, updatedAt: Date.now() };
        const wr = await writeJsonIfMatch(DATA_KEY, state, etag, 'private');
        if (wr.ok) {
          return json({ ok: true, updatedAt: state.users[who.username][key].updatedAt });
        }
      }
      return json({ error: '并发冲突，请重试' }, 409);
    }

    if (action === 'dataGet') {
      const who = verifyUserToken(String(body.token || ''));
      if (!who) return json({ error: '未登录或登录已过期' }, 401);
      const key = String(body.key || '').trim();
      if (!/^[a-z][a-z0-9_]{0,23}$/.test(key)) return json({ error: 'key 非法' }, 400);
      const data = await readJsonWithEtagSigned(DATA_KEY);
      const rec = ((data.data || {}).users || {})[who.username];
      const item = rec && rec[key];
      if (!item) return json({ ok: true, found: false });
      return json({ ok: true, found: true, value: item.value, updatedAt: item.updatedAt });
    }

    // ── 管理端：用户搜索 / 列表（管理员与二级管理员均可，只读脱敏）──
    if (action === 'adminListUsers') {
      const who = verifyToken(String(body.token || ''));
      if (!who || Number(who.role) < 1) return json({ error: '权限不足' }, 403);
      if (!rateLimit('adminList:' + ip, 30, 60_000)) return json({ error: '请求过于频繁，请稍后再试' }, 429);
      const kw = String(body.keyword || '').trim().toLowerCase();
      const data = await readJsonWithEtagSigned(USER_KEY);
      const state = normalizeUsersState(data.data);
      const all = Object.values(state.users);
      const hit = (u) => !kw || [u.username, u.displayName, u.realName, u.studentId]
        .some((x) => String(x || '').toLowerCase().includes(kw));
      const matched = all.filter(hit);
      const list = matched.slice(0, 100).map((u) => ({
        ...publicUser(u),
        lastLoginAt: u.lastLoginAt || 0,
        pwdResetAt: u.pwdResetAt || 0,
        pwdResetBy: u.pwdResetBy || '',
      }));
      return json({ ok: true, total: all.length, matched: matched.length, list });
    }

    // ── 管理端：重置学生密码（问不到本人时由管理员设临时密码）──
    if (action === 'adminResetPassword') {
      const who = verifyToken(String(body.token || ''));
      if (!who || Number(who.role) < 1) return json({ error: '权限不足' }, 403);
      const target = String(body.username || '').trim();
      const password = String(body.password || '');
      if (!target) return json({ error: '缺用户名' }, 400);
      if (password.length < 6 || password.length > 64) return json({ error: '临时密码长度需 6-64 位' }, 400);
      for (let i = 0; i < 4; i++) {
        const { data, etag } = await readJsonWithEtagSigned(USER_KEY);
        const state = normalizeUsersState(data);
        const u = state.users[target];
        if (!u) return json({ error: '用户不存在' }, 404);
        const { salt, hash } = hashPassword(password);
        u.salt = salt;
        u.hash = hash;
        u.pwdResetAt = Date.now();
        u.pwdResetBy = who.username;
        const wr = await writeJsonIfMatch(USER_KEY, state, etag, 'private');
        if (wr.ok) {
          await auditLog(who.username, Number(who.role), 'user:resetPwd', target);
          return json({ ok: true, username: target });
        }
      }
      return json({ error: '并发冲突，请重试' }, 409);
    }

    // ── 学生自助修改密码（登录态 + 校验原密码）──
    if (action === 'changePassword') {
      const who = verifyUserToken(String(body.token || ''));
      if (!who) return json({ error: '未登录或登录已过期' }, 401);
      if (!rateLimit('chpwd:' + ip, 10, 60_000)) return json({ error: '请求过于频繁，请稍后再试' }, 429);
      const oldPassword = String(body.oldPassword || '');
      const newPassword = String(body.newPassword || '');
      if (!oldPassword) return json({ error: '请输入原密码' }, 400);
      if (newPassword.length < 6 || newPassword.length > 64) return json({ error: '新密码长度需 6-64 位' }, 400);
      if (newPassword === oldPassword) return json({ error: '新密码不能与原密码相同' }, 400);
      for (let i = 0; i < 4; i++) {
        const { data, etag } = await readJsonWithEtagSigned(USER_KEY);
        const state = normalizeUsersState(data);
        const u = state.users[who.username];
        if (!u) return json({ error: '账号不存在' }, 401);
        if (!verifyPassword(oldPassword, u.salt, u.hash)) return json({ error: '原密码不正确' }, 401);
        const { salt, hash } = hashPassword(newPassword);
        u.salt = salt;
        u.hash = hash;
        u.pwdChangedAt = Date.now();
        const wr = await writeJsonIfMatch(USER_KEY, state, etag, 'private');
        if (wr.ok) {
          await auditLog(who.username, 0, 'user:changePwd', '学生自助修改密码');
          return json({ ok: true });
        }
      }
      return json({ error: '并发冲突，请重试' }, 409);
    }

    // ── 刷题营访问门禁：校验密码（初始为账户绑定学号）──
    if (action === 'verifyQuizAccess') {
      const who = verifyUserToken(String(body.token || ''));
      if (!who) return json({ error: '请先登录主站学生账号' }, 401);
      if (!rateLimit('quizpwd:' + ip, 10, 60_000)) return json({ error: '尝试过于频繁，请 1 分钟后再试' }, 429);
      const pwd = String(body.password || '').trim();
      const { data } = await readJsonWithEtagSigned(USER_KEY);
      const state = normalizeUsersState(data);
      const u = state.users[who.username];
      if (!u) return json({ error: '账号不存在' }, 401);
      const sid = String(u.studentId || '').trim();
      if (!sid) return json({ error: '你的账号尚未绑定学号，请先在主站绑定学号' }, 400);
      if (pwd !== sid) return json({ error: '密码不正确（初始密码为你的绑定学号）' }, 401);
      await auditLog(who.username, 0, 'user:quizAccess', '刷题营门禁验证通过');
      return json({ ok: true, username: who.username });
    }

    // ── 刷题营 AI 深度解析：读取已生成缓存（登录学生共享）──
    if (action === 'getQuizNotes') {
      const who = verifyUserToken(String(body.token || ''));
      if (!who) return json({ error: '未登录' }, 401);
      const { data } = await readJsonWithEtagSigned('data/quiz-ai-notes.json');
      return json({ ok: true, notes: (data && typeof data === 'object') ? data : {} });
    }

    // ── 刷题营 AI 深度解析：生成（有缓存直接返回，无则调 AI 生成并缓存）──
    if (action === 'genQuizNote') {
      const who = verifyUserToken(String(body.token || ''));
      if (!who) return json({ error: '未登录' }, 401);
      if (!rateLimit('ainote:' + who.username, 20, 60_000)) return json({ error: '生成太频繁，请稍后再试' }, 429);
      const qid = String(body.qid || '').trim().slice(0, 60);
      const q = body.question || {};
      if (!qid || !String(q.stem || '').trim()) return json({ error: '缺题目信息' }, 400);
      const KEY = 'data/quiz-ai-notes.json';
      const { data } = await readJsonWithEtagSigned(KEY);
      const cache = (data && typeof data === 'object') ? data : {};
      if (cache[qid] && cache[qid].text) {
        return json({ ok: true, text: cache[qid].text, cached: true });
      }
      const apiKey = process.env.AI_API_KEY || process.env.DEEPSEEK_API_KEY || '';
      if (!apiKey) {
        return json({ error: 'AI 接口未配置（需在 EdgeOne 环境变量添加 AI_API_KEY）' }, 503);
      }
      const baseUrl = String(process.env.AI_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/+$/, '');
      const model = String(process.env.AI_MODEL || 'deepseek-chat');
      const optsTxt = Array.isArray(q.options) ? q.options.map((o, i) => {
        if (typeof o === 'string') return o;
        return (o.key || String.fromCharCode(65 + i)) + '. ' + (o.text || '');
      }).join('\n') : '（判断/填空/简答题，无固定选项）';
      const ansTxt = Array.isArray(q.answer) ? q.answer.join('、') : String(q.answer ?? '');
      const prompt = [
        '你是《' + String(q.course || '专业课') + '》课程的资深任课老师。请为下面这道题写一份高质量、具体、通俗的深度解析（220～380字），学生正在备考期末。',
        '要求：',
        '1. 开头一句话给出结论与核心考点（不要只说"本题考查XX"）；',
        '2. 结合选项逐项或逐要点解释：正确项为什么正确（原理/公式推导/依据），每个干扰项错在哪里、混淆了什么概念；若是填空/简答题，给出关键推导步骤或踩分要点；',
        '3. 最后一句给出这道题最容易踩的坑或记忆技巧；',
        '4. 严禁使用"注意区分相近概念""注意细节"这类空话套话，直接讲实质知识。公式用 $...$ 包裹。',
        '【题干】' + String(q.stem || '').slice(0, 1500),
        '【选项】' + optsTxt.slice(0, 1500),
        '【正确答案】' + ansTxt.slice(0, 300),
        q.analysis ? ('【原简析】' + String(q.analysis).slice(0, 400)) : '',
      ].filter(Boolean).join('\n');
      try {
        const r = await fetch(baseUrl + '/chat/completions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
          body: JSON.stringify({
            model,
            temperature: 0.3,
            messages: [
              { role: 'system', content: '你是耐心细致的高校专业课老师，讲解清晰具体，拒绝空话套话。' },
              { role: 'user', content: prompt },
            ],
          }),
        });
        if (!r.ok) {
          const t = await r.text().catch(() => '');
          return json({ error: 'AI 服务返回错误（HTTP ' + r.status + '）' }, 502);
        }
        const j = await r.json();
        const text = j && j.choices && j.choices[0] && j.choices[0].message ? String(j.choices[0].message.content || '').trim() : '';
        if (!text) return json({ error: 'AI 返回内容为空，请重试' }, 502);
        // 写缓存（ETag 重试）
        for (let i = 0; i < 4; i++) {
          const cur = await readJsonWithEtagSigned(KEY);
          const st = (cur.data && typeof cur.data === 'object') ? cur.data : {};
          st[qid] = { text, updatedAt: Date.now(), by: who.username };
          const wr = await writeJsonIfMatch(KEY, st, cur.etag, 'private');
          if (wr.ok) break;
        }
        await auditLog(who.username, 0, 'user:aiNote', qid);
        return json({ ok: true, text, cached: false });
      } catch (e) {
        return json({ error: 'AI 请求失败：' + (e && e.message ? e.message : String(e)) }, 502);
      }
    }

    return json({ error: 'unknown action: ' + action }, 400);
  } catch (e) {
    return json({ error: e.message || String(e) }, 500);
  }
}
