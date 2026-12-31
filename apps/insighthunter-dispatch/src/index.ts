import type { DispatchNamespace, Fetcher } from "@cloudflare/workers-types";
import { Hono } from "hono";

export interface Env {
  DISPATCH: DispatchNamespace;
  AUTH: Fetcher;
  AUTH_LOGIN_URL: string;
}

interface VerifiedSession {
  valid?: boolean;
  userId?: string;
  tenantId?: string;
  tenantStatus?: string;
  role?: string;
  tier?: string;
  email?: string;
  name?: string;
  orgName?: string;
}

// Per-plan runtime caps applied to every tenant Worker invocation.
const LIMITS: Record<string, { cpuMs: number; subRequests: number }> = {
  startup: { cpuMs: 50, subRequests: 50 },
  standard: { cpuMs: 200, subRequests: 200 },
  pro: { cpuMs: 500, subRequests: 500 },
};

const IDENTITY_HEADERS = [
  "x-user-id",
  "x-org-id",
  "x-organization-id",
  "x-tenant-id",
  "x-user-role",
  "x-user-email",
  "x-user-name",
  "x-org-name",
  "x-org-plan",
];

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ service: "dispatch", ok: true }));

app.all("*", async (c) => {
  const req = c.req.raw;
  const cookie = req.headers.get("cookie");
  const authorization = req.headers.get("authorization");

  let session: VerifiedSession | null = null;
  try {
    const res = await c.env.AUTH.fetch(
      new Request("https://auth/session/verify", {
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(authorization ? { authorization } : {}),
        },
      }),
    );
    if (res.ok) session = (await res.json()) as VerifiedSession;
  } catch (err) {
    console.error("auth verify failed", err);
    return c.json({ error: "auth_unavailable" }, 503, { "Retry-After": "5" });
  }

  if (!session?.valid || !session.tenantId || !session.userId) {
    const wantsHtml = req.method === "GET" && (req.headers.get("accept") ?? "").includes("text/html");
    if (wantsHtml) {
      const login = new URL(c.env.AUTH_LOGIN_URL);
      login.searchParams.set("return_to", req.url);
      return c.redirect(login.toString(), 302);
    }
    return c.json({ error: "unauthenticated" }, 401);
  }

  if (session.tenantStatus === "provisioning") {
    return c.json({ error: "tenant_provisioning", message: "Your workspace is still being set up." }, 503, { "Retry-After": "10" });
  }
  if (session.tenantStatus !== "active") {
    return c.json({ error: "tenant_inactive", status: session.tenantStatus }, 403);
  }

  // Never let a caller spoof identity, and keep auth tokens away from tenant code.
  const headers = new Headers(req.headers);
  for (const h of IDENTITY_HEADERS) headers.delete(h);
  headers.delete("authorization");
  if (cookie) {
    const kept = cookie
      .split(";")
      .map((p) => p.trim())
      .filter((p) => p && !p.startsWith("ih_"));
    if (kept.length > 0) headers.set("cookie", kept.join("; "));
    else headers.delete("cookie");
  }
  headers.set("X-Tenant-Id", session.tenantId);
  headers.set("X-Org-Id", session.tenantId);
  headers.set("x-organization-id", session.tenantId);
  headers.set("X-User-Id", session.userId);
  headers.set("x-user-id", session.userId);
  if (session.role) headers.set("X-User-Role", session.role);
  if (session.email) headers.set("X-User-Email", session.email);
  if (session.name) headers.set("X-User-Name", session.name);
  if (session.orgName) headers.set("X-Org-Name", session.orgName);
  if (session.tier) headers.set("X-Org-Plan", session.tier);

  try {
    const limits = LIMITS[session.tier ?? "startup"] ?? LIMITS.startup;
    const worker = c.env.DISPATCH.get(`tenant-${session.tenantId}`, {}, { limits });
    return await worker.fetch(new Request(req, { headers }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("dispatch failure", session.tenantId, message);
    if (/not found/i.test(message)) {
      return c.json({ error: "tenant_not_ready" }, 503, { "Retry-After": "10" });
    }
    return c.json({ error: "tenant_unavailable" }, 502);
  }
});

export default app;
