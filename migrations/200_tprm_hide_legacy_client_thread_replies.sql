UPDATE tp_issue_messages m
SET vendor_visible = false
WHERE m.author_kind = 'firm'
  AND m.vendor_visible = true
  AND EXISTS (
    SELECT 1 FROM tp_issue_messages c
    WHERE c.workspace_id = m.workspace_id
      AND c.issue_id = m.issue_id
      AND c.author_kind = 'client'
      AND (c.created_at < m.created_at OR (c.created_at = m.created_at AND c.id < m.id))
  );
