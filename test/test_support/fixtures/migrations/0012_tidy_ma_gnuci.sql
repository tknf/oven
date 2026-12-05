ALTER TABLE `jobs` ADD `unique_key` text;--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_unique_key_idx` ON `jobs` (`name`,`unique_key`);