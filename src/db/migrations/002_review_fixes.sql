ALTER TABLE contacts ADD COLUMN wa_id text;
ALTER TABLE messages ADD COLUMN handled_at timestamptz;
ALTER TABLE events DROP CONSTRAINT events_status_check;
ALTER TABLE events ADD CONSTRAINT events_status_check CHECK (status IN ('received', 'sending', 'sent', 'skipped', 'failed'));
