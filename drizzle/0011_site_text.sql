CREATE TABLE "site_text" (
	"key" text PRIMARY KEY NOT NULL,
	"en" text NOT NULL,
	"fr" text NOT NULL,
	"french_status" text DEFAULT 'ready' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
