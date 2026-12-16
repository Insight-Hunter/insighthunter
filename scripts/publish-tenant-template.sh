#!/usr/bin/env bash
# Builds the tenant Worker and publishes it, plus the per-tenant D1 schema, to the
# R2 bucket read by the provisioning Workflow. Run after every tenant-app change.
set -euo pipefail

BUCKET="insighthunter-tenant-artifacts"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

npx wrangler r2 bucket create "$BUCKET" 2>/dev/null || true

cd "$ROOT/apps/insighthunter-tenant"
rm -rf dist
npx wrangler deploy --dry-run --outdir dist

cd "$ROOT"
npx wrangler r2 object put "$BUCKET/tenant-template/index.js" \
  --file apps/insighthunter-tenant/dist/index.js \
  --content-type application/javascript+module --remote
npx wrangler r2 object put "$BUCKET/tenant-template/schema.sql" \
  --file packages/database/migrations/0003_accounting_core.sql \
  --content-type text/plain --remote

echo "Published tenant template to r2://$BUCKET/tenant-template/"
