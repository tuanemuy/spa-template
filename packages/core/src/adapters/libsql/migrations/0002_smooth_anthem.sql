CREATE TABLE `sync_state` (
	`key` text PRIMARY KEY NOT NULL,
	`value` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `todos` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `todos` ADD `sync_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_todos_sync_seq` ON `todos` (`sync_seq`);