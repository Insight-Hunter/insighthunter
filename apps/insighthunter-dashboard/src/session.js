// Session verification — calls insighthunter-auth over its service binding.
// /session/verify returns a distinct tenantId (the org every module scopes its
// data to) alongside the userId. Downstream services must key data by tenantId.

export async function verifySession(request, env) {
  const cookie = request.headers.get("Cookie") ?? "";
  const authHeader = request.headers.get("Authorization");
  const verifyReq = new Request(`${env.AUTH_ORIGIN}/session/verify`, {
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(authHeader ? { Authorization: authHeader } : {}),
    },
  });
  let res;
  try {
    res = await env.AUTH_SERVICE.fetch(verifyReq);
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const data = await res.json();
  if (!data.valid) return null;
  return {
    userId: data.userId,
    // Falls back to userId only while an older auth deployment (no tenantId) is live.
    tenantId: data.tenantId ?? data.userId,
    tenantStatus: data.tenantStatus,
    email: data.email,
    name: data.name,
    orgName: data.orgName,
    role: data.role,
    tier: data.tier,
    // Server-side only: sent to private module Workers as X-Internal-Token.
    // /api/session returns explicit fields, so this is never exposed to clients.
    internalToken: env.INTERNAL_SERVICE_TOKEN,
  };
}

// Headers every downstream module Worker expects (X-* pattern used by
// insighthunter-invoicing/bills/payroll/insights, plus the lowercase
// x-organization-id/x-user-id pattern used by insighthunter-ledger).
export function identityHeaders(session) {
  const orgId = session.tenantId ?? session.userId;
  return {
    "X-User-Id": session.userId,
    "X-Tenant-Id": orgId,
    "X-Org-Id": orgId,
    "X-User-Role": session.role,
    "X-User-Email": session.email,
    "X-User-Name": session.name,
    "X-Org-Name": session.orgName,
    "X-Org-Plan": session.tier,
    "x-organization-id": orgId,
    "x-user-id": session.userId,
  };
}
