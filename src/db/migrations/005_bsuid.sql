-- BSUID (WhatsApp usernames): cliente pode chegar só com o business-scoped
-- user ID, sem telefone. phone vira opcional; bsuid é a identidade
-- alternativa, única por tenant. Todo contato tem pelo menos um dos dois.
ALTER TABLE contacts ADD COLUMN bsuid text;
ALTER TABLE contacts ALTER COLUMN phone DROP NOT NULL;
ALTER TABLE contacts ADD CONSTRAINT contacts_identity_check CHECK (phone IS NOT NULL OR bsuid IS NOT NULL);
CREATE UNIQUE INDEX contacts_tenant_bsuid_idx ON contacts (tenant_id, bsuid) WHERE bsuid IS NOT NULL;
