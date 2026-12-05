ALTER TABLE `jobs` ADD `unique_key` varchar(255);--> statement-breakpoint
ALTER TABLE `jobs` ADD CONSTRAINT `jobs_unique_key_idx` UNIQUE(`name`,`unique_key`);