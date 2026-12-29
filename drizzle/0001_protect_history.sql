-- History can be added to, never rewritten. Notes on a submission stay editable.
CREATE FUNCTION refuse_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON "audit_log"
  FOR EACH ROW EXECUTE FUNCTION refuse_history_change();
--> statement-breakpoint
CREATE TRIGGER rsvp_submissions_no_delete BEFORE DELETE ON "rsvp_submissions"
  FOR EACH ROW EXECUTE FUNCTION refuse_history_change();
--> statement-breakpoint
CREATE TRIGGER rsvp_submissions_append_only BEFORE UPDATE ON "rsvp_submissions"
  FOR EACH ROW WHEN (to_jsonb(OLD) - 'notes' IS DISTINCT FROM to_jsonb(NEW) - 'notes')
  EXECUTE FUNCTION refuse_history_change();
