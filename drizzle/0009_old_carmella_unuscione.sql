ALTER TABLE "guests" ADD COLUMN "room_paid" numeric(12, 2);--> statement-breakpoint
ALTER TABLE "guests" ADD COLUMN "room_paid_on" date;--> statement-breakpoint
-- Notion ticked two of these for some babies. The first that applies stays: staff, baby, child, plus-one.
UPDATE "guests" SET
  "is_baby" = "is_baby" AND NOT "is_staff",
  "is_child" = "is_child" AND NOT ("is_staff" OR "is_baby"),
  "is_plus_one" = "is_plus_one" AND NOT ("is_staff" OR "is_baby" OR "is_child"),
  "updated_at" = now()
WHERE "is_plus_one"::int + "is_child"::int + "is_baby"::int + "is_staff"::int > 1;--> statement-breakpoint
ALTER TABLE "guests" ADD CONSTRAINT "guests_one_kind" CHECK ("guests"."is_plus_one"::int + "guests"."is_child"::int + "guests"."is_baby"::int + "guests"."is_staff"::int <= 1);