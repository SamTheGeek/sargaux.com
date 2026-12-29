ALTER TABLE "email_drafts" ADD COLUMN "language" text DEFAULT 'en' NOT NULL;--> statement-breakpoint

-- The language is part of what was approved, so it is locked with the rest.
CREATE OR REPLACE TRIGGER email_drafts_approved_locked BEFORE UPDATE ON "email_drafts"
  FOR EACH ROW WHEN (
    (NEW.approved_hash IS NOT NULL OR NEW.approved_at IS NOT NULL OR OLD.send_started_at IS NOT NULL)
    AND (OLD.approved_hash IS NOT NULL OR OLD.approved_at IS NOT NULL OR OLD.send_started_at IS NOT NULL)
    AND (OLD.language, OLD.wedding, OLD.subject, OLD.body, OLD.recipient_guest_ids, OLD.content_hash)
      IS DISTINCT FROM (NEW.language, NEW.wedding, NEW.subject, NEW.body, NEW.recipient_guest_ids, NEW.content_hash)
  )
  EXECUTE FUNCTION refuse_approved_email_change();
