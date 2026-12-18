CREATE TABLE "daily_post_reach" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"daily_post_id" uuid NOT NULL,
	"impressions" bigint NOT NULL,
	"likes" bigint NOT NULL,
	"reposts" bigint NOT NULL,
	"replies" bigint NOT NULL,
	"measured_at" timestamp (3) with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"before_score" boolean NOT NULL,
	CONSTRAINT "daily_post_reach_counts" CHECK ("daily_post_reach"."impressions" >= 0 and "daily_post_reach"."likes" >= 0 and "daily_post_reach"."reposts" >= 0 and "daily_post_reach"."replies" >= 0)
);
--> statement-breakpoint
CREATE TABLE "daily_posts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"community_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"contribution_id" uuid NOT NULL,
	"task_id" uuid,
	"idempotency_key" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"key_id" text NOT NULL,
	"organic_user_id" uuid NOT NULL,
	"local_date" date NOT NULL,
	"x_post_id" text NOT NULL,
	"x_author_id" text NOT NULL,
	"x_handle" text NOT NULL,
	"posted_at" timestamp with time zone NOT NULL,
	"response" jsonb NOT NULL,
	"copy_length" integer NOT NULL,
	"earlier_copy_of" uuid,
	"earlier_copy_checked_at" timestamp (3) with time zone,
	"earlier_copy_scanned_to" uuid,
	"retracted_at" timestamp (3) with time zone,
	"retraction_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "daily_posts_hash" CHECK ("daily_posts"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "daily_posts_x_ids" CHECK ("daily_posts"."x_post_id" ~ '^[1-9][0-9]{0,24}$' and "daily_posts"."x_author_id" ~ '^[1-9][0-9]{0,24}$'),
	CONSTRAINT "daily_posts_copy_length" CHECK ("daily_posts"."copy_length" >= 0),
	CONSTRAINT "daily_posts_earlier_copy" CHECK ("daily_posts"."earlier_copy_of" is null or "daily_posts"."earlier_copy_checked_at" is not null),
	CONSTRAINT "daily_posts_retraction" CHECK (("daily_posts"."retracted_at" is null) = ("daily_posts"."retraction_reason" is null) and ("daily_posts"."retraction_reason" is null or "daily_posts"."retraction_reason" in ('deleted', 'withdrawn')))
);
--> statement-breakpoint
CREATE TABLE "organic_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"community_id" uuid NOT NULL,
	"organic_user_id" uuid NOT NULL,
	"member_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "contributions" ALTER COLUMN "telegram_message_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "members" ALTER COLUMN "telegram_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "daily_post_reach" ADD CONSTRAINT "daily_post_reach_daily_post_id_daily_posts_id_fk" FOREIGN KEY ("daily_post_id") REFERENCES "public"."daily_posts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_posts" ADD CONSTRAINT "daily_posts_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_posts" ADD CONSTRAINT "daily_posts_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_posts" ADD CONSTRAINT "daily_posts_contribution_id_contributions_id_fk" FOREIGN KEY ("contribution_id") REFERENCES "public"."contributions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_posts" ADD CONSTRAINT "daily_posts_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_posts" ADD CONSTRAINT "daily_posts_earlier_copy_of_contributions_id_fk" FOREIGN KEY ("earlier_copy_of") REFERENCES "public"."contributions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_posts" ADD CONSTRAINT "daily_posts_earlier_copy_scanned_to_contributions_id_fk" FOREIGN KEY ("earlier_copy_scanned_to") REFERENCES "public"."contributions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organic_members" ADD CONSTRAINT "organic_members_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organic_members" ADD CONSTRAINT "organic_members_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "daily_post_reach_measured" ON "daily_post_reach" USING btree ("daily_post_id","measured_at");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_posts_key" ON "daily_posts" USING btree ("community_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_posts_contribution" ON "daily_posts" USING btree ("contribution_id");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_posts_member_day" ON "daily_posts" USING btree ("member_id","local_date");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_posts_x_post" ON "daily_posts" USING btree ("community_id","x_post_id");--> statement-breakpoint
CREATE INDEX "daily_posts_x_author" ON "daily_posts" USING btree ("community_id","x_author_id");--> statement-breakpoint
CREATE UNIQUE INDEX "organic_members_user" ON "organic_members" USING btree ("community_id","organic_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "organic_members_member" ON "organic_members" USING btree ("member_id");--> statement-breakpoint
CREATE INDEX "reward_decisions_allocation_revision" ON "reward_decisions" USING btree ("contribution_id","revision") WHERE "reward_decisions"."affects_allocation";--> statement-breakpoint
CREATE UNIQUE INDEX "tasks_daily_post_day" ON "tasks" USING btree ("community_id","opens_at") WHERE "tasks"."kind" = 'open' and "tasks"."target_url" is null and "tasks"."telegram_message_id" is null;