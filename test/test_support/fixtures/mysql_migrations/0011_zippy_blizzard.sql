ALTER TABLE `audits` MODIFY COLUMN `changes` longtext;--> statement-breakpoint
ALTER TABLE `broadcasts` MODIFY COLUMN `data` longtext NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` MODIFY COLUMN `payload` longtext NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` MODIFY COLUMN `last_error` longtext;--> statement-breakpoint
ALTER TABLE `kv_entries` MODIFY COLUMN `value` longtext NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` MODIFY COLUMN `data` longtext NOT NULL;