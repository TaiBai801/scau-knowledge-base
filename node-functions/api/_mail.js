// EdgeOne Pages 云函数 — 邮件发送（HTTP 通道）
// 运行时无 npm 依赖，统一走 HTTP 邮件 API。当前支持 Resend（https://resend.com，免费 100 封/天）
// 配置：EdgeOne 环境变量 RESEND_API_KEY（必填）、MAIL_FROM（可选，默认 onboarding@resend.dev）
// 未配置 key 时 sendMail 返回 { ok:false, reason:'mail-not-configured' }，调用方据此降级提示"联系管理员重置"

const RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'onboarding@resend.dev';

export function mailConfigured() {
  return !!process.env.RESEND_API_KEY;
}

export async function sendMail({ to, subject, text, html }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, reason: 'mail-not-configured' };
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { ok: false, reason: 'invalid-to' };
  const from = process.env.MAIL_FROM || DEFAULT_FROM;
  try {
    const res = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: '机电知识库 <' + from + '>',
        to: [to],
        subject,
        text: text || '',
        html: html || undefined,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, reason: 'provider-' + res.status, detail: detail.slice(0, 200) };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'network', detail: String(e && e.message || e).slice(0, 200) };
  }
}
