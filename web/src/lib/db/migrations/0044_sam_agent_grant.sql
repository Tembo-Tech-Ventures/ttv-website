CREATE TABLE `sam_agent_grant` (
	`id` text PRIMARY KEY NOT NULL,
	`purpose` text NOT NULL,
	`jti` text NOT NULL,
	`tokenHash` text NOT NULL,
	`samProjectId` text NOT NULL,
	`samUserId` text NOT NULL,
	`samProfileId` text NOT NULL,
	`samSubject` text NOT NULL,
	`samTaskId` text,
	`samWorkspaceId` text,
	`samAgentSessionId` text,
	`samChatSessionId` text,
	`samTriggeredBy` text,
	`scopes` text NOT NULL,
	`tokenIssuedAt` integer NOT NULL,
	`createdAt` integer NOT NULL,
	`expiresAt` integer NOT NULL,
	`revokedAt` integer,
	`lastUsedAt` integer,
	`useCount` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "sam_agent_grant_purpose_check" CHECK("sam_agent_grant"."purpose" in ('feedback-triage')),
	CONSTRAINT "sam_agent_grant_time_check" CHECK("sam_agent_grant"."expiresAt" > "sam_agent_grant"."createdAt")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sam_agent_grant_jti_unique` ON `sam_agent_grant` (`jti`);--> statement-breakpoint
CREATE UNIQUE INDEX `sam_agent_grant_tokenHash_unique` ON `sam_agent_grant` (`tokenHash`);--> statement-breakpoint
CREATE INDEX `sam_agent_grant_sam_user_idx` ON `sam_agent_grant` (`purpose`,`samUserId`,`createdAt`);--> statement-breakpoint
ALTER TABLE `feedback` ADD `handledByAgentGrantId` text;