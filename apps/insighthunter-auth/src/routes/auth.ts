import { Hono } from 'hono';
import type { Context } from 'hono';
import { setCookie, getCookie, deleteCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Env, SessionPayload } from '../env.js';
import { signJwt, verifyJwt, generateRefreshToken, hashToken, hashPassword, verifyPassword } from '../lib/jwt.js';

type Ctx = Context<{ Bindings: Env }>;

const REFRESH_COOKIE = 'ih_refresh';
const ACCESS_COOKIE = 'ih_session';
const COOKIE_DOMAIN = '.insighthunter.dev';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(10).max(128),
  organizationName: z.string().min(2).max(120),
  tier: z.enum(['startup', 'standard', 'pro']).default('startup'),
});
const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });

async function hashIp(request: Request): Promise<string> {
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function logAuditEvent(
  env: Env,
  f: { tenantId?: string; userId?: string; eventType: string; outcome: 'success' | 'failure'; ipHash: string; userAgent: string; details?: unknown },
) {
  await env.AUTH_DB.prepare(
    `INSERT INTO auth_audit_log (tenant_id, user_id, event_type, outcome, ip_hash, user_agent, details_json) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(f.tenantId ?? null, f.userId ?? null, f.eventType, f.outcome, f.ipHash, f.userAgent, f.details ? JSON.stringify(f.details) : null)
    .run();
}

function cookieDomain(c: Ctx): string | undefined {
  return new URL(c.req.url).hostname.endsWith('insighthunter.dev') ? COOKIE_DOMAIN : undefined;
}

async function issueSession(c: Ctx, payload: Omit<SessionPayload, 'iat' | 'exp'>) {
  const env = c.env;
  const now = Math.floor(Date.now() / 1000);
  const accessTtl = parseInt(env.ACCESS_TOKEN_TTL_SECONDS, 10);
  const refreshTtl = parseInt(env.REFRESH_TOKEN_TTL_SECONDS, 10);
  const sessionPayload: SessionPayload = { ...payload, iat: now, exp: now + accessTtl };
  const accessToken = await signJwt(sessionPayload, env.JWT_SECRET);
  await env.SESSION_KV.put(`session:${payload.sub}`, JSON.stringify(sessionPayload), { expirationTtl: accessTtl });

  const refreshToken = generateRefreshToken();
  await env.AUTH_DB.prepare(
    `INSERT INTO refresh_tokens (id, user_id, tenant_id, token_hash, expires_at) VALUES (?, ?, ?, ?, datetime('now', '+' || ? || ' seconds'))`,
  )
    .bind(crypto.randomUUID(), payload.sub, payload.tenantId, await hashToken(refreshToken), refreshTtl)
    .run();

  const domain = cookieDomain(c);
  setCookie(c, REFRESH_COOKIE, refreshToken, { httpOnly: true, secure: true, sameSite: 'Strict', path: '/api/auth', maxAge: refreshTtl });
  setCookie(c, ACCESS_COOKIE, accessToken, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: accessTtl, ...(domain ? { domain } : {}) });
  return { accessToken };
}

export interface VerifiedSession {
  valid: true;
  authenticated: true;
  userId: string;
  tenantId: string;
  role: string;
  tier: string;
  email: string;
  name: string;
  orgName: string;
  tenantStatus: string;
}

export async function resolveSession(c: Ctx, tokenOverride?: string): Promise<VerifiedSession | null> {
  const authHeader = c.req.header('Authorization');
  const token = tokenOverride ?? (authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : getCookie(c, ACCESS_COOKIE));
  if (!token) return null;
  const payload = await verifyJwt(token, c.env.JWT_SECRET);
  if (!payload) return null;
  if (!(await c.env.SESSION_KV.get(`session:${payload.sub}`))) return null;

  const row = await c.env.AUTH_DB.prepare(
    `SELECT u.email, u.status AS user_status, t.organization_name, t.status AS tenant_status, t.provisioning_error
     FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = ? AND t.id = ?`,
  )
    .bind(payload.sub, payload.tenantId)
    .first<{ email: string; user_status: string; organization_name: string; tenant_status: string; provisioning_error: string | null }>();
  if (!row || row.user_status === 'disabled') return null;

  // A failed provisioning run keeps status 'provisioning' (CHECK constraint) and sets provisioning_error.
  // Only the word 'failed' is exposed; the error text stays internal.
  const tenantStatus = row.tenant_status === 'provisioning' && row.provisioning_error ? 'failed' : row.tenant_status;

  return {
    valid: true,
    authenticated: true,
    userId: payload.sub,
    tenantId: payload.tenantId,
    role: payload.role,
    tier: payload.tier,
    email: row.email,
    name: row.email,
    orgName: row.organization_name,
    tenantStatus,
  };
}

const auth = new Hono<{ Bindings: Env }>();

auth.post('/register', async (c) => {
  const body = registerSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return c.json({ error: 'invalid_input', details: body.error.flatten() }, 400);
  const email = body.data.email.trim().toLowerCase();
  const { password, organizationName, tier } = body.data;
  const ipHash = await hashIp(c.req.raw);
  const userAgent = c.req.header('User-Agent') ?? 'unknown';

  const existing = await c.env.AUTH_DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (existing) {
    await logAuditEvent(c.env, { eventType: 'register', outcome: 'failure', ipHash, userAgent, details: { reason: 'email_exists' } });
    return c.json({ error: 'email_already_registered' }, 409);
  }

  const tenantId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(password);

  await c.env.AUTH_DB.batch([
    c.env.AUTH_DB.prepare('INSERT INTO tenants (id, organization_name, tier, status) VALUES (?, ?, ?, ?)').bind(tenantId, organizationName, tier, 'provisioning'),
    c.env.AUTH_DB.prepare(`INSERT INTO users (id, tenant_id, email, password_hash, role) VALUES (?, ?, ?, ?, 'owner')`).bind(userId, tenantId, email, passwordHash),
    c.env.AUTH_DB.prepare('INSERT INTO provisioning_jobs (id, tenant_id, status) VALUES (?, ?, ?)').bind(crypto.randomUUID(), tenantId, 'queued'),
  ]);

  await c.env.PROVISIONING_QUEUE.send({ tenantId, userId, organizationName, tier });
  const { accessToken } = await issueSession(c, { sub: userId, tenantId, role: 'owner', tier });
  await logAuditEvent(c.env, { tenantId, userId, eventType: 'register', outcome: 'success', ipHash, userAgent });

  return c.json({ accessToken, tenantId, userId, tier, provisioning: true }, 201);
});

auth.post('/login', async (c) => {
  const body = loginSchema.safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return c.json({ error: 'invalid_input' }, 400);
  const email = body.data.email.trim().toLowerCase();
  const { password } = body.data;
  const ipHash = await hashIp(c.req.raw);
  const userAgent = c.req.header('User-Agent') ?? 'unknown';

  const limiter = c.env.RATE_LIMITER.get(c.env.RATE_LIMITER.idFromName(`login:${ipHash}`));
  if ((await limiter.fetch('https://internal/check')).status === 429) {
    return c.json({ error: 'too_many_attempts' }, 429);
  }

  const user = await c.env.AUTH_DB.prepare(
    `SELECT u.id, u.tenant_id, u.password_hash, u.role, u.status, t.tier FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.email = ?`,
  )
    .bind(email)
    .first<{ id: string; tenant_id: string; password_hash: string | null; role: SessionPayload['role']; status: string; tier: SessionPayload['tier'] }>();

  if (!user || !user.password_hash || !(await verifyPassword(password, user.password_hash))) {
    await limiter.fetch('https://internal/record-failure', { method: 'POST' });
    await logAuditEvent(c.env, { userId: user?.id, eventType: 'login', outcome: 'failure', ipHash, userAgent });
    return c.json({ error: 'invalid_credentials' }, 401);
  }
  if (user.status === 'disabled') return c.json({ error: 'account_disabled' }, 403);

  const { accessToken } = await issueSession(c, { sub: user.id, tenantId: user.tenant_id, role: user.role, tier: user.tier });
  await c.env.AUTH_DB.prepare("UPDATE users SET last_login_at = datetime('now'), failed_login_count = 0 WHERE id = ?").bind(user.id).run();
  await logAuditEvent(c.env, { tenantId: user.tenant_id, userId: user.id, eventType: 'login', outcome: 'success', ipHash, userAgent });

  return c.json({ accessToken, tenantId: user.tenant_id, userId: user.id, role: user.role, tier: user.tier });
});

auth.post('/refresh', async (c) => {
  const refreshToken = getCookie(c, REFRESH_COOKIE);
  if (!refreshToken) return c.json({ error: 'no_refresh_token' }, 401);
  const record = await c.env.AUTH_DB.prepare(
    `SELECT rt.id, rt.user_id, rt.tenant_id, rt.revoked_at, rt.expires_at, u.role, u.status, t.tier
     FROM refresh_tokens rt JOIN users u ON u.id = rt.user_id JOIN tenants t ON t.id = rt.tenant_id WHERE rt.token_hash = ?`,
  )
    .bind(await hashToken(refreshToken))
    .first<{ id: string; user_id: string; tenant_id: string; revoked_at: string | null; expires_at: string; role: SessionPayload['role']; status: string; tier: SessionPayload['tier'] }>();

  if (!record || record.revoked_at || record.status === 'disabled' || new Date(record.expires_at.replace(' ', 'T') + (record.expires_at.includes('Z') ? '' : 'Z')) < new Date()) {
    deleteCookie(c, REFRESH_COOKIE, { path: '/api/auth' });
    return c.json({ error: 'invalid_refresh_token' }, 401);
  }

  await c.env.AUTH_DB.prepare("UPDATE refresh_tokens SET revoked_at = datetime('now') WHERE id = ?").bind(record.id).run();
  const { accessToken } = await issueSession(c, { sub: record.user_id, tenantId: record.tenant_id, role: record.role, tier: record.tier });
  return c.json({ accessToken });
});

auth.post('/logout', async (c) => {
  const refreshToken = getCookie(c, REFRESH_COOKIE);
  if (refreshToken) {
    await c.env.AUTH_DB.prepare("UPDATE refresh_tokens SET revoked_at = datetime('now') WHERE token_hash = ?").bind(await hashToken(refreshToken)).run();
  }
  const session = await resolveSession(c);
  if (session) await c.env.SESSION_KV.delete(`session:${session.userId}`);
  const domain = cookieDomain(c);
  deleteCookie(c, REFRESH_COOKIE, { path: '/api/auth' });
  deleteCookie(c, ACCESS_COOKIE, { path: '/', ...(domain ? { domain } : {}) });
  return c.json({ success: true });
});

auth.post('/verify', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { token?: string } | null;
  const session = await resolveSession(c, body?.token);
  return session ? c.json(session) : c.json({ valid: false, authenticated: false }, 401);
});

auth.get('/session', async (c) => {
  const session = await resolveSession(c);
  return session ? c.json(session) : c.json({ valid: false, authenticated: false }, 401);
});

export default auth;
