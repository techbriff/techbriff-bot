-- BSUID (WhatsApp usernames): cliente pode chegar só com o business-scoped
-- user ID, sem telefone. phone vira opcional; bsuid é a identidade
-- alternativa, única por tenant. Todo contato tem pelo menos um dos dois.
-- Idempotente de propósito: em produção ela foi aplicada manualmente pelo
-- editor SQL do Supabase antes do deploy, sem registro em
-- schema_migrations; na subida o migrate() roda de novo e não pode quebrar.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS bsuid text;
ALTER TABLE contacts ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_identity_check;
ALTER TABLE contacts ADD CONSTRAINT contacts_identity_check CHECK (phone IS NOT NULL OR bsuid IS NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_tenant_bsuid_idx ON contacts (tenant_id, bsuid) WHERE bsuid IS NOT NULL;
