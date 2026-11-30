<script setup>
// 登录/注册/用户信息卡 — 独立组件，可嵌入任意页面（当前由 Checkin.vue 使用）
// 依赖：./userauth.js（状态管理）
// 事件：authed（登录/注册成功，参数 user）、logged-out（登出完成）
import { ref, computed } from 'vue'
import { userAuth, restoreUser, loginUser, registerUser, logoutUser, sendForgotCode, resetPasswordByCode } from './userauth.js'
import ArBtn from './components/ArBtn.vue'

const emit = defineEmits(['authed', 'logged-out'])

const mode = ref('login') // login | register | forgot
const username = ref('')
const password = ref('')
const password2 = ref('') // 注册模式：二次确认
const displayName = ref('')
const studentId = ref('')
const email = ref('') // 注册/找回密码用
const forgotCode = ref('')
const forgotSent = ref(false)
const forgotHint = ref('')
const codeSending = ref(false)
const submitting = ref(false)
const formError = ref('')

const user = computed(() => userAuth.user)
const ready = computed(() => userAuth.ready)

// 两次输入是否一致（仅在注册模式且第二次输入过内容后才提示，避免一开始就报错）
const mismatch = computed(
  () => mode.value === 'register' && password2.value.length > 0 && password2.value !== password.value
)

// 学号即时校验（选填；填了就校验 9 位数字）
const studentIdError = computed(() => {
  const s = studentId.value.trim()
  if (!s) return ''
  if (!/^\d{9}$/.test(s)) return '学号需为 9 位数字'
  return ''
})

// 静默恢复会话（若宿主页面未调过 restoreUser 也能自愈）
restoreUser()

async function submit() {
  if (submitting.value) return
  formError.value = ''
  const u = username.value.trim()
  const p = password.value
  // ── 忘记密码：凭邮箱验证码重设 ──
  if (mode.value === 'forgot') {
    if (!u || !forgotCode.value.trim()) { formError.value = '请填写用户名和验证码'; return }
    if (p.length < 6) { formError.value = '新密码至少 6 位'; return }
    submitting.value = true
    try {
      await resetPasswordByCode(u, forgotCode.value.trim(), p)
      password.value = ''
      forgotCode.value = ''
      forgotSent.value = false
      forgotHint.value = ''
      mode.value = 'login'
      formError.value = ''
      forgotHint.value = '✓ 密码已重置，请用新密码登录'
    } catch (e) {
      formError.value = e.message || '重置失败'
    } finally {
      submitting.value = false
    }
    return
  }
  if (!u || !p) { formError.value = '请输入账号和密码'; return }
  if (mode.value === 'register') {
    if (p.length < 6) { formError.value = '密码至少 6 位'; return }
    if (password2.value !== p) { formError.value = '两次输入的密码不一致，请重新输入'; return }
  }
  submitting.value = true
  try {
    const user = mode.value === 'login'
      ? await loginUser(u, p)
      : await registerUser(u, p, displayName.value.trim(), studentId.value.trim(), '', email.value.trim())
    password.value = ''
    password2.value = ''
    emit('authed', user)
  } catch (e) {
    formError.value = e.message || '操作失败，请稍后再试'
  } finally {
    submitting.value = false
  }
}

// 忘记密码：发送邮箱验证码
async function sendCode() {
  const u = username.value.trim()
  if (!u) { formError.value = '请先填写用户名'; return }
  codeSending.value = true
  formError.value = ''
  forgotHint.value = ''
  try {
    const d = await sendForgotCode(u)
    forgotSent.value = true
    forgotHint.value = d.sent
      ? ('验证码已发送至 ' + (d.masked || '绑定邮箱') + '，10 分钟内有效')
      : (d.hint || '若该账号已绑定邮箱，验证码会发送到绑定邮箱')
  } catch (e) {
    formError.value = e.message || '发送失败，请稍后再试'
  } finally {
    codeSending.value = false
  }
}

// 切换模式时清掉确认框与错误
function switchMode(m) {
  mode.value = m
  formError.value = ''
  password2.value = ''
  forgotHint.value = ''
}

function doLogout() {
  logoutUser()
  mode.value = 'login'
  formError.value = ''
  emit('logged-out')
}
</script>

<template>
  <div class="au-panel">
    <!-- 已登录：用户信息卡 -->
    <div v-if="user" class="au-user">
      <div class="au-avatar">{{ (user.displayName || user.username).slice(0, 1) }}</div>
      <div class="au-user-info">
        <div class="au-user-name">{{ user.displayName || user.username }}</div>
        <div class="au-user-sub">已登录 · 打卡数据将同步云端</div>
      </div>
      <ArBtn variant="ghost" size="sm" class="au-logout" @click="doLogout">退出登录</ArBtn>
    </div>

    <!-- 未登录：登录/注册表单 -->
    <div v-else class="au-form">
      <div class="au-tabs">
        <button :class="{ active: mode === 'login' }" @click="switchMode('login')">登录</button>
        <button :class="{ active: mode === 'register' }" @click="switchMode('register')">注册</button>
        <button :class="{ active: mode === 'forgot' }" @click="switchMode('forgot')">忘记密码</button>
      </div>

      <div class="au-field">
        <input v-model.trim="username" type="text" :placeholder="mode === 'register' ? '用户名（2-16 位，可用中文）' : '用户名'" maxlength="16" @keyup.enter="submit">
      </div>
      <div v-if="mode === 'forgot'" class="au-field" style="display:flex;gap:8px;align-items:center">
        <input v-model.trim="forgotCode" type="text" placeholder="6 位邮箱验证码" maxlength="6" inputmode="numeric" style="flex:1" @keyup.enter="submit">
        <ArBtn variant="ghost" size="sm" :loading="codeSending" @click="sendCode">{{ forgotSent ? '重发' : '发送验证码' }}</ArBtn>
      </div>
      <div v-if="mode === 'forgot' && forgotHint" class="au-hint" style="margin:-4px 0 10px">{{ forgotHint }}</div>
      <div v-if="mode === 'register'" class="au-field">
        <input v-model.trim="displayName" type="text" placeholder="昵称（选填，默认用用户名）" maxlength="24">
      </div>
      <div v-if="mode === 'register'" class="au-field">
        <input
          v-model.trim="studentId"
          type="text"
          inputmode="numeric"
          placeholder="学号（选填，9 位数字；参加四六级活动必填）"
          maxlength="9"
          :class="{ 'au-bad': studentIdError }"
        >
        <div v-if="studentIdError" class="au-hint au-hint-bad">{{ studentIdError }}</div>
      </div>
      <div v-if="mode === 'register'" class="au-field">
        <input v-model.trim="email" type="email" placeholder="邮箱（选填，忘记密码时用于找回）" maxlength="80">
      </div>
      <div class="au-field">
        <input v-model="password" type="password" :placeholder="mode === 'register' ? '设置密码（至少 6 位）' : (mode === 'forgot' ? '设置新密码（至少 6 位）' : '密码')" maxlength="64" @keyup.enter="submit">
      </div>
      <div v-if="mode === 'register'" class="au-field">
        <input
          v-model="password2"
          type="password"
          placeholder="再输一遍密码"
          maxlength="64"
          :class="{ 'au-bad': mismatch }"
          @keyup.enter="submit"
        >
        <div v-if="mismatch" class="au-hint au-hint-bad">两次输入的密码不一致</div>
        <div v-else-if="password2.length > 0 && password2 === password" class="au-hint au-hint-ok">两次输入一致</div>
      </div>

      <div v-if="formError" class="au-error">{{ formError }}</div>

      <ArBtn variant="primary" size="md" class="au-submit" style="width:100%" :loading="submitting" :disabled="!ready" @click="submit">
        {{ mode === 'login' ? '登录' : mode === 'register' ? '注册并登录' : '重置密码' }}
      </ArBtn>
      <div class="au-tip">密码经 scrypt 加盐哈希后存储，平台不保存明文。</div>
      <div v-if="mode === 'forgot'" class="au-tip">收不到验证码？可在登录后请管理员在后台直接重置密码。</div>
    </div>
  </div>
</template>

<style scoped>
.au-panel {
  background: var(--bg-card); border: 1px solid var(--line); border-radius: 12px;
  padding: 16px 20px; box-shadow: var(--shadow-card);
}

/* 已登录 */
.au-user { display: flex; align-items: center; gap: 14px; }
.au-avatar {
  width: 44px; height: 44px; border-radius: 50%; flex-shrink: 0;
  background: var(--brand-pale); color: var(--brand);
  font-size: 1.1rem; font-weight: 700;
  display: flex; align-items: center; justify-content: center;
}
.au-user-info { flex: 1; min-width: 0; }
.au-user-name { font-size: 1rem; font-weight: 700; color: var(--text-heading); }
.au-user-sub { font-size: 0.78rem; color: var(--text-muted); margin-top: 2px; }

/* 未登录表单 */
.au-tabs { display: flex; gap: 8px; margin-bottom: 14px; }
.au-tabs button {
  flex: 1; padding: 8px 0; border-radius: 8px; border: 1px solid var(--line);
  background: var(--bg-warm); color: var(--text-muted);
  font-size: 0.88rem; cursor: pointer; font-family: inherit; transition: all 0.15s;
}
.au-tabs button.active {
  border-color: var(--brand); color: var(--brand); background: var(--brand-pale); font-weight: 600;
}
.au-field { margin-bottom: 10px; }
.au-field input {
  width: 100%; padding: 10px 14px; border: 1px solid var(--line); border-radius: 8px;
  font-size: 0.92rem; font-family: inherit; background: var(--bg-warm); color: var(--text-heading);
  box-sizing: border-box;
}
.au-field input:focus { outline: 2px solid var(--brand); border-color: var(--brand); }
.au-error {
  color: var(--color-danger); font-size: 0.83rem; margin-bottom: 10px;
  background: var(--color-danger-pale); border: 1px solid #fecaca; border-radius: 8px; padding: 8px 12px;
}
/* 二次确认的即时反馈 */
.au-field input.au-bad { border-color: var(--color-danger); background: var(--color-danger-pale); }
.au-hint { font-size: 0.75rem; margin-top: 4px; }
.au-hint-bad { color: var(--color-danger); }
.au-hint-ok { color: var(--color-success); }
.au-tip { font-size: 0.75rem; color: var(--text-muted); text-align: center; margin-top: 10px; }

@media (max-width: 600px) {
  .au-panel { padding: 14px 16px; }
}
</style>
