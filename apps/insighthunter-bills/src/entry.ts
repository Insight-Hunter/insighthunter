// Worker entrypoint: private service. Every path except /health requires the
// shared X-Internal-Token (sent by the dashboard over its service binding).
import app from "./index.js";

type TokenEnv = { INTERNAL_SERVICE_TOKEN?: string };

async function tokensMatch(expected: string, presented: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(presented)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

export default {
  async fetch(request: Request, env: TokenEnv, ctx: unknown): Promise<Response> {
    if (new URL(request.url).pathname !== "/health") {
      const expected = env.INTERNAL_SERVICE_TOKEN;
      const presented = request.headers.get("x-internal-token") ?? "";
      if (!expected || !(await tokensMatch(expected, presented))) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return app.fetch(request, env as never, ctx as never);
  },
};
