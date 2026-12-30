-- Addresses and envelope lines belong to the household. This runs on live days before the
-- code that uses it, so it changes nothing the older code can see, and until 0013 two
-- triggers keep the guests' old columns the same as the household's, both ways.
ALTER TABLE "households" ADD COLUMN "envelope_names" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "households" ADD COLUMN "mailing_address" text;--> statement-breakpoint
ALTER TABLE "households" ADD COLUMN "mailing_place" jsonb;--> statement-breakpoint
ALTER TABLE "households" ADD COLUMN "apartment" text;--> statement-breakpoint

-- Two different values are a person's decision, so they stop everything. IDs only: this
-- message can end up in a log.
DO $$
DECLARE
  torn text;
BEGIN
  SELECT string_agg(household_id::text, ', ') INTO torn FROM (
    SELECT g.household_id
    FROM guests g
    WHERE g.removed_at IS NULL
      OR NOT EXISTS (SELECT FROM guests o WHERE o.household_id = g.household_id AND o.removed_at IS NULL)
    GROUP BY g.household_id
    HAVING count(DISTINCT nullif(btrim(g.mailing_address), '')) > 1
      OR count(DISTINCT nullif(btrim(g.apartment), '')) > 1
      OR count(DISTINCT nullif(g.envelope_names, '{}')) > 1
  ) differing;
  IF torn IS NOT NULL THEN
    RAISE EXCEPTION 'Members disagree about their address, apartment or envelope lines in these households: %', torn;
  END IF;
END;
$$;--> statement-breakpoint

-- Removed guests count only where nobody else is left. Nobody's `updated_at` moves.
UPDATE households h SET
  mailing_address = v.mailing_address,
  apartment = v.apartment,
  envelope_names = coalesce(v.envelope_names, '{}'),
  mailing_place = (
    SELECT g.mailing_place FROM guests g
    WHERE g.household_id = h.id
      AND btrim(v.mailing_address) IN (btrim(g.mailing_place ->> 'address'), btrim(g.mailing_place ->> 'name'))
    ORDER BY g.removed_at IS NOT NULL, g.created_at, g.id
    LIMIT 1
  )
FROM (
  SELECT g.household_id,
    min(g.mailing_address) FILTER (WHERE btrim(g.mailing_address) <> '') AS mailing_address,
    min(g.apartment) FILTER (WHERE btrim(g.apartment) <> '') AS apartment,
    min(g.envelope_names) FILTER (WHERE g.envelope_names <> '{}') AS envelope_names
  FROM guests g
  WHERE g.removed_at IS NULL
    OR NOT EXISTS (SELECT FROM guests o WHERE o.household_id = g.household_id AND o.removed_at IS NULL)
  GROUP BY g.household_id
) v
WHERE v.household_id = h.id;--> statement-breakpoint

CREATE FUNCTION copy_household_address_to_guests(home uuid) RETURNS void LANGUAGE sql AS $$
  UPDATE guests g SET
    mailing_address = h.mailing_address, mailing_place = h.mailing_place,
    apartment = h.apartment, envelope_names = h.envelope_names
  FROM households h
  WHERE h.id = home AND g.household_id = home
    AND (g.mailing_address, g.mailing_place, g.apartment, g.envelope_names)
      IS DISTINCT FROM (h.mailing_address, h.mailing_place, h.apartment, h.envelope_names);
$$;--> statement-breakpoint

CREATE FUNCTION sync_household_address() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM copy_household_address_to_guests(NEW.id);
  RETURN NULL;
END;
$$;--> statement-breakpoint
-- Depth 0 is a real edit. Deeper is one of these triggers' own copies.
CREATE TRIGGER households_sync_address AFTER UPDATE ON "households"
  FOR EACH ROW WHEN (
    pg_trigger_depth() = 0
    AND (OLD.mailing_address, OLD.mailing_place, OLD.apartment, OLD.envelope_names)
      IS DISTINCT FROM (NEW.mailing_address, NEW.mailing_place, NEW.apartment, NEW.envelope_names)
  )
  EXECUTE FUNCTION sync_household_address();--> statement-breakpoint

-- Someone's own columns were edited: that is an edit to their household.
CREATE FUNCTION sync_guest_address() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE households h SET
    mailing_address = CASE WHEN OLD.mailing_address IS DISTINCT FROM NEW.mailing_address THEN NEW.mailing_address ELSE h.mailing_address END,
    mailing_place = CASE WHEN OLD.mailing_place IS DISTINCT FROM NEW.mailing_place THEN NEW.mailing_place ELSE h.mailing_place END,
    apartment = CASE WHEN OLD.apartment IS DISTINCT FROM NEW.apartment THEN NEW.apartment ELSE h.apartment END,
    envelope_names = CASE WHEN OLD.envelope_names IS DISTINCT FROM NEW.envelope_names THEN NEW.envelope_names ELSE h.envelope_names END
  WHERE h.id = NEW.household_id;
  PERFORM copy_household_address_to_guests(NEW.household_id);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER guests_sync_address AFTER UPDATE ON "guests"
  FOR EACH ROW WHEN (
    pg_trigger_depth() = 0
    AND OLD.household_id = NEW.household_id
    AND (OLD.mailing_address, OLD.mailing_place, OLD.apartment, OLD.envelope_names)
      IS DISTINCT FROM (NEW.mailing_address, NEW.mailing_place, NEW.apartment, NEW.envelope_names)
  )
  EXECUTE FUNCTION sync_guest_address();--> statement-breakpoint

-- Someone was added, or changed household. The older code knows nothing about the household's
-- columns, so what they bring is kept: it fills blanks, and their envelope lines still log them in.
-- Newer code decides that itself, and says so with `sargaux.moves_addresses`.
CREATE FUNCTION sync_moved_guest_address() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  brought record;
BEGIN
  IF coalesce(current_setting('sargaux.moves_addresses', true), '') <> 'on' THEN
    -- Not the guest's own columns when they move: those can be blank where the household's aren't.
    IF TG_OP = 'UPDATE' THEN
      SELECT mailing_address, mailing_place, apartment, envelope_names INTO brought FROM households WHERE id = OLD.household_id;
    ELSE
      SELECT NEW.mailing_address, NEW.mailing_place, NEW.apartment, NEW.envelope_names INTO brought;
    END IF;
    -- An address goes together with its apartment, so it is taken whole or not at all.
    UPDATE households h SET
      mailing_address = brought.mailing_address, mailing_place = brought.mailing_place, apartment = brought.apartment
    WHERE h.id = NEW.household_id AND nullif(btrim(h.mailing_address), '') IS NULL AND brought.mailing_address IS NOT NULL;
    UPDATE households h SET
      envelope_names = h.envelope_names || ARRAY(
        SELECT line FROM unnest(brought.envelope_names) WITH ORDINALITY AS own(line, place)
        WHERE line <> ALL (h.envelope_names) ORDER BY place
      )
    WHERE h.id = NEW.household_id AND NOT brought.envelope_names <@ h.envelope_names;
  END IF;
  PERFORM copy_household_address_to_guests(NEW.household_id);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER guests_added_sync_address AFTER INSERT ON "guests"
  FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION sync_moved_guest_address();--> statement-breakpoint
CREATE TRIGGER guests_moved_sync_address AFTER UPDATE ON "guests"
  FOR EACH ROW WHEN (pg_trigger_depth() = 0 AND OLD.household_id <> NEW.household_id)
  EXECUTE FUNCTION sync_moved_guest_address();
