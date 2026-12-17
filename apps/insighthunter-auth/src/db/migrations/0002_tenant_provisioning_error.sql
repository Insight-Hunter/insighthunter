-- Records why provisioning failed. status stays 'provisioning' (its CHECK constraint
-- has no 'failed' value); the session layer reports tenantStatus 'failed' while this is set.
ALTER TABLE tenants ADD COLUMN provisioning_error TEXT;
