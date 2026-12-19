ALTER TABLE "reviews" ADD COLUMN "whatsapp_claim_code" text;--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "whatsapp_claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_whatsapp_claim_code_unique" UNIQUE("whatsapp_claim_code");