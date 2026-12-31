/**
 * UserVault — one Durable Object instance per user.
 *
 * Isolation boundary: no other user's Worker invocation can ever address this
 * instance. Module workers (bookkeeping, reports, etc.) reach a user's vault
 * by deriving the DO id from their userId — they never share storage.
 *
 * Keys are namespaced by the caller: e.g. "bookkeeping:tx:123", "profile:name".
 *
 * Security model
 * All requests MUST include an `X-Vault-User-Id` header that matches the DO
 * name this instance was addressed with. The auth worker stamps this header
 * when forwarding; it must never be settable by end-users directly.
 * Requests missing or mismatching the header are rejected 403.
 */
export class UserVault {
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    const claimedUserId = request.headers.get("X-Vault-User-Id");
    const doName        = this.state.id.name;
    if (!claimedUserId || claimedUserId !== doName) {
      return new Response("Forbidden", { status: 403 });
    }

    const url = new URL(request.url);
    const key = url.searchParams.get("key")?.trim() || null;

    switch (request.method) {
      case "GET": {
        if (!key) return this.list();
        const value = await this.state.storage.get(key);
        return Response.json({ key, value: value ?? null });
      }

      case "PUT": {
        if (!key) return new Response("key required", { status: 400 });
        if (key.length > 512) return new Response("key too long", { status: 400 });
        const value = await request.json();
        await this.state.storage.put(key, value);
        return Response.json({ key, stored: true });
      }

      case "DELETE": {
        if (!key) return new Response("key required", { status: 400 });
        const deleted = await this.state.storage.delete(key);
        return Response.json({ key, deleted });
      }

      default:
        return new Response("Method not allowed", { status: 405 });
    }
  }

  private async list(): Promise<Response> {
    const map = await this.state.storage.list();
    return Response.json({ keys: Array.from(map.keys()) });
  }
}

/**
 * TenantVault — one SQLite-backed Durable Object per tenant (name = tenantId).
 *
 * This is the tenant's isolated database: no other tenant can address it, and
 * every request must carry `X-Vault-Tenant-Id` equal to the DO name. Callers
 * must take that value only from a verified session, never from user input.
 */
export class TenantVault {
  private readonly state: DurableObjectState;

  constructor(state: DurableObjectState) {
    this.state = state;
    this.state.blockConcurrencyWhile(async () => {
      this.state.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS tenant_meta (
           id INTEGER PRIMARY KEY CHECK (id = 1),
           tenant_id TEXT NOT NULL,
           organization_name TEXT,
           tier TEXT,
           schema_version INTEGER NOT NULL DEFAULT 1,
           created_at TEXT NOT NULL DEFAULT (datetime('now'))
         )`,
      );
    });
  }

  async fetch(request: Request): Promise<Response> {
    const claimed = request.headers.get("X-Vault-Tenant-Id");
    if (!claimed || claimed !== this.state.id.name) {
      return new Response("Forbidden", { status: 403 });
    }

    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/init") {
      const body = (await request.json().catch(() => ({}))) as { organizationName?: string; tier?: string };
      this.state.storage.sql.exec(
        `INSERT INTO tenant_meta (id, tenant_id, organization_name, tier) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET organization_name = excluded.organization_name, tier = excluded.tier`,
        claimed,
        body.organizationName ?? null,
        body.tier ?? null,
      );
      return Response.json({ initialized: true, tenantId: claimed });
    }

    if (request.method === "GET" && url.pathname === "/meta") {
      const row = this.state.storage.sql.exec(`SELECT * FROM tenant_meta WHERE id = 1`).toArray()[0] ?? null;
      return Response.json({ meta: row });
    }

    return new Response("Not found", { status: 404 });
  }
}
