-- WhatsApp full features (2026-12-18): server store for the sidecar
-- POST /action surface (react/edit/star/forward, chat state, block,
-- disappearing, groups, broadcast/status, newsletters, communities).
-- Messages gain star state, quoted-reply context and forwarded /
-- view-once flags; contacts gain block state, disappearing timer, the
-- authoritative remote_jid (LID/group resolution for POST /action) and
-- group/status flags (group chats key by group-JID digits, the status
-- feed by phone='status').
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE whatsapp_messages ADD COLUMN starred TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_messages ADD COLUMN quoted_provider_id VARCHAR(128) NULL;
ALTER TABLE whatsapp_messages ADD COLUMN quoted_body TEXT NULL;
ALTER TABLE whatsapp_messages ADD COLUMN forwarded TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_messages ADD COLUMN view_once TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN blocked TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN disappearing_seconds INT NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN remote_jid VARCHAR(128) NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN is_group TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN is_status TINYINT(1) NOT NULL DEFAULT 0;
