CREATE TABLE `panel_versions` (
	`panel` text NOT NULL,
	`n` integer NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`height` integer NOT NULL,
	`sha256` text NOT NULL,
	`bytes` integer NOT NULL,
	`manifest` text NOT NULL,
	`kit` integer,
	`uses` text,
	`glance` text,
	`note` text,
	`made_by` text NOT NULL,
	`model` text,
	`member_id` text,
	`member_name` text,
	`at` integer NOT NULL,
	PRIMARY KEY(`panel`, `n`),
	FOREIGN KEY (`panel`) REFERENCES `panels`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `panels` (
	`id` text PRIMARY KEY NOT NULL,
	`place` text NOT NULL,
	`device_id` text,
	`panel_id` text NOT NULL,
	`live` integer,
	`draft` integer,
	`memory` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `panels_place_panel` ON `panels` (`place`,`panel_id`);