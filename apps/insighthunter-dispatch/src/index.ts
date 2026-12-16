import type { D1Database, DispatchNamespace, Fetcher } from "@cloudflare/workers-types";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";

export interface Env {
  DB: D1Database;
  DISPATCH: DispatchNamespace;
  AUTH: Fetcher;
  ADMIN_TOKEN: string;
}

const app = new Hono<{ Bindings: Env }>();

const adminOnly: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const supplied = c.req.header("authorization") ?? "";
  const expected = `Bearer ${c.env.ADMIN_TOKEN ?? ""}`;
  if (!c.env.ADMIN_TOKEN || supplied.length !== expected.length) {
    return c.json({ error: "unauthorized" }, 401);
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= supplied.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return c.json({ error: "unauthorized" }, 401);
  await next();
};

app.get("/health", (c) => c.json({ service: "dispatch", ok: true }));

app.use("/tenants", adminOnly);
app.use("/tenants/*", adminOnly);

app.get("/tenants", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, owner_email, status, created_at FROM tenants ORDER BY created_at DESC",
  ).all();
  return c.json({ items: results });
});

app.post("/tenants", async (c) => {
  const body = await c.req.json<{ name: string; ownerEmail: string }>();
  if (!body.name || !body.ownerEmail) {
    return c.json({ error: "name and ownerEmail are required" }, 400);
  }
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  await c.env.DB.prepare(
    "INSERT INTO tenants (id, name, owner_email, status, created_at) VALUES (?, ?, ?, 'active', ?)",
  )
    .bind(id, body.name, body.ownerEmail, createdAt)
    .run();
  return c.json({ provisioned: true, tenantId: id }, 201);
});

app.patch("/tenants/:id/suspend", async (c) => {
  const { id } = c.req.param();
  await c.env.DB.prepare("UPDATE tenants SET status = 'suspended' WHERE id = ?").bind(id).run();
  return c.json({ suspended: true, id });
});

// Tenant routing: session -> tenantId -> active check -> per-tenant WfP Worker.
app.all("*", async (c) => {
  const session = await c.env.AUTH.fetch(
    new Request("https://auth/internal/session", { headers: c.req.raw.headers }),
  );
  if (!session.ok) {
    return c.redirect("https://auth.insighthunter.app/login", 302);
  }
  const { tenantId } = (await session.json()) as { tenantId?: string };
  if (!tenantId) return c.json({ error: "no tenant for session" }, 403);

  const tenant = await c.env.DB.prepare("SELECT status FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<{ status: string }>();
  if (!tenant || tenant.status !== "active") {
    return c.json({ error: "tenant inactive" }, 403);
  }

  try {
    const worker = c.env.DISPATCH.get(`tenant-${tenantId}`);
    return await worker.fetch(c.req.raw);
  } catch (err) {
    console.error("dispatch failure", tenantId, err);
    return c.json({ error: "tenant unavailable" }, 503);
  }
});

export default app;
