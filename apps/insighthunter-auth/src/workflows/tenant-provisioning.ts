import { WorkflowEntrypoint } from 'cloudflare:workers';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import type { Env, ProvisioningMessage } from '../env.js';

const RETRY = {
  retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' },
  timeout: '2 minutes',
} as const;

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
    const { tenantId, organizationName, tier } = event.payload;
    const env = this.env;

    try {
      await step.do('init-vault', RETRY, async () => {
        await setJob(env, tenantId, 'in_progress', 'init-vault', null);
        const stub = env.TENANT_VAULT.get(env.TENANT_VAULT.idFromName(tenantId));
        const res = await stub.fetch('https://vault/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Vault-Tenant-Id': tenantId },
          body: JSON.stringify({ organizationName, tier }),
        });
        if (!res.ok) throw new Error(`Vault init failed (${res.status})`);
      });

      const seed = await step.do('seed-chart-of-accounts', RETRY, async () => {
        await setJob(env, tenantId, 'in_progress', 'seed-chart-of-accounts', null);
        const res = await env.BOOKKEEPING_SERVICE.fetch('https://internal/api/internal/seed-chart-of-accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tenantId }),
        });
        // The bookkeeping app does not expose this endpoint yet; do not block signups on it.
        if (res.status === 404) return { skipped: true };
        if (!res.ok) throw new Error(`Chart-of-accounts seeding failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
        return { skipped: false };
      });

      await step.do('activate', RETRY, async () => {
        await env.AUTH_DB.prepare(`UPDATE tenants SET status = 'active', provisioning_error = NULL WHERE id = ?`).bind(tenantId).run();
        await setJob(env, tenantId, 'completed', seed.skipped ? 'done (seed skipped: endpoint missing)' : 'done', null);
        env.AUTH_ANALYTICS.writeDataPoint({ blobs: ['tenant_provisioned', tenantId], doubles: [1], indexes: [tenantId] });
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await step.do('mark-failed', RETRY, async () => {
        await setJob(env, tenantId, 'failed', null, message.slice(0, 500));
        // Internal diagnostic only; never returned to clients (they only see tenantStatus 'failed').
        await env.AUTH_DB.prepare(`UPDATE tenants SET provisioning_error = ? WHERE id = ? AND status = 'provisioning'`)
          .bind(message.slice(0, 500), tenantId)
          .run();
        env.AUTH_ANALYTICS.writeDataPoint({ blobs: ['tenant_provisioning_failed', tenantId, message.slice(0, 200)], doubles: [1], indexes: [tenantId] });
      });
      throw err;
    }
  }
}
