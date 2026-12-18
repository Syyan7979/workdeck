CREATE TABLE `activity` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`terminal_id` text,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`detail` text,
	`observed_at` text NOT NULL,
	`read_at` text,
	`source` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`state_snapshot` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `activity_project_observed_at_idx` ON `activity` (`project_id`,`observed_at`);--> statement-breakpoint
CREATE INDEX `activity_unread_idx` ON `activity` (`project_id`) WHERE read_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `activity_project_dedupe_key_unique` ON `activity` (`project_id`,`dedupe_key`);--> statement-breakpoint
CREATE TABLE `artifact_roots` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`terminal_id` text,
	`host_id` text NOT NULL,
	`canonical_path` text NOT NULL,
	`discovery_enabled` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`terminal_id` text,
	`terminal_name_snapshot` text,
	`host_id` text NOT NULL,
	`canonical_path` text NOT NULL,
	`display_name` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`mime` text,
	`source` text NOT NULL,
	`registered_at` text NOT NULL,
	`modified_at` text,
	`sha256` text,
	`availability` text DEFAULT 'available' NOT NULL,
	`last_verified_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "artifacts_source_check" CHECK("artifacts"."source" IN ('registered', 'discovered')),
	CONSTRAINT "artifacts_availability_check" CHECK("artifacts"."availability" IN ('available', 'missing', 'changed', 'unreachable', 'denied'))
);
--> statement-breakpoint
CREATE INDEX `artifacts_project_registered_at_idx` ON `artifacts` (`project_id`,`registered_at`);--> statement-breakpoint
CREATE INDEX `artifacts_project_terminal_idx` ON `artifacts` (`project_id`,`terminal_id`);--> statement-breakpoint
CREATE INDEX `artifacts_project_source_idx` ON `artifacts` (`project_id`,`source`);--> statement-breakpoint
CREATE UNIQUE INDEX `artifacts_host_project_path_unique` ON `artifacts` (`host_id`,`project_id`,`canonical_path`);--> statement-breakpoint
CREATE TABLE `hosts` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`label` text NOT NULL,
	`hostname` text,
	`port` integer,
	`username` text,
	`auth_kind` text,
	`credential_ref` text,
	`trusted_host_key_ref` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "hosts_kind_check" CHECK("hosts"."kind" IN ('local', 'ssh'))
);
--> statement-breakpoint
CREATE TABLE `operations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text,
	`idempotency_key` text NOT NULL,
	`operation_type` text NOT NULL,
	`request_fingerprint` text NOT NULL,
	`state` text NOT NULL,
	`result_ref` text,
	`safe_error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	CONSTRAINT "operations_state_check" CHECK("operations"."state" IN ('pending', 'running', 'succeeded', 'failed'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `operations_idempotency_key_unique` ON `operations` (`idempotency_key`);--> statement-breakpoint
CREATE TABLE `preferences` (
	`user_id` text PRIMARY KEY NOT NULL,
	`sounds` integer DEFAULT 1 NOT NULL,
	`push_enabled` integer DEFAULT 0 NOT NULL,
	`updated_at` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`host_id` text NOT NULL,
	`name` text NOT NULL,
	`root_path` text NOT NULL,
	`canonical_repo_id` text,
	`tmux_namespace` text NOT NULL,
	`selected_terminal_id` text,
	`lifecycle` text DEFAULT 'active' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_opened_at` text,
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_tmux_namespace_unique` ON `projects` (`tmux_namespace`);--> statement-breakpoint
CREATE TABLE `push_subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`endpoint` text NOT NULL,
	`keys_encrypted` text,
	`created_at` text NOT NULL,
	`revoked_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `push_subscriptions_endpoint_unique` ON `push_subscriptions` (`endpoint`);--> statement-breakpoint
CREATE TABLE `terminals` (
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
	`font_px` integer DEFAULT 14 NOT NULL,
	`desired_state` text NOT NULL,
	`lifecycle` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`exited_at` text,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worktree_id`) REFERENCES `worktrees`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "terminals_directory_mode_check" CHECK("terminals"."directory_mode" IN ('root', 'auto', 'custom')),
	CONSTRAINT "terminals_runtime_check" CHECK("terminals"."runtime" IN ('shell', 'claude', 'opencode', 'custom'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `terminals_project_tmux_session_unique` ON `terminals` (`project_id`,`tmux_session_name`);--> statement-breakpoint
CREATE TABLE `worktrees` (
	`id` text PRIMARY KEY NOT NULL,
	`host_id` text NOT NULL,
	`repo_common_dir` text NOT NULL,
	`path` text NOT NULL,
	`branch_ref` text,
	`created_by_workdeck` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`host_id`) REFERENCES `hosts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `worktrees_host_path_unique` ON `worktrees` (`host_id`,`path`);