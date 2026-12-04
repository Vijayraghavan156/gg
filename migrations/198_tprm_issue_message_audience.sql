ALTER TABLE tp_issue_messages ADD COLUMN IF NOT EXISTS vendor_visible boolean NOT NULL DEFAULT true;
UPDATE tp_issue_messages SET vendor_visible = false WHERE author_kind = 'client' OR internal = true;
