ALTER TABLE "events" ADD COLUMN "created_by_hotel_id" uuid;--> statement-breakpoint
ALTER TABLE "hotels" ADD COLUMN "event_source_urls" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "hotels" ADD COLUMN "event_radius_km" integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_created_by_hotel_id_hotels_id_fk" FOREIGN KEY ("created_by_hotel_id") REFERENCES "public"."hotels"("id") ON DELETE cascade ON UPDATE no action;