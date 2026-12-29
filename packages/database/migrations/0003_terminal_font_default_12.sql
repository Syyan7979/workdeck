CREATE TABLE `__new_terminals` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`directory_mode` text NOT NULL,
	`cwd` text NOT NULL,
	`worktree_id` text,
	`branch` text,
	`base_ref` text,
	`runtime` text NOT NULL,
	`startup_command` text,
	`tmux_session_name` text NOT NULL,
	`font_px` integer DEFAULT 12 NOT NULL,
	`desired_state` text NOT NULL,
	`lifecycle` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`exited_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worktree_id`) REFERENCES `worktrees`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "terminals_directory_mode_check" CHECK("directory_mode" IN ('root', 'auto', 'custom')),
	CONSTRAINT "terminals_runtime_check" CHECK("runtime" IN ('shell', 'claude', 'opencode', 'custom'))
);
--> statement-breakpoint
INSERT INTO `__new_terminals` (
	`id`, `project_id`, `name`, `directory_mode`, `cwd`, `worktree_id`, `branch`,
	`base_ref`, `runtime`, `startup_command`, `tmux_session_name`, `font_px`,
	`desired_state`, `lifecycle`, `created_at`, `updated_at`, `exited_at`
)
SELECT
	`id`, `project_id`, `name`, `directory_mode`, `cwd`, `worktree_id`, `branch`,
	`base_ref`, `runtime`, `startup_command`, `tmux_session_name`, `font_px`,
	`desired_state`, `lifecycle`, `created_at`, `updated_at`, `exited_at`
FROM `terminals`;
--> statement-breakpoint
DROP TABLE `terminals`;
--> statement-breakpoint
ALTER TABLE `__new_terminals` RENAME TO `terminals`;
--> statement-breakpoint
CREATE UNIQUE INDEX `terminals_project_tmux_session_unique` ON `terminals` (`project_id`,`tmux_session_name`);
