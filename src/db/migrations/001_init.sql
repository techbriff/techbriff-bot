CREATE TABLE tenants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  app_type text NOT NULL CHECK (app_type IN ('nham', 'habitae', 'vision')),
  wa_phone_number_id text NOT NULL UNIQUE,
  wa_waba_id text NOT NULL,
  wa_access_token text NOT NULL,
  app_api_url text NOT NULL,
  app_api_key text NOT NULL,
  app_webhook_secret text NOT NULL,
  faq text NOT NULL DEFAULT '',
  handoff_phone text,
  ai_daily_limit int NOT NULL DEFAULT 500,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE contacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  phone text NOT NULL,
  name text,
  opted_in_at timestamptz,
  last_inbound_at timestamptz,
  mode text NOT NULL DEFAULT 'bot' CHECK (mode IN ('bot', 'human')),
  human_until timestamptz,
  phone_limit_notice_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, phone)
);

CREATE TABLE events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'sent', 'skipped', 'failed')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, event_id)
);

CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  contact_id uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  kind text NOT NULL CHECK (kind IN ('text', 'template')),
  body text,
  type text NOT NULL DEFAULT 'text',
  template_name text,
  wamid text UNIQUE,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'received', 'sent', 'delivered', 'read', 'failed')),
  error text,
  event_id uuid REFERENCES events(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX messages_contact_created ON messages (contact_id, created_at);

CREATE TABLE templates (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  wa_template_name text NOT NULL,
  language text NOT NULL DEFAULT 'pt_BR',
  variables jsonb NOT NULL DEFAULT '[]',
  fallback_text text NOT NULL,
  PRIMARY KEY (tenant_id, event_type)
);

CREATE TABLE ai_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id uuid REFERENCES messages(id) ON DELETE CASCADE,
  model text NOT NULL,
  tool_calls jsonb NOT NULL DEFAULT '[]',
  tokens_in int,
  tokens_out int,
  latency_ms int,
  error text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE ai_usage (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day date NOT NULL,
  calls int NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, day)
);
