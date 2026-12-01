// EdgeOne Pages 云函数 — 统一入口（动态路由）
// 路由: /api/[[default]]  →  /api/user、/api/bank、/api/content ...
// 设计动机：EdgeOne 构建器在打包多个各自导出 onRequestPost 的入口文件时会重名崩溃
//（The symbol "onRequestPost" has already been declared）。改为单一入口 + 动态 import 分发，
// 其余 api/*.js 只导出 handle/handleGet，被视为辅助模块不注册路由。
const ROUTES = {
  auth: () => import('./auth.js'),
  bank: () => import('./bank.js'),
  bounty: () => import('./bounty.js'),
  cet: () => import('./cet.js'),
  checkin: () => import('./checkin.js'),
  content: () => import('./content.js'),
  contributors: () => import('./contributors.js'),
  event: () => import('./event.js'),
  leaderboard: () => import('./leaderboard.js'),
  overview: () => import('./overview.js'),
  points: () => import('./points.js'),
  preview: () => import('./preview.js'),
  qa: () => import('./qa.js'),
  schedule: () => import('./schedule.js'),
  stats: () => import('./stats.js'),
  stories: () => import('./stories.js'),
  submissions: () => import('./submissions.js'),
  upload: () => import('./upload.js'),
  user: () => import('./user.js'),
  weekplan: () => import('./weekplan.js'),
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET,POST,OPTIONS',
      'access-control-allow-headers': 'content-type',
    },
  });
}

export async function onRequest(context) {
  const seg = context && context.params ? context.params.default : '';
  const name = Array.isArray(seg) ? seg[0] : String(seg || '');
  const load = ROUTES[name];
  if (!load) return json({ error: 'unknown api: ' + name }, 404);

  const req = context.request;
  const method = String(req.method || 'POST').toUpperCase();
  if (method === 'OPTIONS') return json({ ok: true });
  if (method === 'GET') {
    try {
      const mod = await load();
      if (typeof mod.handleGet === 'function') return await mod.handleGet(req);
      return json({ error: 'method not supported: GET ' + name }, 405);
    } catch (e) {
      return json({ error: e && e.message ? e.message : String(e) }, 500);
    }
  }
  try {
    const mod = await load();
    if (typeof mod.handle === 'function') return await mod.handle(req);
    if (typeof mod.handleGet === 'function') return await mod.handleGet(req);
    return json({ error: 'no handler for ' + name }, 500);
  } catch (e) {
    return json({ error: e && e.message ? e.message : String(e) }, 500);
  }
}
