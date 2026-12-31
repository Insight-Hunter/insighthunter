import type { Env, ProvisioningMessage } from '../env.js';

// The queue only starts the durable Workflow; all provisioning steps live in
// src/workflows/tenant-provisioning.ts. Instance id = tenantId, so redelivered
// messages cannot start a second run for the same tenant.
export async function handleProvisioningBatch(batch: MessageBatch<ProvisioningMessage>, env: Env) {
  for (const message of batch.messages) {
    try {
      await env.PROVISIONING_WORKFLOW.create({ id: message.body.tenantId, params: message.body });
      message.ack();
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (/already.*(exist|running)|exists/i.test(text)) {
        message.ack();
        continue;
      }
      console.error('workflow start failed', message.body.tenantId, text);
      message.retry();
    }
  }
}
