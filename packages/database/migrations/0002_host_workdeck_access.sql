ALTER TABLE `hosts` ADD `workdeck_access_enabled` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `hosts` ADD `workdeck_access_generation` integer DEFAULT 0 NOT NULL;
