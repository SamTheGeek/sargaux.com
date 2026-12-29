ALTER TABLE "admins" ADD COLUMN "role" text DEFAULT 'viewer' NOT NULL;--> statement-breakpoint

-- Everyone here before roles existed is Sam or Margaux.
UPDATE "admins" SET "role" = 'owner';--> statement-breakpoint
CREATE UNIQUE INDEX "admins_guest_idx" ON "admins" USING btree ("guest_id");--> statement-breakpoint
ALTER TABLE "admins" ADD CONSTRAINT "admins_role" CHECK ("admins"."role" in ('owner', 'viewer'));--> statement-breakpoint
ALTER TABLE "admins" ADD CONSTRAINT "admins_viewer_is_a_guest" CHECK ("admins"."role" = 'owner' or "admins"."guest_id" is not null);--> statement-breakpoint

-- The other views read this one.
CREATE VIEW "public"."viewer_guests" WITH (security_barrier = true) AS (
    select g.id, g.household_id, g.first_name, g.last_name, g.invitation_title, g.aka, g.groups,
      g.is_plus_one, g.is_child, g.is_baby,
      g.invited_nyc and g.disabled_nyc_at is null as invited_nyc,
      g.invited_france and g.disabled_france_at is null as invited_france,
      coalesce(g.notion_rsvp_status = 'Declined', false)
        and not exists (select from rsvp_answers a where a.guest_id = g.id) as declined_by_hand,
      g.dietary, g.email, g.mailing_address, g.apartment, g.country,
      case when g.invited_france and g.disabled_france_at is null then g.room_paid end as room_paid,
      case when g.invited_france and g.disabled_france_at is null then g.room_paid_on end as room_paid_on
    from guests g
    where g.removed_at is null and not g.is_test and not g.is_staff);--> statement-breakpoint
CREATE VIEW "public"."viewer_answers" WITH (security_barrier = true) AS (
    select a.guest_id, a.wedding, a.attending, a.answered_at, a.staying_friday, a.staying_saturday,
      not a.staying_friday and not a.staying_saturday
        and s.details ->> 'accommodation' is distinct from 'no'
        and not coalesce(s.payload @> jsonb_build_object('answers', jsonb_build_array(
          jsonb_build_object('guestId', a.guest_id, 'stayingFriday', false, 'stayingSaturday', false))), false) as nights_unknown
    from rsvp_answers a
    join rsvp_submissions s on s.id = a.submission_id
    join viewer_guests g on g.id = a.guest_id
    where case a.wedding when 'nyc' then g.invited_nyc else g.invited_france end);--> statement-breakpoint
CREATE VIEW "public"."viewer_event_choices" WITH (security_barrier = true) AS (
    select c.guest_id, c.event_id, e.wedding
    from rsvp_event_choices c
    join events e on e.id = c.event_id
    join viewer_guests g on g.id = c.guest_id
    where c.attending and e.removed_at is null
      and case e.wedding when 'nyc' then g.invited_nyc else g.invited_france end);--> statement-breakpoint
CREATE VIEW "public"."viewer_events" WITH (security_barrier = true) AS (
    select id, wedding, type, name, date, time from events
    where removed_at is null and show_on_website);--> statement-breakpoint
CREATE VIEW "public"."viewer_nights" WITH (security_barrier = true) AS (
    select d.id, d.wedding, d.name, d.date, d.bed_cap,
      (select count(*)::int from expenses x
        where x.day_id = d.id and x.removed_at is null and not x.excluded and x.pricing_rule = 'Per housed guest') as charges,
      (select value::double precision from budget_assumptions where key = 'nightlyRepayment') as price
    from days d
    where d.removed_at is null and d.bed_cap is not null);
