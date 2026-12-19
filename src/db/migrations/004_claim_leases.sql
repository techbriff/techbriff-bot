-- R2: lease dos claims (achados 3.2 e 3.3).
--
-- events: registra quando o evento foi reservado para envio. O sweeper
-- (src/admin/sweeper.ts) devolve para 'received' o que ficar travado em
-- 'sending' além do lease, e reenfileira o trabalho.
ALTER TABLE events ADD COLUMN sending_since timestamptz;
CREATE INDEX events_sending_since_idx ON events (sending_since) WHERE status = 'sending';

-- messages: o claim do inbound já usa handled_at como marcador; nenhum
-- coluna nova é necessária — o sweeper usa o próprio handled_at como
-- início do lease. Índice para achar claims travados sem varrer a tabela.
CREATE INDEX messages_handled_at_idx ON messages (handled_at) WHERE handled_at IS NOT NULL;
