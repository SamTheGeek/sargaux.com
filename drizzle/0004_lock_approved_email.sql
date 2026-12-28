-- An approved email can't change under its approval. Editing it means clearing the
-- approval in the same update, which the MCP login may not do, and nothing changes
-- once sending has started.
CREATE FUNCTION refuse_approved_email_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'This email is approved, so it can no longer be edited. Make a new draft.' USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER email_drafts_approved_locked BEFORE UPDATE ON "email_drafts"
  FOR EACH ROW WHEN (
    (NEW.approved_hash IS NOT NULL OR NEW.approved_at IS NOT NULL OR OLD.send_started_at IS NOT NULL)
    AND (OLD.approved_hash IS NOT NULL OR OLD.approved_at IS NOT NULL OR OLD.send_started_at IS NOT NULL)
    AND (OLD.subject, OLD.body, OLD.recipient_guest_ids, OLD.content_hash)
      IS DISTINCT FROM (NEW.subject, NEW.body, NEW.recipient_guest_ids, NEW.content_hash)
  )
  EXECUTE FUNCTION refuse_approved_email_change();
