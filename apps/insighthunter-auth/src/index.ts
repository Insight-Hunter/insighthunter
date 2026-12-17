import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { Env, ProvisioningMessage } from './env.js';
import authRoutes, { resolveSession } from './routes/auth.js';
import { handleProvisioningBatch } from './queue/provisioning-consumer.js';

export { RateLimiter } from './lib/rate-limiter.js';
export { UserVault, TenantVault } from './vault.js';
export { TenantProvisioningWorkflow } from './workflows/tenant-provisioning.js';

const app = new Hono<{ Bindings: Env }>();

app.use('*', secureHeaders());

app.use('/api/*', async (c, next) => {
  const allowedOrigins = [c.env.MARKETING_ORIGIN, c.env.APP_ORIGIN];
  return cors({
    origin: (origin) => (allowedOrigins.includes(origin) ? origin : allowedOrigins[0]),
    credentials: true,
    allowHeaders: ['Content-Type', 'Authorization'],
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    maxAge: 600,
  })(c, next);
});

app.get('/healthz', (c) => c.json({ status: 'ok', ts: Date.now() }));

// Used by sibling Workers (dashboard, payments) over service bindings.
app.get('/session/verify', async (c) => {
  const session = await resolveSession(c);
  return session ? c.json(session) : c.json({ valid: false, authenticated: false }, 401);
});

app.route('/api/auth', authRoutes);

app.all('*', async (c) => c.env.ASSETS.fetch(c.req.raw));

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<ProvisioningMessage>, env: Env): Promise<void> {
    await handleProvisioningBatch(batch, env);
  },
};
