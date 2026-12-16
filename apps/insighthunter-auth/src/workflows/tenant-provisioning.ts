import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { Env, ProvisioningMessage } from '../env.js';

const CF_API = 'https://api.cloudflare.com/client/v4';
export const DISPATCH_NAMESPACE = 'insighthunter-tenants';
const TEMPLATE_SCRIPT_KEY = 'tenant-template/index.js';
const TEMPLATE_SCHEMA_KEY = 'tenant-template/schema.sql';

const RETRY = {
  retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' },
  timeout: '2 minutes',
} as const;

async function cf<T>(env: Env, path: string, init: RequestInit): Promise<T> {
  const res = await fetch(`${CF_API}/accounts/${env.CF_ACCOUNT_ID}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} ${path} failed (${res.status}): ${text.slice(0, 500)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

async function setJob(env: Env, tenantId: string, status: 'in_progress' | 'completed' | 'failed', step: string | null, lastError: string | null) {
  await env.AUTH_DB.prepare(
    `UPDATE provisioning_jobs
     SET status = ?, step = ?, last_error = ?, completed_at = CASE WHEN ? = 'completed' THEN datetime('now') ELSE completed_at END
     WHERE tenant_id = ? AND status != 'completed'`,
  )
    .bind(status, step, lastError, status, tenantId)
    .run();
}

export class TenantProvisioningWorkflow extends WorkflowEntrypoint<Env, ProvisioningMessage> {
  async run(event: WorkflowEvent<ProvisioningMessage>, step: WorkflowStep) {
    const { tenantId } = event.payload;
    const env = this.env;
    const scriptName = `tenant-${tenantId}`;

    try {
      const database = await step.do('create-database', RETRY, async () => {
        await setJob(env, tenantId, 'in_progress', 'create-database', null);
        const name = `insighthunter-tenant-${tenantId}`;
        const found = await cf<{ result: { uuid: string; name: string }[] }>(env, `/d1/database?name=${encodeURIComponent(name)}`, { method: 'GET' });
        const hit = found.result?.find((d) => d.name === name);
        if (hit) return { id: hit.uuid, name: hit.name };
        const created = await cf<{ result: { uuid: string; name: string } }>(env, '/d1/database', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name }),
        });
        return { id: created.result.uuid, name: created.result.name };
      });

      await step.do('apply-schema', RETRY, async () => {
        await setJob(env, tenantId, 'in_progress', 'apply-schema', null);
        const schema = await env.TENANT_ARTIFACTS.get(TEMPLATE_SCHEMA_KEY);
        if (!schema) throw new Error(`Missing artifact ${TEMPLATE_SCHEMA_KEY}; run scripts/publish-tenant-template.sh`);
        await cf(env, `/d1/database/${database.id}/query`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sql: await schema.text() }),
        });
      });

      await step.do('upload-worker', RETRY, async () => {
        await setJob(env, tenantId, 'in_progress', 'upload-worker', null);
        const bundle = await env.TENANT_ARTIFACTS.get(TEMPLATE_SCRIPT_KEY);
        if (!bundle) throw new Error(`Missing artifact ${TEMPLATE_SCRIPT_KEY}; run scripts/publish-tenant-template.sh`);
        const metadata = {
          main_module: 'index.js',
          compatibility_date: '2026-09-06',
          compatibility_flags: ['nodejs_compat'],
          bindings: [
            { type: 'd1', name: 'DB', id: database.id },
            { type: 'plain_text', name: 'TENANT_ID', text: tenantId },
          ],
        };
        const form = new FormData();
        form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
        form.append('index.js', new Blob([await bundle.text()], { type: 'application/javascript+module' }), 'index.js');
        await cf(env, `/workers/dispatch/namespaces/${DISPATCH_NAMESPACE}/scripts/${scriptName}`, { method: 'PUT', body: form });
      });

      await step.do('seed-chart-of-accounts', RETRY, async () => {
        await setJob(env, tenantId, 'in_progress', 'seed-chart-of-accounts', null);
        const res = await env.BOOKKEEPING_SERVICE.fetch('https://internal/api/internal/seed-chart-of-accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tenantId }),
        });
        if (!res.ok) throw new Error(`Chart-of-accounts seeding failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
      });

      await step.do('activate', RETRY, async () => {
        await env.AUTH_DB.prepare(
          `UPDATE tenants
           SET status = 'active', d1_database_id = ?, d1_database_name = ?, dispatch_namespace = ?, dispatch_script_name = ?
           WHERE id = ?`,
        )
          .bind(database.id, database.name, DISPATCH_NAMESPACE, scriptName, tenantId)
          .run();
        await setJob(env, tenantId, 'completed', 'done', null);
        env.AUTH_ANALYTICS.writeDataPoint({ blobs: ['tenant_provisioned', tenantId], doubles: [1], indexes: [tenantId] });
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await step.do('mark-failed', async () => {
        await setJob(env, tenantId, 'failed', null, message.slice(0, 500));
        env.AUTH_ANALYTICS.writeDataPoint({ blobs: ['tenant_provisioning_failed', tenantId, message.slice(0, 200)], doubles: [1], indexes: [tenantId] });
      });
      throw err;
    }
  }
}
