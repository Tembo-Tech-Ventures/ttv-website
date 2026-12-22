import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { relations, sql } from "drizzle-orm";
import { createId } from "@paralleldrive/cuid2";
import type { drizzle } from "drizzle-orm/d1";
import {
  CALL_PROPOSAL_PURPOSES, CALL_PROPOSAL_STATES, MEETING_CONSENT_ANSWERS, MEETING_END_REASONS, MEETING_PURPOSES,
  MEETING_RECORDING_POLICIES, MEETING_RECORDING_STATES, MEETING_SEAT_ROLES, MEETING_SEAT_STATES, MEETING_STATES,
} from "../meetings/rules";

export type Database = ReturnType<
  typeof drizzle<typeof import("@/lib/db/schema")>
>;

// ─── Helpers ───────────────────────────────────────────────

const cuid = (name: string) =>
  text(name)
    .primaryKey()
    .$defaultFn(() => createId());

const timestamps = {
  createdAt: integer("createdAt", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
  updatedAt: integer("updatedAt", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`)
    .$onUpdateFn(() => new Date()),
};

// ─── User (matches better-auth expected schema) ────────────

export const user = sqliteTable("user", {
  id: cuid("id"),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("emailVerified", { mode: "boolean" })
    .notNull()
    .default(false),
  image: text("image"),
  ...timestamps,
}, (table) => [
  // Channel mentions (@Full Name) resolve people by name, case-insensitively (migration 0032).
  index("user_name_lower_idx").on(sql`lower(${table.name})`),
]);

export const userRelations = relations(user, ({ many, one }) => ({
  accounts: many(account),
  sessions: many(session),
  personalAccessTokens: many(personalAccessToken),
  userRoles: many(userRole),
  files: many(file),
  programRoles: many(programRole),
  programApplications: many(programApplication),
  chatSessions: many(chatSession),
  chatMessages: many(chatMessage),
  studentProfile: one(studentProfile),
}));

// ─── Platform rollout flags ──────────────────────────────

export const featureFlag = sqliteTable(
  "feature_flag",
  {
    key: text("key").primaryKey(),
    audience: text("audience", { enum: ["OFF", "STAFF", "ALL"] })
      .notNull()
      .default("OFF"),
    updatedAt: timestamps.updatedAt,
    updatedBy: text("updatedBy").references(() => user.id, { onDelete: "set null" }),
  },
  (table) => [
    check("feature_flag_audience_check", sql`${table.audience} IN ('OFF', 'STAFF', 'ALL')`),
  ]
);

// ─── Onboarding (src/lib/onboarding/README.md) ─────────────
// Timestamps are epoch milliseconds, like attention, and are written by the
// domain. Intents choose routing and copy only; capabilitiesFor never reads them.

export const memberIntent = sqliteTable("member_intent", {
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  intent: text("intent", { enum: ["MEMBER", "MENTOR", "INSTITUTION", "EXPLORING"] }).notNull(),
  createdAt: integer("createdAt").notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.intent] }),
  check("member_intent_intent_check", sql`${table.intent} IN ('MEMBER','MENTOR','INSTITUTION','EXPLORING')`),
  check("member_intent_time_check", sql`${table.createdAt} >= 0`),
]);

/** NEW only for accounts created while onboarding is open; no row means an account from before rollout. */
export const memberOnboarding = sqliteTable("member_onboarding", {
  userId: text("userId").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  stage: text("stage", { enum: ["NEW", "DONE"] }).notNull(),
  completedAt: integer("completedAt"),
  promptDismissedAt: integer("promptDismissedAt"),
  createdAt: integer("createdAt").notNull(),
  updatedAt: integer("updatedAt").notNull(),
}, (table) => [
  check("member_onboarding_stage_check", sql`${table.stage} IN ('NEW','DONE')`),
  check("member_onboarding_done_check", sql`${table.stage} = 'DONE' OR (${table.completedAt} IS NULL AND ${table.promptDismissedAt} IS NULL)`),
  check("member_onboarding_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt}`),
]);

/** A request for a global MENTOR or INSTITUTION role. decidedBy is audit-only and never reaches the requester. */
export const accessRequest = sqliteTable("access_request", {
  id: cuid("id"),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["MENTOR", "INSTITUTION"] }).notNull(),
  status: text("status", { enum: ["PENDING", "APPROVED", "DECLINED", "WITHDRAWN"] }).notNull().default("PENDING"),
  note: text("note").notNull(),
  organisation: text("organisation"),
  organisationRole: text("organisationRole"),
  link: text("link"),
  scopeAcknowledgedAt: integer("scopeAcknowledgedAt"),
  decisionId: text("decisionId"),
  /** Set by the withdrawal itself, so the statements batched with it act only for that call. */
  withdrawalId: text("withdrawalId"),
  decisionMessage: text("decisionMessage"),
  decidedBy: text("decidedBy").references(() => user.id, { onDelete: "set null" }),
  decidedAt: integer("decidedAt"),
  requesterSeenAt: integer("requesterSeenAt"),
  createdAt: integer("createdAt").notNull(),
  updatedAt: integer("updatedAt").notNull(),
}, (table) => [
  uniqueIndex("access_request_pending_idx").on(table.userId, table.role).where(sql`${table.status} = 'PENDING'`),
  uniqueIndex("access_request_decision_idx").on(table.decisionId).where(sql`${table.decisionId} IS NOT NULL`),
  index("access_request_queue_idx").on(table.status, table.createdAt),
  index("access_request_user_idx").on(table.userId, table.role, table.createdAt),
  check("access_request_role_check", sql`${table.role} IN ('MENTOR','INSTITUTION')`),
  check("access_request_status_check", sql`${table.status} IN ('PENDING','APPROVED','DECLINED','WITHDRAWN')`),
  check("access_request_note_check", sql`length(trim(${table.note})) >= 20 AND length(${table.note}) <= 600`),
  check("access_request_institution_check", sql`${table.role} <> 'INSTITUTION' OR (${table.organisation} IS NOT NULL AND ${table.scopeAcknowledgedAt} IS NOT NULL)`),
  check("access_request_mentor_check", sql`${table.role} <> 'MENTOR' OR (${table.organisation} IS NULL AND ${table.organisationRole} IS NULL AND ${table.scopeAcknowledgedAt} IS NULL)`),
  check("access_request_organisation_check", sql`${table.organisation} IS NULL OR (length(trim(${table.organisation})) > 0 AND length(${table.organisation}) <= 200)`),
  check("access_request_organisation_role_check", sql`${table.organisationRole} IS NULL OR (length(trim(${table.organisationRole})) > 0 AND length(${table.organisationRole}) <= 200)`),
  check("access_request_link_check", sql`${table.link} IS NULL OR length(${table.link}) <= 2048`),
  check("access_request_decided_check", sql`(${table.status} IN ('APPROVED','DECLINED')) = (${table.decidedAt} IS NOT NULL)`),
  check("access_request_message_check", sql`${table.decisionMessage} IS NULL OR (${table.status} IN ('APPROVED','DECLINED') AND length(trim(${table.decisionMessage})) > 0 AND length(${table.decisionMessage}) <= 600)`),
  check("access_request_withdrawal_check", sql`${table.withdrawalId} IS NULL OR ${table.status} = 'WITHDRAWN'`),
  check("access_request_seen_check", sql`${table.requesterSeenAt} IS NULL OR ${table.status} IN ('APPROVED','DECLINED')`),
  check("access_request_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt}`),
]);

// ─── Attention ───────────────────────────────────────────

/** Attention timestamps are wire-format epoch milliseconds, not Unix seconds. */
export const attentionItem = sqliteTable("attention_item", {
  id: cuid("id"),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  eventKey: text("eventKey").notNull(),
  kind: text("kind").notNull(),
  space: text("space", { enum: ["cohort", "community", "mentoring", "discover", "admin", "profile"] }).notNull(),
  category: text("category", { enum: ["mentions", "requests", "updates"] }).notNull(),
  subjectKind: text("subjectKind").notNull(),
  subjectId: text("subjectId").notNull(),
  subjectHref: text("subjectHref").notNull(),
  subjectLabel: text("subjectLabel").notNull(),
  actorId: text("actorId").references(() => user.id, { onDelete: "set null" }),
  summary: text("summary").notNull(),
  createdAt: integer("createdAt").notNull(),
  readAt: integer("readAt"),
}, table => [
  uniqueIndex("attention_item_user_event_idx").on(table.userId, table.eventKey),
  index("attention_item_unread_idx").on(table.userId, table.readAt, table.space),
  index("attention_item_page_idx").on(table.userId, table.createdAt, table.id),
  index("attention_item_filter_page_idx").on(table.userId, table.category, table.createdAt, table.id),
  check("attention_item_space_check", sql`${table.space} IN ('cohort','community','mentoring','discover','admin','profile')`),
  check("attention_item_category_check", sql`${table.category} IN ('mentions','requests','updates')`),
  check("attention_item_time_check", sql`${table.createdAt} >= 0 AND (${table.readAt} IS NULL OR ${table.readAt} >= ${table.createdAt})`),
]);

// ─── Account (matches better-auth expected schema) ─────────

export const account = sqliteTable("account", {
  id: cuid("id"),
  accountId: text("accountId").notNull(),
  providerId: text("providerId").notNull(),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("accessToken"),
  refreshToken: text("refreshToken"),
  idToken: text("idToken"),
  accessTokenExpiresAt: integer("accessTokenExpiresAt", { mode: "timestamp" }),
  refreshTokenExpiresAt: integer("refreshTokenExpiresAt", {
    mode: "timestamp",
  }),
  scope: text("scope"),
  password: text("password"),
  ...timestamps,
});

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, { fields: [account.userId], references: [user.id] }),
}));

// ─── Session (matches better-auth expected schema) ─────────

export const session = sqliteTable("session", {
  id: cuid("id"),
  expiresAt: integer("expiresAt", { mode: "timestamp" }).notNull(),
  token: text("token").notNull().unique(),
  ipAddress: text("ipAddress"),
  userAgent: text("userAgent"),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  ...timestamps,
});

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, { fields: [session.userId], references: [user.id] }),
}));

// ─── Personal Access Token ─────────────────────────────────

export const personalAccessToken = sqliteTable(
  "personal_access_token",
  {
    id: cuid("id"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenHash: text("tokenHash").notNull().unique(),
    tokenPrefix: text("tokenPrefix").notNull(),
    label: text("label").notNull(),
    scopes: text("scopes").notNull(),
    expiresAt: integer("expiresAt", { mode: "timestamp" }).notNull(),
    lastUsedAt: integer("lastUsedAt", { mode: "timestamp" }),
    revokedAt: integer("revokedAt", { mode: "timestamp" }),
    ...timestamps,
  },
  (table) => [
    index("personal_access_token_userId_idx").on(table.userId),
    index("personal_access_token_expiresAt_idx").on(table.expiresAt),
  ],
);

export const personalAccessTokenRelations = relations(
  personalAccessToken,
  ({ one }) => ({
    user: one(user, {
      fields: [personalAccessToken.userId],
      references: [user.id],
    }),
  }),
);

// ─── Verification (matches better-auth expected schema) ───

export const verification = sqliteTable("verification", {
  id: cuid("id"),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expiresAt", { mode: "timestamp" }).notNull(),
  ...timestamps,
});

// ─── Role ──────────────────────────────────────────────────

export const role = sqliteTable("Roles", {
  id: cuid("id"),
  name: text("name").notNull().unique(),
  ...timestamps,
});

export const roleRelations = relations(role, ({ many }) => ({
  userRoles: many(userRole),
}));

// ─── UserRole ──────────────────────────────────────────────

export const userRole = sqliteTable(
  "UserRoles",
  {
    id: cuid("id"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    roleId: text("roleId")
      .notNull()
      .references(() => role.id, { onDelete: "cascade" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("UserRoles_userId_roleId_unique").on(
      table.userId,
      table.roleId,
    ),
  ],
);

export const userRoleRelations = relations(userRole, ({ one }) => ({
  user: one(user, { fields: [userRole.userId], references: [user.id] }),
  role: one(role, { fields: [userRole.roleId], references: [role.id] }),
}));

// ─── File ──────────────────────────────────────────────────

export const file = sqliteTable("file", {
  id: cuid("id"),
  name: text("name").notNull(),
  type: text("type").notNull(),
  size: integer("size").notNull(),
  path: text("path").notNull(),
  ownerId: text("ownerId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  ...timestamps,
});

export const fileRelations = relations(file, ({ one }) => ({
  owner: one(user, { fields: [file.ownerId], references: [user.id] }),
}));

// ─── Curriculum ────────────────────────────────────────────

export const curriculum = sqliteTable("curriculum", {
  id: cuid("id"),
  title: text("title").notNull(),
  description: text("description").notNull(),
  ...timestamps,
});

export const curriculumRelations = relations(curriculum, ({ many }) => ({
  programs: many(program),
}));

// ─── Program ───────────────────────────────────────────────

export const program = sqliteTable("program", {
  id: cuid("id"),
  name: text("name").notNull(),
  description: text("description").notNull(),
  curriculumId: text("curriculumId")
    .notNull()
    .references(() => curriculum.id),
  startDate: integer("startDate", { mode: "timestamp" }),
  endDate: integer("endDate", { mode: "timestamp" }),
  applicationsOpen: integer("applicationsOpen", { mode: "boolean" })
    .notNull()
    .default(false),
  ...timestamps,
});

export const programRelations = relations(program, ({ one, many }) => ({
  curriculum: one(curriculum, {
    fields: [program.curriculumId],
    references: [curriculum.id],
  }),
  programRoles: many(programRole),
  programApplications: many(programApplication),
  recordings: many(recording),
  recordingImportSources: many(recordingImportSource),
}));

// ─── ProgramRole ───────────────────────────────────────────

export const programRole = sqliteTable(
  "programRole",
  {
    id: cuid("id"),
    programId: text("programId")
      .notNull()
      .references(() => program.id),
    userId: text("userId")
      .notNull()
      .references(() => user.id),
    name: text("name", { enum: ["INSTRUCTOR", "TA", "MENTOR"] }).notNull(),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("programRole_programId_userId_name_unique").on(
      table.programId,
      table.userId,
      table.name,
    ),
    index("programRole_userId_programId_name_idx").on(table.userId, table.programId, table.name),
    check("programRole_name_check", sql`${table.name} IN ('INSTRUCTOR', 'TA', 'MENTOR')`),
  ],
);

export const programRoleRelations = relations(programRole, ({ one }) => ({
  program: one(program, {
    fields: [programRole.programId],
    references: [program.id],
  }),
  user: one(user, { fields: [programRole.userId], references: [user.id] }),
}));

// ─── ProgramPartner ────────────────────────────────────────

export const programPartner = sqliteTable("programPartner", {
  id: cuid("id"),
  name: text("name").notNull(),
  ...timestamps,
});

export const programPartnerRelations = relations(
  programPartner,
  ({ many }) => ({
    programApplications: many(programApplication),
  }),
);

// ─── ProgramApplication ────────────────────────────────────

export const programApplication = sqliteTable(
  "programApplication",
  {
    id: cuid("id"),
    programId: text("programId").references(() => program.id),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    partnerId: text("partnerId").references(() => programPartner.id),
    status: text("status", {
      enum: ["PENDING", "APPROVED", "REJECTED", "AUDIT", "COMPLETED"],
    })
      .notNull()
      .default("PENDING"),
    application: text("application").notNull(),
    completedAt: integer("completedAt", { mode: "timestamp" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("programApplication_programId_userId_unique").on(
      table.programId,
      table.userId,
    ),
    index("programApplication_userId_programId_status_idx").on(table.userId, table.programId, table.status),
  ],
);

export const programApplicationRelations = relations(
  programApplication,
  ({ one }) => ({
    program: one(program, {
      fields: [programApplication.programId],
      references: [program.id],
    }),
    user: one(user, {
      fields: [programApplication.userId],
      references: [user.id],
    }),
    partner: one(programPartner, {
      fields: [programApplication.partnerId],
      references: [programPartner.id],
    }),
  }),
);

// ─── Recording ─────────────────────────────────────────────

/** A recording's audience: its cohort, a direct conversation, the community, or admins only. */
export const RECORDING_ACCESS_SCOPES = ["COHORT", "DIRECT", "COMMUNITY", "ADMIN_ONLY"] as const;

export const recording = sqliteTable("recording", {
  id: cuid("id"),
  programId: text("programId").references(() => program.id),
  title: text("title").notNull(),
  description: text("description"),
  driveFileId: text("driveFileId").unique(),
  r2VideoKey: text("r2VideoKey"),
  r2AudioKey: text("r2AudioKey"),
  durationSeconds: integer("durationSeconds"),
  fileSizeBytes: integer("fileSizeBytes"),
  recordedAt: integer("recordedAt", { mode: "timestamp" }),
  processingStatus: text("processingStatus", {
    enum: [
      "pending",
      "queued",
      "downloading",
      "extracting_audio",
      "transcribing",
      "embedding",
      "complete",
      "failed",
    ],
  })
    .notNull()
    .default("pending"),
  processingError: text("processingError"),
  transcriptText: text("transcriptText"),
  transcriptVtt: text("transcriptVtt"),
  /**
   * Who may watch it and read its transcript (lib/recordings/access.ts). Migration 0042's triggers
   * allow only these values, and keep a COHORT or ADMIN_ONLY recording's scope following its cohort.
   */
  accessScope: text("accessScope", { enum: RECORDING_ACCESS_SCOPES }).notNull().default("ADMIN_ONLY"),
  /** Deleted: nobody may watch it or read it, admins included. */
  deletedAt: integer("deletedAt", { mode: "timestamp" }),
  /** Hidden: only admins and the cohort's instructors and TAs may watch it or read it. */
  hiddenAt: integer("hiddenAt", { mode: "timestamp" }),
  /** The call it was recorded in (migration 0043). */
  meetingId: text("meetingId").references((): AnySQLiteColumn => meeting.id, { onDelete: "set null" }),
  /** A DIRECT recording's conversation, or a COMMUNITY recording's channel: who may watch it (lib/recordings/access.ts). */
  channelId: text("channelId").references((): AnySQLiteColumn => channel.id, { onDelete: "set null" }),
  /**
   * Set on every insert by this Worker, which always names the scope: only a row a Worker from
   * before migration 0043 inserted has none, and the database then puts it in its cohort (0043's
   * trigger). Without it an explicit ADMIN_ONLY with a cohort could not be told from an omitted scope.
   */
  scopeChosen: integer("scopeChosen", { mode: "boolean" }).$defaultFn(() => true),
  ...timestamps,
}, (table) => [
  index("recording_program_idx").on(table.programId),
  index("recording_meetingId_idx").on(table.meetingId).where(sql`${table.meetingId} IS NOT NULL`),
  index("recording_channelId_idx").on(table.channelId).where(sql`${table.channelId} IS NOT NULL`),
]);

export const recordingRelations = relations(recording, ({ one, many }) => ({
  program: one(program, {
    fields: [recording.programId],
    references: [program.id],
  }),
  segments: many(transcriptSegment),
}));

// ─── RecordingImportSource ─────────────────────────────────

export const recordingImportSource = sqliteTable("recording_import_source", {
  id: cuid("id"),
  programId: text("programId")
    .notNull()
    .references(() => program.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  driveFolderId: text("driveFolderId").notNull(),
  filenameContains: text("filenameContains"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  lastSyncedAt: integer("lastSyncedAt", { mode: "timestamp" }),
  lastError: text("lastError"),
  ...timestamps,
});

export const recordingImportSourceRelations = relations(
  recordingImportSource,
  ({ one }) => ({
    program: one(program, {
      fields: [recordingImportSource.programId],
      references: [program.id],
    }),
  }),
);

// ─── Observability ─────────────────────────────────────────

export const errorEvent = sqliteTable(
  "errorEvent",
  {
    id: cuid("id"),
    signature: text("signature").notNull(),
    source: text("source", {
      enum: ["request", "queue", "cron", "import", "pipeline"],
    }).notNull(),
    route: text("route").notNull(),
    message: text("message").notNull(),
    level: text("level", { enum: ["error", "warning"] })
      .notNull()
      .default("error"),
    count: integer("count").notNull().default(1),
    firstSeenAt: integer("firstSeenAt", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    lastSeenAt: integer("lastSeenAt", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
    lastVersion: text("lastVersion").notNull(),
    lastNotifiedAt: integer("lastNotifiedAt", { mode: "timestamp" }),
    notifiedCount: integer("notifiedCount").notNull().default(0),
  },
  (table) => [
    uniqueIndex("errorEvent_signature_unique").on(table.signature),
    index("errorEvent_lastSeenAt_idx").on(table.lastSeenAt),
    check(
      "errorEvent_source_check",
      sql`${table.source} in ('request', 'queue', 'cron', 'import', 'pipeline')`,
    ),
    check(
      "errorEvent_level_check",
      sql`${table.level} in ('error', 'warning')`,
    ),
    check(
      "errorEvent_message_length_check",
      sql`length(${table.message}) <= 500`,
    ),
    check("errorEvent_count_check", sql`${table.count} >= 1`),
    check("errorEvent_notifiedCount_check", sql`${table.notifiedCount} >= 0`),
  ],
);

export const platformAlert = sqliteTable(
  "platformAlert",
  {
    id: cuid("id"),
    kind: text("kind", {
      enum: [
        "error.new",
        "error.spike",
        "recording.failed",
        "import.error",
        "health.degraded",
      ],
    }).notNull(),
    subject: text("subject").notNull(),
    idempotencyKey: text("idempotencyKey").notNull(),
    payload: text("payload").notNull(),
    status: text("status", { enum: ["pending", "sent"] })
      .notNull()
      .default("pending"),
    sentAt: integer("sentAt", { mode: "timestamp" }),
    attempts: integer("attempts").notNull().default(0),
    createdAt: integer("createdAt", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    uniqueIndex("platformAlert_idempotencyKey_unique").on(table.idempotencyKey),
    index("platformAlert_status_attempts_idx").on(table.status, table.attempts),
    check(
      "platformAlert_kind_check",
      sql`${table.kind} in ('error.new', 'error.spike', 'recording.failed', 'import.error', 'health.degraded')`,
    ),
    check(
      "platformAlert_status_check",
      sql`${table.status} in ('pending', 'sent')`,
    ),
    check(
      "platformAlert_attempts_check",
      sql`${table.attempts} between 0 and 5`,
    ),
  ],
);

// ─── TranscriptSegment ─────────────────────────────────────

export const transcriptSegment = sqliteTable("transcript_segment", {
  id: cuid("id"),
  recordingId: text("recordingId")
    .notNull()
    .references(() => recording.id, { onDelete: "cascade" }),
  startTime: real("startTime").notNull(),
  endTime: real("endTime").notNull(),
  speaker: text("speaker"),
  text: text("text").notNull(),
  chunkIndex: integer("chunkIndex"),
  vectorId: text("vectorId"),
  createdAt: integer("createdAt", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [index("transcript_segment_recording_time_idx").on(table.recordingId, table.startTime, table.id)]);

export const transcriptSegmentRelations = relations(
  transcriptSegment,
  ({ one }) => ({
    recording: one(recording, {
      fields: [transcriptSegment.recordingId],
      references: [recording.id],
    }),
  }),
);

// ─── ChatSession ───────────────────────────────────────────

export const chatSession = sqliteTable(
  "chat_session",
  {
    id: cuid("id"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    ...timestamps,
  },
  (table) => [
    index("chat_session_userId_updatedAt_idx").on(
      table.userId,
      table.updatedAt,
    ),
  ],
);

export const chatSessionRelations = relations(chatSession, ({ one, many }) => ({
  user: one(user, { fields: [chatSession.userId], references: [user.id] }),
  messages: many(chatMessage),
}));

// ─── ChatMessage ───────────────────────────────────────────

export const chatMessage = sqliteTable("chat_message", {
  id: cuid("id"),
  sessionId: text("sessionId").references(() => chatSession.id, {
    onDelete: "cascade",
  }),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  content: text("content").notNull(),
  citations: text("citations"),
  createdAt: integer("createdAt", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
}, (table) => [
  // Serves a conversation's transcript, Recent's message counts and the
  // empty-conversation check in saveChatExchange.
  index("chat_message_sessionId_createdAt_idx").on(table.sessionId, table.createdAt),
]);

export const chatMessageRelations = relations(chatMessage, ({ one }) => ({
  session: one(chatSession, {
    fields: [chatMessage.sessionId],
    references: [chatSession.id],
  }),
  user: one(user, { fields: [chatMessage.userId], references: [user.id] }),
}));

// ─── StudentProfile ───────────────────────────────────────

export const studentProfile = sqliteTable(
  "studentProfile",
  {
    id: cuid("id"),
    userId: text("userId")
      .notNull()
      .unique()
      .references(() => user.id, { onDelete: "cascade" }),
    handle: text("handle").notNull().unique(),
    opportunityGoals: text("opportunityGoals").notNull().default(""),
    rotationSeed: integer("rotationSeed").notNull().default(0),
    // Saved profiles are visible to signed-in people unless suspended or held.
    // PUBLISHED opts valid cohort graduates into the public website only.
    status: text("status", {
      enum: ["DRAFT", "PUBLISHED", "SUSPENDED"],
    })
      .notNull()
      .default("DRAFT"),
    // The status an admin's pause (SUSPENDED) interrupted, so restoring it never lists someone who
    // had taken themselves off the public website. Null unless suspended.
    suspendedFrom: text("suspendedFrom", { enum: ["DRAFT", "PUBLISHED"] }),
    headline: text("headline"),
    bio: text("bio"),
    location: text("location"),
    country: text("country"),
    skills: text("skills"),
    openToFreelance: integer("openToFreelance", { mode: "boolean" })
      .notNull()
      .default(false),
    openToRoles: integer("openToRoles", { mode: "boolean" })
      .notNull()
      .default(false),
    githubLogin: text("githubLogin"),
    portfolioUrl: text("portfolioUrl"),
    linkedinUrl: text("linkedinUrl"),
    publishedAt: integer("publishedAt", { mode: "timestamp" }),
    contentVersion: integer("contentVersion").notNull().default(0),
    publicName: text("publicName"),
    publicAvatarUrl: text("publicAvatarUrl"),
    moderationOutcome: text("moderationOutcome", {
      enum: ["pass", "hold", "error"],
    }),
    moderationFlags: text("moderationFlags"),
    moderationScores: text("moderationScores"),
    moderationCheckedAt: integer("moderationCheckedAt", { mode: "timestamp" }),
    moderationReviewRequired: integer("moderationReviewRequired", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
    ...timestamps,
  },
  (table) => [
    index("studentProfile_directory_idx").on(
      table.status,
      table.handle,
      table.userId,
    ),
  ],
);

export const studentProfileRelations = relations(
  studentProfile,
  ({ one, many }) => ({
    user: one(user, {
      fields: [studentProfile.userId],
      references: [user.id],
    }),
    work: many(communityJourney),
    contacts: many(profileContact),
    projectInterests: many(projectInterest),
    posts: many(blogPost),
  }),
);

// ─── ProfileContact ───────────────────────────────────────

export const profileContact = sqliteTable("profileContact", {
  id: cuid("id"),
  profileId: text("profileId")
    .notNull()
    .references(() => studentProfile.id, { onDelete: "cascade" }),
  fromName: text("fromName").notNull(),
  fromEmail: text("fromEmail").notNull(),
  organization: text("organization"),
  message: text("message").notNull(),
  status: text("status", {
    enum: ["NEW", "READ", "ARCHIVED"],
  })
    .notNull()
    .default("NEW"),
  ...timestamps,
});

export const profileContactRelations = relations(profileContact, ({ one }) => ({
  profile: one(studentProfile, {
    fields: [profileContact.profileId],
    references: [studentProfile.id],
  }),
}));

// ─── BlogPost ─────────────────────────────────────────────

export const blogPost = sqliteTable(
  "blogPost",
  {
    id: cuid("id"),
    profileId: text("profileId")
      .notNull()
      .references(() => studentProfile.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    excerpt: text("excerpt"),
    contentMarkdown: text("contentMarkdown").notNull(),
    contentHtml: text("contentHtml").notNull().default(""),
    renderedWith: integer("renderedWith").notNull().default(0),
    coverImageKey: text("coverImageKey"),
    coverImageAlt: text("coverImageAlt"),
    readingMinutes: integer("readingMinutes").notNull().default(1),
    status: text("status", {
      enum: ["DRAFT", "PUBLISHED", "SUSPENDED"],
    })
      .notNull()
      .default("DRAFT"),
    adminNote: text("adminNote"),
    publishedAt: integer("publishedAt", { mode: "timestamp" }),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("blogPost_profileId_slug_unique").on(
      table.profileId,
      table.slug,
    ),
    index("blogPost_status_publishedAt_idx").on(
      table.status,
      table.publishedAt,
    ),
    index("blogPost_profileId_status_publishedAt_idx").on(
      table.profileId,
      table.status,
      table.publishedAt,
    ),
    index("blogPost_renderedWith_idx").on(table.renderedWith),
  ],
);

export const blogPostRelations = relations(blogPost, ({ one }) => ({
  profile: one(studentProfile, {
    fields: [blogPost.profileId],
    references: [studentProfile.id],
  }),
}));

// ─── ClientProject ────────────────────────────────────────

export const clientProject = sqliteTable("clientProject", {
  id: cuid("id"),
  organization: text("organization").notNull(),
  contactName: text("contactName").notNull(),
  contactEmail: text("contactEmail").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  skills: text("skills"),
  budgetBand: text("budgetBand", {
    enum: [
      "UNDER_1K",
      "FROM_1K_TO_5K",
      "FROM_5K_TO_15K",
      "OVER_15K",
      "UNDISCLOSED",
    ],
  })
    .notNull()
    .default("UNDISCLOSED"),
  timeline: text("timeline"),
  status: text("status", {
    enum: ["PENDING", "APPROVED", "REJECTED", "CLOSED", "MATCHED"],
  })
    .notNull()
    .default("PENDING"),
  ...timestamps,
});

export const clientProjectRelations = relations(clientProject, ({ many }) => ({
  projectInterests: many(projectInterest),
}));

// ─── ProjectInterest ──────────────────────────────────────

export const projectInterest = sqliteTable(
  "projectInterest",
  {
    id: cuid("id"),
    projectId: text("projectId")
      .notNull()
      .references(() => clientProject.id, { onDelete: "cascade" }),
    profileId: text("profileId")
      .notNull()
      .references(() => studentProfile.id, { onDelete: "cascade" }),
    note: text("note"),
    status: text("status", {
      enum: ["INTERESTED", "WITHDRAWN"],
    })
      .notNull()
      .default("INTERESTED"),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("projectInterest_projectId_profileId_unique").on(
      table.projectId,
      table.profileId,
    ),
  ],
);

export const projectInterestRelations = relations(
  projectInterest,
  ({ one }) => ({
    project: one(clientProject, {
      fields: [projectInterest.projectId],
      references: [clientProject.id],
    }),
    profile: one(studentProfile, {
      fields: [projectInterest.profileId],
      references: [studentProfile.id],
    }),
  }),
);

// ─── IntegrationCredential ────────────────────────────────

export const integrationCredential = sqliteTable("integrationCredential", {
  id: cuid("id"),
  provider: text("provider").notNull().unique(),
  ciphertext: text("ciphertext").notNull(),
  displayMetadata: text("displayMetadata"),
  config: text("config"),
  updatedByUserId: text("updatedByUserId").references(() => user.id, {
    onDelete: "set null",
  }),
  ...timestamps,
});

// ─── CredentialAuditLog ──────────────────────────────────

export const credentialAuditLog = sqliteTable("credentialAuditLog", {
  id: cuid("id"),
  provider: text("provider").notNull(),
  action: text("action", {
    enum: ["set", "replace", "update-config", "remove", "test"],
  }).notNull(),
  outcome: text("outcome"),
  actorUserId: text("actorUserId").references(() => user.id, {
    onDelete: "set null",
  }),
  createdAt: integer("createdAt", { mode: "timestamp" })
    .notNull()
    .default(sql`(unixepoch())`),
});

// ─── FormSubmissionLog ────────────────────────────────────

export const formSubmissionLog = sqliteTable(
  "formSubmissionLog",
  {
    id: cuid("id"),
    scope: text("scope").notNull(),
    ipHash: text("ipHash").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    index("formSubmissionLog_scope_ipHash_createdAt_idx").on(
      table.scope,
      table.ipHash,
      table.createdAt,
    ),
  ],
);

// ─── Feedback ─────────────────────────────────────────────

export const FEEDBACK_KINDS = [
  "BUG",
  "CONFUSING",
  "IDEA",
  "PRAISE",
  "OTHER",
] as const;
export const FEEDBACK_STATUSES = [
  "NEW",
  "IN_PROGRESS",
  "RESOLVED",
  "DECLINED",
] as const;
export const FEEDBACK_ATTACHMENT_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export const FEEDBACK_ATTACHMENT_SOURCES = ["CAPTURE", "UPLOAD"] as const;

export const FEEDBACK_THEME_STATUSES = [
  "COLLECTING",
  "PROPOSED",
  "PLANNED",
  "IN_PROGRESS",
  "SHIPPED",
  "DECLINED",
  "DORMANT",
] as const;
export const FEEDBACK_THEME_CHANGES = ["FIX", "SIMPLIFY", "ADD"] as const;

/**
 * One problem or wish that several notes can share. Title and summary are
 * written to be publishable: they feed public GitHub issues, so they never
 * carry names, quotes or anything else that could identify a student.
 */
export const feedbackTheme = sqliteTable(
  "feedback_theme",
  {
    id: cuid("id"),
    title: text("title").notNull(),
    summary: text("summary").notNull().default(""),
    kind: text("kind", { enum: FEEDBACK_KINDS }).notNull(),
    status: text("status", { enum: FEEDBACK_THEME_STATUSES })
      .notNull()
      .default("COLLECTING"),
    /** FIX, SIMPLIFY or ADD: decides whether the owner must approve it. */
    change: text("change", { enum: FEEDBACK_THEME_CHANGES }),
    issueUrl: text("issueUrl"),
    prUrl: text("prUrl"),
    /** Private: decision reasons, digest links, task IDs. */
    decisionNote: text("decisionNote"),
    closedAt: integer("closedAt", { mode: "timestamp" }),
    ...timestamps,
  },
  (table) => [
    index("feedback_theme_status_updatedAt_idx").on(table.status, table.updatedAt),
    check(
      "feedback_theme_kind_check",
      sql`${table.kind} in ('BUG', 'CONFUSING', 'IDEA', 'PRAISE', 'OTHER')`,
    ),
    check(
      "feedback_theme_status_check",
      sql`${table.status} in ('COLLECTING', 'PROPOSED', 'PLANNED', 'IN_PROGRESS', 'SHIPPED', 'DECLINED', 'DORMANT')`,
    ),
    check(
      "feedback_theme_change_check",
      sql`${table.change} is null or ${table.change} in ('FIX', 'SIMPLIFY', 'ADD')`,
    ),
    check(
      "feedback_theme_title_length_check",
      sql`length(${table.title}) between 1 and 120`,
    ),
    check(
      "feedback_theme_summary_length_check",
      sql`length(${table.summary}) <= 4000`,
    ),
    check(
      "feedback_theme_decisionNote_length_check",
      sql`${table.decisionNote} is null or length(${table.decisionNote}) <= 5000`,
    ),
  ],
);

export const feedbackThemeRelations = relations(feedbackTheme, ({ many }) => ({
  notes: many(feedback),
}));

export const feedback = sqliteTable(
  "feedback",
  {
    id: cuid("id"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: FEEDBACK_KINDS }).notNull(),
    message: text("message").notNull(),
    pageUrl: text("pageUrl").notNull(),
    pageTitle: text("pageTitle"),
    /** JSON written by the widget: viewport, browser, recent client errors. */
    context: text("context").notNull().default("{}"),
    appVersion: text("appVersion"),
    status: text("status", { enum: FEEDBACK_STATUSES })
      .notNull()
      .default("NEW"),
    /** Shown to the student on /dashboard/feedback. */
    response: text("response"),
    /** Staff and agents only. */
    adminNote: text("adminNote"),
    resolutionUrl: text("resolutionUrl"),
    handledById: text("handledById").references(() => user.id, {
      onDelete: "set null",
    }),
    /**
     * Set instead of handledById when a SAM agent grant made the last change
     * (src/lib/sam-agent/README.md). No foreign key, like the grant table itself.
     */
    handledByAgentGrantId: text("handledByAgentGrantId"),
    resolvedAt: integer("resolvedAt", { mode: "timestamp" }),
    themeId: text("themeId").references(() => feedbackTheme.id, {
      onDelete: "set null",
    }),
    /**
     * Personal or wellbeing content. Never attached to a theme and never
     * summarised anywhere public; the owner handles it directly.
     */
    sensitive: integer("sensitive", { mode: "boolean" }).notNull().default(false),
    ...timestamps,
  },
  (table) => [
    index("feedback_status_createdAt_idx").on(table.status, table.createdAt),
    index("feedback_themeId_idx").on(table.themeId),
    index("feedback_userId_createdAt_idx").on(table.userId, table.createdAt),
    check(
      "feedback_kind_check",
      sql`${table.kind} in ('BUG', 'CONFUSING', 'IDEA', 'PRAISE', 'OTHER')`,
    ),
    check(
      "feedback_status_check",
      sql`${table.status} in ('NEW', 'IN_PROGRESS', 'RESOLVED', 'DECLINED')`,
    ),
    check("feedback_message_length_check", sql`length(${table.message}) <= 5000`),
    check("feedback_pageUrl_length_check", sql`length(${table.pageUrl}) <= 2000`),
    check("feedback_context_length_check", sql`length(${table.context}) <= 20000`),
    check(
      "feedback_response_length_check",
      sql`${table.response} is null or length(${table.response}) <= 2000`,
    ),
    check(
      "feedback_adminNote_length_check",
      sql`${table.adminNote} is null or length(${table.adminNote}) <= 5000`,
    ),
  ],
);

export const feedbackRelations = relations(feedback, ({ one, many }) => ({
  user: one(user, { fields: [feedback.userId], references: [user.id] }),
  theme: one(feedbackTheme, {
    fields: [feedback.themeId],
    references: [feedbackTheme.id],
  }),
  attachments: many(feedbackAttachment),
}));

export const feedbackAttachment = sqliteTable(
  "feedback_attachment",
  {
    id: cuid("id"),
    feedbackId: text("feedbackId")
      .notNull()
      .references(() => feedback.id, { onDelete: "cascade" }),
    objectKey: text("objectKey").notNull().unique(),
    contentType: text("contentType", {
      enum: FEEDBACK_ATTACHMENT_TYPES,
    }).notNull(),
    size: integer("size").notNull(),
    source: text("source", { enum: FEEDBACK_ATTACHMENT_SOURCES }).notNull(),
    position: integer("position").notNull(),
    createdAt: integer("createdAt", { mode: "timestamp" })
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (table) => [
    index("feedback_attachment_feedbackId_idx").on(table.feedbackId),
    check(
      "feedback_attachment_contentType_check",
      sql`${table.contentType} in ('image/png', 'image/jpeg', 'image/webp', 'image/gif')`,
    ),
    check(
      "feedback_attachment_source_check",
      sql`${table.source} in ('CAPTURE', 'UPLOAD')`,
    ),
    check("feedback_attachment_size_check", sql`${table.size} > 0`),
    check(
      "feedback_attachment_position_check",
      sql`${table.position} between 0 and 9`,
    ),
  ],
);

export const feedbackAttachmentRelations = relations(
  feedbackAttachment,
  ({ one }) => ({
    feedback: one(feedback, {
      fields: [feedbackAttachment.feedbackId],
      references: [feedback.id],
    }),
  }),
);

// All member work, including repository snapshots; public talent pages show eligible graduates.
export const communityJourney = sqliteTable(
  "communityJourney",
  {
    id: cuid("id"),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    description: text("description").notNull(),
    evidenceUrl: text("evidenceUrl"),
    occurredAt: text("occurredAt").notNull(),
    // Retired NOT NULL column: always write institution; never use for authorization.
    visibility: text("visibility", {
      enum: ["institution", "private"],
    }).notNull(),
    state: text("state", { enum: ["POSTED", "DRAFT"] })
      .notNull()
      .default("POSTED"),
    kind: text("kind", { enum: ["contribution", "repo"] })
      .notNull()
      .default("contribution"),
    repoFullName: text("repoFullName"),
    repoUrl: text("repoUrl"),
    repoDescription: text("repoDescription"),
    language: text("language"),
    topics: text("topics"),
    stars: integer("stars").notNull().default(0),
    pushedAt: integer("pushedAt", { mode: "timestamp" }),
    blurb: text("blurb"),
    sortOrder: integer("sortOrder").notNull().default(0),
    snapshotAt: integer("snapshotAt", { mode: "timestamp" }),
    moderatorHidden: integer("moderatorHidden", { mode: "boolean" })
      .notNull()
      .default(false),
    moderationOutcome: text("moderationOutcome", {
      enum: ["pass", "hold", "error"],
    }),
    moderationFlags: text("moderationFlags"),
    moderationScores: text("moderationScores"),
    moderationCheckedAt: integer("moderationCheckedAt", { mode: "timestamp" }),
    moderationReviewRequired: integer("moderationReviewRequired", {
      mode: "boolean",
    })
      .notNull()
      .default(false),
    version: integer("version").notNull().default(1),
    ...timestamps,
  },
  (table) => [
    uniqueIndex("communityJourney_userId_repoFullName_unique").on(
      table.userId,
      table.repoFullName,
    ),
    index("communityJourney_userId_state_idx").on(table.userId, table.state),
    index("communityJourney_review_idx")
      .on(table.moderationOutcome, table.updatedAt, table.id)
      .where(
        sql`${table.moderationReviewRequired}=1 AND ${table.state}='POSTED' AND ${table.moderatorHidden}=0`,
      ),
    check(
      "communityJourney_visibility_check",
      sql`${table.visibility} IN ('institution', 'private')`,
    ),
  ],
);

export const communityJourneyRelations = relations(
  communityJourney,
  ({ one, many }) => ({
    confirmations: many(communityConfirmation),
    profile: one(studentProfile, {
      fields: [communityJourney.userId],
      references: [studentProfile.userId],
    }),
  }),
);

export const communityConfirmation = sqliteTable("communityConfirmation", {
  id: cuid("id"),
  journeyId: text("journeyId").notNull().references(() => communityJourney.id, { onDelete: "cascade" }),
  mentorId: text("mentorId").notNull().references(() => user.id, { onDelete: "cascade" }),
  statement: text("statement").notNull(),
  method: text("method").notNull(),
  journeyVersion: integer("journeyVersion").notNull(),
  mentorRole: text("mentorRole", {enum:["MENTOR", "ADMIN", "UNKNOWN"]}).notNull().default("UNKNOWN"),
  /**
   * The check-in this confirmation cites (migration 0043): a citation, never a grant. NO ACTION on
   * purpose: deleting a cited call (or the channel or cohort it is in) fails rather than silently
   * taking confirmations with it. Deleting the check-in's recording removes the confirmation
   * explicitly, in the same batch (ARCHITECTURE section 7, slice P12).
   */
  meetingId: text("meetingId").references((): AnySQLiteColumn => meeting.id),
  ...timestamps,
}, (table) => [
  index("communityConfirmation_journeyId_idx").on(table.journeyId),
  index("communityConfirmation_meetingId_idx").on(table.meetingId).where(sql`${table.meetingId} IS NOT NULL`),
]);

export const communityConfirmationRelations = relations(
  communityConfirmation,
  ({ one }) => ({
    work: one(communityJourney, {
      fields: [communityConfirmation.journeyId],
      references: [communityJourney.id],
    }),
    mentor: one(user, {
      fields: [communityConfirmation.mentorId],
      references: [user.id],
    }),
  }),
);
/**
 * A mentor's private "I can't confirm this" for one revision of a shared
 * contribution: it only leaves that mentor's waiting list, and a new revision
 * waits again. Only the mentor's own Confirm page reads it; it is never a
 * signal about the member (src/lib/mentoring/README.md).
 */
export const communitySetAside = sqliteTable("communitySetAside", {
  mentorId: text("mentorId").notNull().references(() => user.id, { onDelete: "cascade" }),
  journeyId: text("journeyId").notNull().references(() => communityJourney.id, { onDelete: "cascade" }),
  journeyVersion: integer("journeyVersion").notNull(),
  createdAt: integer("createdAt", { mode: "timestamp" }).notNull().default(sql`(unixepoch())`),
}, (table) => [
  primaryKey({ columns: [table.mentorId, table.journeyId, table.journeyVersion] }),
  index("communitySetAside_journeyId_idx").on(table.journeyId),
  check("communitySetAside_journeyVersion_check", sql`${table.journeyVersion} >= 1`),
]);

// Registry membership is required for synthetic staging authority; names alone never grant it.
export const stagingFixtureIdentity = sqliteTable("stagingFixtureIdentity", {
  userId: text("userId").primaryKey().references(() => user.id, {onDelete:"cascade"}),
  sessionId: text("sessionId").notNull().unique().references(() => session.id, {onDelete:"cascade"}),
  runId: text("runId").notNull(),
  persona: text("persona", {enum:["member","otherMember","mentor","institution","unapprovedInstitution","admin"]}).notNull(),
  expiresAt: integer("expiresAt").notNull(),
}, table => [index("stagingFixtureIdentity_runId_idx").on(table.runId)]);

// One approved retained-persona QA run; revocation tombstone prevents reissuance.
export const stagingQaRun = sqliteTable("stagingQaRun", {
  id: text("id").primaryKey(),
  issuedAt: integer("issuedAt").notNull(),
  expiresAt: integer("expiresAt").notNull(),
  revokedAt: integer("revokedAt"),
  version: text("version").notNull(),
  keyFingerprint: text("keyFingerprint").notNull(),
  seedDigest: text("seedDigest").notNull(),
});
export const stagingQaSession = sqliteTable("stagingQaSession", {
  tokenHash: text("tokenHash").notNull().unique(),
  sessionId: text("sessionId").primaryKey().references(() => session.id, {onDelete:"cascade"}),
  runId: text("runId").notNull().references(() => stagingQaRun.id),
  userId: text("userId").notNull().references(() => user.id),
  persona: text("persona").notNull(),
}, table => [uniqueIndex("stagingQaSession_run_user_idx").on(table.runId, table.userId)]);
export const stagingQaResource = sqliteTable("stagingQaResource", {
  id: text("id").primaryKey(),
  runId: text("runId").notNull().references(() => stagingQaRun.id),
  kind: text("kind", {enum:["journey","confirmation"]}).notNull(),
  userId: text("userId").notNull().references(() => user.id),
}, table => [index("stagingQaResource_run_idx").on(table.runId)]);

// One staging login a SAM agent made with its OIDC token (src/lib/sam-login/README.md). The row is
// the session's authority: middleware accepts a persona session only while its login is live. No
// foreign keys, so the audit trail and the spent token id outlive the session and the persona.
export const stagingSamLogin = sqliteTable("staging_sam_login", {
  id: text("id").primaryKey(),
  /** The SAM token's id: each token signs in once. */
  jti: text("jti").notNull().unique(),
  samProjectId: text("samProjectId").notNull(),
  samUserId: text("samUserId").notNull(),
  samSubject: text("samSubject").notNull(),
  samTaskId: text("samTaskId"),
  samWorkspaceId: text("samWorkspaceId"),
  samAgentSessionId: text("samAgentSessionId"),
  persona: text("persona").notNull(),
  userId: text("userId").notNull(),
  sessionId: text("sessionId").notNull().unique(),
  createdAt: integer("createdAt").notNull(),
  expiresAt: integer("expiresAt").notNull(),
  revokedAt: integer("revokedAt"),
}, table => [
  index("staging_sam_login_sam_user_idx").on(table.samUserId, table.createdAt),
  check("staging_sam_login_time_check", sql`${table.expiresAt} > ${table.createdAt}`),
]);

// One exchange of a SAM OIDC token for a short-lived grant on one purpose's production routes
// (src/lib/sam-agent/README.md). The row is both the grant's authority and its audit trail: no
// foreign keys, so the spent token id and who asked outlive everything else.
export const samAgentGrant = sqliteTable("sam_agent_grant", {
  id: text("id").primaryKey(),
  purpose: text("purpose", { enum: ["feedback-triage"] }).notNull(),
  /** The SAM token's id: each token makes one grant. */
  jti: text("jti").notNull().unique(),
  /** SHA-256 of the grant; the grant itself is never stored. */
  tokenHash: text("tokenHash").notNull().unique(),
  samProjectId: text("samProjectId").notNull(),
  samUserId: text("samUserId").notNull(),
  samProfileId: text("samProfileId").notNull(),
  samSubject: text("samSubject").notNull(),
  samTaskId: text("samTaskId"),
  samWorkspaceId: text("samWorkspaceId"),
  samAgentSessionId: text("samAgentSessionId"),
  samChatSessionId: text("samChatSessionId"),
  /** How SAM started the session (`cron` for a scheduled run); recorded, never used to authorize. */
  samTriggeredBy: text("samTriggeredBy"),
  /** JSON array of the scopes granted. */
  scopes: text("scopes").notNull(),
  /** Epoch seconds, like staging_sam_login. */
  tokenIssuedAt: integer("tokenIssuedAt").notNull(),
  createdAt: integer("createdAt").notNull(),
  expiresAt: integer("expiresAt").notNull(),
  revokedAt: integer("revokedAt"),
  lastUsedAt: integer("lastUsedAt"),
  useCount: integer("useCount").notNull().default(0),
}, table => [
  index("sam_agent_grant_sam_user_idx").on(table.purpose, table.samUserId, table.createdAt),
  check("sam_agent_grant_purpose_check", sql`${table.purpose} in ('feedback-triage')`),
  check("sam_agent_grant_time_check", sql`${table.expiresAt} > ${table.createdAt}`),
]);

// ─── Channels (src/lib/channels/README.md) ─────────────────
// Timestamps are epoch milliseconds, like attention. Cohort and community
// membership is derived at read time; channel_member holds DIRECT members and
// explicit extras only. Access rules live in capabilitiesFor, never here.

const epochMs = (name: string) => integer(name).notNull().default(sql`(unixepoch() * 1000)`);
const jsonArray = (name: string) => text(name).notNull().default("[]");
const isJsonArray = (column: AnySQLiteColumn) => sql`json_valid(${column}) AND json_type(${column}) = 'array'`;

export const channel = sqliteTable("channel", {
  id: cuid("id"),
  kind: text("kind", { enum: ["COHORT", "COMMUNITY", "DIRECT"] }).notNull(),
  programId: text("programId").references(() => program.id, { onDelete: "cascade" }),
  slug: text("slug").notNull(),
  name: text("name").notNull(),
  topic: text("topic").notNull().default(""),
  postingPolicy: text("postingPolicy", { enum: ["ALL", "STAFF"] }).notNull().default("ALL"),
  /** Display order within a space (cohort channels within their cohort); ties sort by name. */
  position: integer("position").notNull().default(0),
  /** Stable identity of a channel the platform created, so seeding never duplicates a renamed channel. */
  seedKey: text("seedKey"),
  archivedAt: integer("archivedAt"),
  createdAt: epochMs("createdAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  uniqueIndex("channel_slug_idx").on(table.slug).where(sql`${table.kind} <> 'DIRECT'`),
  uniqueIndex("channel_seedKey_idx").on(table.seedKey),
  index("channel_kind_idx").on(table.kind, table.programId),
  index("channel_programId_idx").on(table.programId),
  check("channel_kind_check", sql`${table.kind} IN ('COHORT','COMMUNITY','DIRECT')`),
  check("channel_program_check", sql`(${table.kind} = 'COHORT') = (${table.programId} IS NOT NULL)`),
  check("channel_postingPolicy_check", sql`${table.postingPolicy} IN ('ALL','STAFF')`),
  check("channel_slug_check", sql`length(${table.slug}) BETWEEN 1 AND 80 AND ${table.slug} GLOB '[a-z0-9]*' AND ${table.slug} NOT GLOB '*[^a-z0-9-]*' AND ${table.slug} NOT GLOB '*-'`),
  check("channel_name_check", sql`length(trim(${table.name})) > 0 AND length(${table.name}) <= 80`),
  check("channel_topic_check", sql`length(${table.topic}) <= 280`),
  check("channel_position_check", sql`${table.position} >= 0`),
  check("channel_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt} AND (${table.archivedAt} IS NULL OR ${table.archivedAt} >= 0)`),
]);

export const channelMember = sqliteTable("channel_member", {
  channelId: text("channelId").notNull().references(() => channel.id, { onDelete: "cascade" }),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  addedBy: text("addedBy").references(() => user.id, { onDelete: "set null" }),
  createdAt: epochMs("createdAt"),
}, (table) => [
  primaryKey({ columns: [table.channelId, table.userId] }),
  index("channel_member_userId_idx").on(table.userId, table.channelId),
  index("channel_member_addedBy_idx").on(table.addedBy).where(sql`${table.addedBy} IS NOT NULL`),
  check("channel_member_time_check", sql`${table.createdAt} >= 0`),
]);

/**
 * seq and changeSeq come from one per-channel counter (MAX(changeSeq) + 1,
 * assigned inside the writing statement, so D1's serialised writes keep it
 * strictly increasing): seq is a message's fixed position, changeSeq its
 * latest change. Paging reads seq; `since` polling reads changeSeq, so edits,
 * deletions and moderation reach clients that already hold the message.
 */
export const channelMessage = sqliteTable("channel_message", {
  id: cuid("id"),
  channelId: text("channelId").notNull().references(() => channel.id, { onDelete: "cascade" }),
  // Threads are one level deep; the composite key below keeps a reply in its parent's channel.
  parentId: text("parentId"),
  seq: integer("seq").notNull(),
  changeSeq: integer("changeSeq").notNull(),
  authorKind: text("authorKind", { enum: ["USER", "TEMBO"] }).notNull().default("USER"),
  // Null for Tembo, and for a person whose account was deleted ("Deleted user").
  authorId: text("authorId").references(() => user.id, { onDelete: "set null" }),
  clientNonce: text("clientNonce"),
  body: text("body").notNull(),
  embeds: jsonArray("embeds"),
  citations: jsonArray("citations"),
  moderationState: text("moderationState", { enum: ["VISIBLE", "FLAGGED", "HIDDEN"] }).notNull().default("VISIBLE"),
  moderationReasons: jsonArray("moderationReasons"),
  hiddenBy: text("hiddenBy").references(() => user.id, { onDelete: "set null" }),
  hiddenAt: integer("hiddenAt"),
  editedAt: integer("editedAt"),
  deletedAt: integer("deletedAt"),
  createdAt: epochMs("createdAt"),
}, (table) => [
  foreignKey({ columns: [table.parentId, table.channelId], foreignColumns: [table.id, table.channelId] }).onDelete("cascade"),
  uniqueIndex("channel_message_channel_id_idx").on(table.channelId, table.id),
  uniqueIndex("channel_message_seq_idx").on(table.channelId, table.seq),
  uniqueIndex("channel_message_changeSeq_idx").on(table.channelId, table.changeSeq),
  index("channel_message_thread_idx").on(table.channelId, table.parentId, table.seq),
  uniqueIndex("channel_message_nonce_idx").on(table.authorId, table.clientNonce),
  index("channel_message_hiddenBy_idx").on(table.hiddenBy).where(sql`${table.hiddenBy} IS NOT NULL`),
  // B-2.3 posting rate limits: one person's recent messages, in any channel.
  index("channel_message_author_idx").on(table.authorId, table.createdAt).where(sql`${table.authorId} IS NOT NULL`),
  check("channel_message_seq_check", sql`${table.seq} >= 1 AND ${table.changeSeq} >= ${table.seq}`),
  check("channel_message_authorKind_check", sql`${table.authorKind} IN ('USER','TEMBO')`),
  // Tembo has no account, and only ever answers inside the thread that asked.
  check("channel_message_tembo_check", sql`${table.authorKind} = 'USER' OR (${table.authorId} IS NULL AND ${table.parentId} IS NOT NULL)`),
  check("channel_message_nonce_check", sql`${table.clientNonce} IS NULL OR (length(${table.clientNonce}) BETWEEN 1 AND 128 AND ${table.clientNonce} NOT GLOB '*[^A-Za-z0-9_-]*')`),
  check("channel_message_body_check", sql`length(${table.body}) <= 10000 AND (${table.deletedAt} IS NOT NULL OR length(trim(${table.body}, ' ' || char(9, 10, 13))) > 0)`),
  check("channel_message_embeds_check", isJsonArray(table.embeds)),
  check("channel_message_citations_check", isJsonArray(table.citations)),
  check("channel_message_moderation_check", sql`${table.moderationState} IN ('VISIBLE','FLAGGED','HIDDEN')`),
  // Flagging or hiding always says why; only hidden messages carry who and when.
  check("channel_message_reasons_check", sql`${isJsonArray(table.moderationReasons)} AND (${table.moderationState} = 'VISIBLE' OR json_array_length(${table.moderationReasons}) > 0)`),
  check("channel_message_hidden_check", sql`(${table.moderationState} = 'HIDDEN') = (${table.hiddenAt} IS NOT NULL) AND (${table.hiddenBy} IS NULL OR ${table.moderationState} = 'HIDDEN')`),
  check("channel_message_time_check", sql`${table.createdAt} >= 0 AND coalesce(${table.editedAt}, 0) >= 0 AND coalesce(${table.deletedAt}, 0) >= 0 AND coalesce(${table.hiddenAt}, 0) >= 0`),
]);

/** One read marker per person and channel; unread counts compare seq with the marked message's. */
export const channelRead = sqliteTable("channel_read", {
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  channelId: text("channelId").notNull().references(() => channel.id, { onDelete: "cascade" }),
  lastReadMessageId: text("lastReadMessageId").notNull(),
  readAt: integer("readAt").notNull(),
}, (table) => [
  primaryKey({ columns: [table.userId, table.channelId] }),
  // The marked message must belong to the channel it marks.
  foreignKey({ columns: [table.channelId, table.lastReadMessageId], foreignColumns: [channelMessage.channelId, channelMessage.id] }).onDelete("cascade"),
  index("channel_read_channelId_idx").on(table.channelId, table.lastReadMessageId),
  check("channel_read_time_check", sql`${table.readAt} >= 0`),
]);

/** Desired state, not a toggle: one row per person, message and reaction from the fixed set. */
export const messageReaction = sqliteTable("message_reaction", {
  messageId: text("messageId").notNull().references(() => channelMessage.id, { onDelete: "cascade" }),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["useful", "learned", "thanks", "agree", "congrats"] }).notNull(),
  createdAt: epochMs("createdAt"),
}, (table) => [
  primaryKey({ columns: [table.messageId, table.userId, table.kind] }),
  index("message_reaction_userId_idx").on(table.userId),
  check("message_reaction_kind_check", sql`${table.kind} IN ('useful','learned','thanks','agree','congrats')`),
  check("message_reaction_time_check", sql`${table.createdAt} >= 0`),
]);

/** A member's report. One per person and message, so repeated reports never inflate the count. */
export const messageReport = sqliteTable("message_report", {
  id: cuid("id"),
  messageId: text("messageId").notNull().references(() => channelMessage.id, { onDelete: "cascade" }),
  reporterId: text("reporterId").notNull().references(() => user.id, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  createdAt: epochMs("createdAt"),
}, (table) => [
  uniqueIndex("message_report_message_reporter_idx").on(table.messageId, table.reporterId),
  index("message_report_reporter_idx").on(table.reporterId, table.createdAt),
  check("message_report_reason_check", sql`length(trim(${table.reason})) > 0 AND length(${table.reason}) <= 2000`),
  check("message_report_time_check", sql`${table.createdAt} >= 0`),
]);

/**
 * Append-only audit trail: who flagged, hid, restored or kept what, and why.
 * Automated sources have no actor; a deleted moderator's events keep their source.
 */
export const moderationEvent = sqliteTable("moderation_event", {
  id: cuid("id"),
  messageId: text("messageId").notNull().references(() => channelMessage.id, { onDelete: "cascade" }),
  action: text("action", { enum: ["FLAG", "HIDE", "RESTORE", "KEEP"] }).notNull(),
  source: text("source", { enum: ["DETECTOR", "CLEF", "REPORT", "MENTOR", "ADMIN"] }).notNull(),
  actorId: text("actorId").references(() => user.id, { onDelete: "set null" }),
  fromState: text("fromState", { enum: ["VISIBLE", "FLAGGED", "HIDDEN"] }).notNull(),
  toState: text("toState", { enum: ["VISIBLE", "FLAGGED", "HIDDEN"] }).notNull(),
  reasons: text("reasons").notNull(),
  createdAt: epochMs("createdAt"),
}, (table) => [
  index("moderation_event_message_idx").on(table.messageId, table.createdAt),
  index("moderation_event_actor_idx").on(table.actorId, table.createdAt),
  check("moderation_event_action_check", sql`${table.action} IN ('FLAG','HIDE','RESTORE','KEEP')`),
  check("moderation_event_source_check", sql`${table.source} IN ('DETECTOR','CLEF','REPORT','MENTOR','ADMIN')`),
  check("moderation_event_state_check", sql`${table.fromState} IN ('VISIBLE','FLAGGED','HIDDEN') AND ${table.toState} IN ('VISIBLE','FLAGGED','HIDDEN')`),
  check("moderation_event_actor_check", sql`${table.source} NOT IN ('DETECTOR','CLEF') OR ${table.actorId} IS NULL`),
  check("moderation_event_reasons_check", sql`${isJsonArray(table.reasons)} AND json_array_length(${table.reasons}) > 0`),
  check("moderation_event_time_check", sql`${table.createdAt} >= 0`),
]);

/**
 * A person's agreement to "How we talk to each other" (B-2.2): the latest version they accepted.
 * A new CONDUCT_VERSION (src/lib/channels/conduct.ts) asks everyone again.
 */
export const channelConduct = sqliteTable("channel_conduct", {
  userId: text("userId").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  acknowledgedAt: integer("acknowledgedAt").notNull(),
}, (table) => [
  check("channel_conduct_version_check", sql`${table.version} >= 1`),
  check("channel_conduct_time_check", sql`${table.acknowledgedAt} >= 0`),
]);

/**
 * Recent edits and reaction changes, one row each, for their rate limits (src/lib/channels/README.md).
 * A trigger prunes each person's rows older than an hour as new ones arrive (migration 0031).
 */
export const channelAction = sqliteTable("channel_action", {
  id: cuid("id"),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  channelId: text("channelId").notNull().references(() => channel.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["EDIT", "REACT"] }).notNull(),
  at: integer("at").notNull(),
}, (table) => [
  index("channel_action_user_idx").on(table.userId, table.kind, table.at),
  index("channel_action_channelId_idx").on(table.channelId),
  check("channel_action_kind_check", sql`${table.kind} IN ('EDIT','REACT')`),
  check("channel_action_time_check", sql`${table.at} >= 0`),
]);

/**
 * Moderation evidence (B-2.5, migration 0032): texts a message had, kept for moderators only. A trigger
 * keeps the text each author edit or delete replaces, and the text as it was when the message was
 * flagged, hidden or reported. Edits and deletes of messages nobody flagged or reported are pruned
 * after 14 days as new versions arrive; the rest stay with the message.
 */
export const channelMessageVersion = sqliteTable("channel_message_version", {
  id: cuid("id"),
  messageId: text("messageId").notNull().references(() => channelMessage.id, { onDelete: "cascade" }),
  body: text("body").notNull(),
  cause: text("cause", { enum: ["EDIT", "DELETE", "FLAG", "REPORT", "HIDE"] }).notNull(),
  capturedAt: integer("capturedAt").notNull(),
  // 1 once the message has any moderation event or report: then nothing of it is pruned.
  retained: integer("retained").notNull().default(0),
}, (table) => [
  index("channel_message_version_message_idx").on(table.messageId, table.capturedAt),
  // Only what may expire, so pruning never reads retained evidence.
  index("channel_message_version_expiry_idx").on(table.capturedAt).where(sql`${table.cause} IN ('EDIT','DELETE') AND ${table.retained} = 0`),
  check("channel_message_version_cause_check", sql`${table.cause} IN ('EDIT','DELETE','FLAG','REPORT','HIDE')`),
  check("channel_message_version_body_check", sql`length(${table.body}) BETWEEN 1 AND 10000`),
  check("channel_message_version_time_check", sql`${table.capturedAt} >= 0`),
  check("channel_message_version_retained_check", sql`${table.retained} IN (0, 1)`),
]);

/**
 * The admin moderation queue (B-2.5): one case per message, kept by a trigger on moderation_event.
 * Flags, reports and moderator hides open or add to a PENDING case; an admin's decision closes it
 * (DECIDED), and a later signal reopens it as a new case.
 */
export const moderationCase = sqliteTable("moderation_case", {
  messageId: text("messageId").primaryKey().references(() => channelMessage.id, { onDelete: "cascade" }),
  state: text("state", { enum: ["PENDING", "DECIDED"] }).notNull(),
  source: text("source", { enum: ["AI_FLAG", "REPORT", "MENTOR_HIDE", "ADMIN_HIDE"] }).notNull(),
  reasons: text("reasons").notNull(),
  reportCount: integer("reportCount").notNull().default(0),
  // The moderator who hid it, for MENTOR_HIDE and ADMIN_HIDE.
  actorId: text("actorId").references(() => user.id, { onDelete: "set null" }),
  // When the case first opened. A signal after an admin's decision reopens it: reopenedAt is the
  // latest such signal, and openedAt stays, so the queue's order never moves under a reader (migration 0034).
  openedAt: integer("openedAt").notNull(),
  reopenedAt: integer("reopenedAt"),
  updatedAt: integer("updatedAt").notNull(),
  decision: text("decision", { enum: ["HIDE", "RESTORE", "KEEP"] }),
  decisionReason: text("decisionReason"),
  decidedBy: text("decidedBy").references(() => user.id, { onDelete: "set null" }),
  decidedAt: integer("decidedAt"),
  // The author's "Ask for review" of a hidden message.
  reviewRequestedAt: integer("reviewRequestedAt"),
  reviewNote: text("reviewNote"),
}, (table) => [
  index("moderation_case_queue_idx").on(table.state, table.openedAt, table.messageId),
  index("moderation_case_actorId_idx").on(table.actorId).where(sql`${table.actorId} IS NOT NULL`),
  index("moderation_case_decidedBy_idx").on(table.decidedBy).where(sql`${table.decidedBy} IS NOT NULL`),
  check("moderation_case_state_check", sql`${table.state} IN ('PENDING','DECIDED')`),
  check("moderation_case_source_check", sql`${table.source} IN ('AI_FLAG','REPORT','MENTOR_HIDE','ADMIN_HIDE')`),
  check("moderation_case_reasons_check", sql`${isJsonArray(table.reasons)} AND json_array_length(${table.reasons}) > 0`),
  check("moderation_case_reportCount_check", sql`${table.reportCount} >= 0`),
  // Decided exactly when an admin's decision, its reason and its time are recorded.
  check("moderation_case_decision_check", sql`(${table.decision} IS NULL OR ${table.decision} IN ('HIDE','RESTORE','KEEP')) AND (${table.state} = 'DECIDED') = (${table.decision} IS NOT NULL AND ${table.decisionReason} IS NOT NULL AND ${table.decidedAt} IS NOT NULL)`),
  check("moderation_case_review_check", sql`${table.reviewNote} IS NULL OR (${table.reviewRequestedAt} IS NOT NULL AND length(trim(${table.reviewNote})) > 0 AND length(${table.reviewNote}) <= 1000)`),
  check("moderation_case_time_check", sql`${table.openedAt} >= 0 AND ${table.updatedAt} >= ${table.openedAt} AND coalesce(${table.decidedAt}, 0) >= 0 AND coalesce(${table.reviewRequestedAt}, 0) >= 0`),
]);

/**
 * What an admin's "fine as is" allowlisted (B-2.5): the whole text (`text:<sha-256>`) and each
 * detector finding in it (`phone:+254…`, `email:…`, `link:…`), so the same words are not flagged again.
 */
export const moderationAllowlist = sqliteTable("moderation_allowlist", {
  key: text("key").primaryKey(),
  messageId: text("messageId").references(() => channelMessage.id, { onDelete: "set null" }),
  createdBy: text("createdBy").references(() => user.id, { onDelete: "set null" }),
  createdAt: integer("createdAt").notNull(),
}, (table) => [
  index("moderation_allowlist_messageId_idx").on(table.messageId).where(sql`${table.messageId} IS NOT NULL`),
  index("moderation_allowlist_createdBy_idx").on(table.createdBy).where(sql`${table.createdBy} IS NOT NULL`),
  check("moderation_allowlist_key_check", sql`length(${table.key}) <= 2048 AND (${table.key} GLOB 'text:[0-9a-f]*' OR ${table.key} GLOB 'phone:+[0-9]*' OR ${table.key} GLOB 'phone:0[0-9]*' OR ${table.key} GLOB 'email:?*@?*' OR ${table.key} GLOB 'link:?*')`),
  check("moderation_allowlist_time_check", sql`${table.createdAt} >= 0`),
]);

/**
 * Tembo in channels (B-3.1, migration 0035; src/lib/tembo/README.md). Accepted questions per person
 * per day, the day being Africa/Nairobi's calendar date (`YYYY-MM-DD`). Counted when a question is
 * accepted, and given back when Tembo could not answer it.
 */
export const temboUsage = sqliteTable("tembo_usage", {
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
  count: integer("count").notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.userId, table.day] }),
  check("tembo_usage_day_check", sql`${table.day} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'`),
  check("tembo_usage_count_check", sql`${table.count} >= 0`),
]);

/**
 * One question to Tembo per asking message, so asking twice (a mention and the Ask button, or a
 * retry) answers once. `claim` names the run allowed to post the answer; a run that died leaves a
 * PENDING row that a later ask may claim again after a while. The answer is a TEMBO message in the
 * asking message's thread.
 */
export const temboAsk = sqliteTable("tembo_ask", {
  messageId: text("messageId").primaryKey().references(() => channelMessage.id, { onDelete: "cascade" }),
  channelId: text("channelId").notNull().references(() => channel.id, { onDelete: "cascade" }),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  day: text("day").notNull(),
  status: text("status", { enum: ["PENDING", "ANSWERED", "FAILED"] }).notNull(),
  claim: text("claim").notNull(),
  answerId: text("answerId").references(() => channelMessage.id, { onDelete: "set null" }),
  claimedAt: integer("claimedAt").notNull(),
  createdAt: integer("createdAt").notNull(),
  updatedAt: integer("updatedAt").notNull(),
}, (table) => [
  index("tembo_ask_channelId_idx").on(table.channelId),
  index("tembo_ask_userId_idx").on(table.userId),
  uniqueIndex("tembo_ask_answerId_idx").on(table.answerId).where(sql`${table.answerId} IS NOT NULL`),
  check("tembo_ask_status_check", sql`${table.status} IN ('PENDING','ANSWERED','FAILED')`),
  check("tembo_ask_answer_check", sql`${table.answerId} IS NULL OR ${table.status} = 'ANSWERED'`),
  check("tembo_ask_day_check", sql`${table.day} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'`),
  check("tembo_ask_time_check", sql`${table.claimedAt} >= 0 AND ${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt}`),
]);

/** "Helpful" or "not quite" on a Tembo answer: one per person and answer, the latest choice kept. */
export const temboFeedback = sqliteTable("tembo_feedback", {
  messageId: text("messageId").notNull().references(() => channelMessage.id, { onDelete: "cascade" }),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: ["helpful", "not_quite"] }).notNull(),
  createdAt: integer("createdAt").notNull(),
  updatedAt: integer("updatedAt").notNull(),
}, (table) => [
  primaryKey({ columns: [table.messageId, table.userId] }),
  index("tembo_feedback_userId_idx").on(table.userId),
  check("tembo_feedback_kind_check", sql`${table.kind} IN ('helpful','not_quite')`),
  check("tembo_feedback_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt}`),
]);

// ─── Mentor connections (B-4.1; src/lib/mentoring/README.md) ─────────────────
// Epoch milliseconds, like channels. Who may read or act on a row is decided in
// src/lib/mentoring, never here.

const MENTOR_FORMATS = ["WRITTEN_REVIEW", "CALL_30_MIN", "QUICK_QUESTION"] as const;
const MENTOR_REQUEST_STATUSES = ["PENDING", "ACCEPTED", "REDIRECTED", "DECLINED", "WITHDRAWN"] as const;
/** Every format, the offer of a mentor who has not chosen. */
const ALL_MENTOR_FORMATS = JSON.stringify(MENTOR_FORMATS);

/**
 * A mentor's availability: one row per person, written only by themselves. Only people with the
 * MENTOR role are listed, so a row outlives a revoked role without showing anyone.
 */
export const mentorProfile = sqliteTable("mentor_profile", {
  userId: text("userId").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  headline: text("headline").notNull(),
  bio: text("bio").notNull().default(""),
  areas: jsonArray("areas"),
  formats: text("formats").notNull().default(ALL_MENTOR_FORMATS),
  monthlyCapacity: integer("monthlyCapacity").notNull().default(0),
  paused: integer("paused", { mode: "boolean" }).notNull().default(sql`0`),
  createdAt: epochMs("createdAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  check("mentor_profile_headline_check", sql`length(trim(${table.headline})) > 0 AND length(${table.headline}) <= 120`),
  check("mentor_profile_bio_check", sql`length(${table.bio}) <= 2000`),
  check("mentor_profile_areas_check", isJsonArray(table.areas)),
  check("mentor_profile_formats_check", sql`${isJsonArray(table.formats)} AND json_array_length(${table.formats}) > 0`),
  check("mentor_profile_capacity_check", sql`${table.monthlyCapacity} BETWEEN 0 AND 20`),
  check("mentor_profile_paused_check", sql`${table.paused} IN (0, 1)`),
  check("mentor_profile_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt}`),
]);

/**
 * A member asking a mentor for time. PENDING until the mentor accepts, redirects or declines it, or
 * the person asking withdraws it; only one request per pair is PENDING at a time. project is the
 * attached work as resolved when asked (a ProjectEmbed), with journeyVersion its revision.
 * acceptedAt places an accepted request in a month for capacity; channelId is the conversation it
 * opened. noteReasons are the moderation detectors' findings on the note, which mask contact details
 * for the mentor as in a channel.
 */
export const mentorRequest = sqliteTable("mentor_request", {
  id: cuid("id"),
  requesterId: text("requesterId").notNull().references(() => user.id, { onDelete: "cascade" }),
  mentorId: text("mentorId").notNull().references(() => user.id, { onDelete: "cascade" }),
  status: text("status", { enum: MENTOR_REQUEST_STATUSES }).notNull().default("PENDING"),
  format: text("format", { enum: MENTOR_FORMATS }).notNull(),
  note: text("note").notNull(),
  noteReasons: jsonArray("noteReasons"),
  journeyId: text("journeyId").references(() => communityJourney.id, { onDelete: "set null" }),
  journeyVersion: integer("journeyVersion"),
  project: text("project"),
  // A conversation is never deleted while a request points at it.
  channelId: text("channelId").references(() => channel.id),
  redirectedToId: text("redirectedToId").references(() => user.id, { onDelete: "set null" }),
  responseNote: text("responseNote"),
  acceptedAt: integer("acceptedAt"),
  decidedAt: integer("decidedAt"),
  createdAt: epochMs("createdAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  // No second PENDING request to the same mentor (B-4.1).
  uniqueIndex("mentor_request_pending_idx").on(table.requesterId, table.mentorId).where(sql`${table.status} = 'PENDING'`),
  // The mentor's list, newest first, and their spots: pending requests and this month's acceptances.
  index("mentor_request_mentor_idx").on(table.mentorId, table.createdAt, table.id),
  index("mentor_request_mentor_status_idx").on(table.mentorId, table.status, table.acceptedAt),
  index("mentor_request_requester_idx").on(table.requesterId, table.createdAt, table.id),
  index("mentor_request_channelId_idx").on(table.channelId).where(sql`${table.channelId} IS NOT NULL`),
  index("mentor_request_journeyId_idx").on(table.journeyId).where(sql`${table.journeyId} IS NOT NULL`),
  index("mentor_request_redirectedToId_idx").on(table.redirectedToId).where(sql`${table.redirectedToId} IS NOT NULL`),
  check("mentor_request_parties_check", sql`${table.requesterId} <> ${table.mentorId}`),
  check("mentor_request_status_check", sql`${table.status} IN ('PENDING','ACCEPTED','REDIRECTED','DECLINED','WITHDRAWN')`),
  check("mentor_request_format_check", sql`${table.format} IN ('WRITTEN_REVIEW','CALL_30_MIN','QUICK_QUESTION')`),
  check("mentor_request_note_check", sql`length(trim(${table.note})) > 0 AND length(${table.note}) <= 2000`),
  check("mentor_request_noteReasons_check", isJsonArray(table.noteReasons)),
  check("mentor_request_project_check", sql`(${table.project} IS NULL) = (${table.journeyVersion} IS NULL) AND (${table.project} IS NULL OR json_valid(${table.project})) AND coalesce(${table.journeyVersion}, 1) >= 1`),
  check("mentor_request_accepted_check", sql`(${table.status} = 'ACCEPTED') = (${table.acceptedAt} IS NOT NULL) AND (${table.status} = 'ACCEPTED') = (${table.channelId} IS NOT NULL)`),
  check("mentor_request_decided_check", sql`(${table.status} = 'PENDING') = (${table.decidedAt} IS NULL)`),
  check("mentor_request_redirect_check", sql`${table.redirectedToId} IS NULL OR ${table.status} = 'REDIRECTED'`),
  check("mentor_request_response_check", sql`${table.responseNote} IS NULL OR (${table.status} IN ('REDIRECTED','DECLINED') AND length(trim(${table.responseNote})) > 0 AND length(${table.responseNote}) <= 2000)`),
  check("mentor_request_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt} AND coalesce(${table.decidedAt}, ${table.createdAt}) >= ${table.createdAt} AND coalesce(${table.acceptedAt}, 0) >= 0`),
]);

const MENTOR_REQUEST_CASE_STATES = ["OPEN", "DECIDED"] as const;
const MENTOR_REQUEST_DECISIONS = ["KEEP", "REMOVE"] as const;

/**
 * A check on a mentor request's note (src/lib/mentoring/README.md, "Checks"), at most one per
 * request. Clef's near-certain abuse or the mentor's report opens it (clefReasons, and a
 * mentor_request_report row), and an admin decides: KEEP releases the request to the mentor, REMOVE
 * closes it (WITHDRAWN, closedRequest) if it still waits. While OPEN the request holds no spot and the mentor cannot act on
 * it. A report after a KEEP opens it again (openedAt), keeping the earlier decision until the next.
 */
export const mentorRequestCase = sqliteTable("mentor_request_case", {
  requestId: text("requestId").primaryKey().references(() => mentorRequest.id, { onDelete: "cascade" }),
  state: text("state", { enum: MENTOR_REQUEST_CASE_STATES }).notNull().default("OPEN"),
  clefReasons: jsonArray("clefReasons"),
  openedAt: integer("openedAt").notNull(),
  decision: text("decision", { enum: MENTOR_REQUEST_DECISIONS }),
  decisionReason: text("decisionReason"),
  decidedBy: text("decidedBy").references(() => user.id, { onDelete: "set null" }),
  decidedAt: integer("decidedAt"),
  // 1 when the REMOVE closed a waiting request; 0 when its asker had withdrawn it first.
  closedRequest: integer("closedRequest").notNull().default(0),
  createdAt: epochMs("createdAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  // The admin queue: one state, oldest first.
  index("mentor_request_case_queue_idx").on(table.state, table.openedAt, table.requestId),
  index("mentor_request_case_decidedBy_idx").on(table.decidedBy).where(sql`${table.decidedBy} IS NOT NULL`),
  check("mentor_request_case_state_check", sql`${table.state} IN ('OPEN','DECIDED')`),
  check("mentor_request_case_clefReasons_check", isJsonArray(table.clefReasons)),
  check("mentor_request_case_decision_check", sql`(${table.decision} IS NULL OR ${table.decision} IN ('KEEP','REMOVE'))
    AND (${table.decision} IS NULL) = (${table.decidedAt} IS NULL) AND (${table.decision} IS NULL) = (${table.decisionReason} IS NULL)
    AND (${table.state} = 'OPEN' OR ${table.decision} IS NOT NULL)
    AND (${table.decisionReason} IS NULL OR (length(trim(${table.decisionReason})) > 0 AND length(${table.decisionReason}) <= 2000))`),
  check("mentor_request_case_closed_check", sql`${table.closedRequest} IN (0, 1) AND (${table.closedRequest} = 0 OR ${table.decision} = 'REMOVE')`),
  check("mentor_request_case_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt} AND ${table.openedAt} >= 0`),
]);

/** The mentor's report of a request's note: one per request, since only its mentor may report it. */
export const mentorRequestReport = sqliteTable("mentor_request_report", {
  requestId: text("requestId").primaryKey().references(() => mentorRequest.id, { onDelete: "cascade" }),
  reporterId: text("reporterId").notNull().references(() => user.id, { onDelete: "cascade" }),
  reason: text("reason").notNull(),
  createdAt: epochMs("createdAt"),
}, (table) => [
  index("mentor_request_report_reporterId_idx").on(table.reporterId),
  check("mentor_request_report_reason_check", sql`length(trim(${table.reason})) > 0 AND length(${table.reason}) <= 2000`),
]);

// ─── In-app calls (migration 0043; src/lib/meetings/README.md) ───────────────
// Epoch milliseconds, like channels. Every call belongs to one channel, whose readers are its
// audience (channelAccessFor); who may join, host or watch is decided in src/lib/meetings and
// lib/recordings/access.ts, never here. The limits are constants in lib/meetings/rules.ts and the
// booked and limit minutes of each call; these checks hold only what can never change.

const inList = (column: AnySQLiteColumn, values: readonly string[]) =>
  sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(","))})`;

/**
 * One call on one date. Each date of a series is its own meeting, and an ended one never reopens.
 * Other tables cite it (recordings, confirmations, seats), so it must never be rebuilt: its allowed
 * values, title, minutes, times, a check-in's revision and its end are held by 0043's triggers, which
 * a later migration can replace, and no table checks, which drizzle-kit changes by rebuilding.
 * hardEndAt is set when the room opens (a check-in's when both people are in), and the clock ends
 * the call there. journeyId and journeyVersion are the work a check-in is about; messageId is the
 * call's card in its channel; providerMeetingId stays empty until the room first opens, since the
 * provider's meetings can never be deleted.
 */
export const meeting = sqliteTable("meeting", {
  id: cuid("id"),
  channelId: text("channelId").notNull().references(() => channel.id, { onDelete: "cascade" }),
  purpose: text("purpose", { enum: MEETING_PURPOSES }).notNull(),
  title: text("title").notNull(),
  /** The dates scheduled together share one; a date is moved or cancelled alone. */
  seriesId: text("seriesId"),
  scheduledStartAt: integer("scheduledStartAt").notNull(),
  bookedMinutes: integer("bookedMinutes").notNull(),
  limitMinutes: integer("limitMinutes").notNull(),
  recordingPolicy: text("recordingPolicy", { enum: MEETING_RECORDING_POLICIES }).notNull(),
  state: text("state", { enum: MEETING_STATES }).notNull().default("SCHEDULED"),
  openedAt: integer("openedAt"),
  hardEndAt: integer("hardEndAt"),
  endedAt: integer("endedAt"),
  endReason: text("endReason", { enum: MEETING_END_REASONS }),
  journeyId: text("journeyId").references(() => communityJourney.id, { onDelete: "set null" }),
  journeyVersion: integer("journeyVersion"),
  messageId: text("messageId").references(() => channelMessage.id, { onDelete: "set null" }),
  providerMeetingId: text("providerMeetingId"),
  createdBy: text("createdBy").references(() => user.id, { onDelete: "set null" }),
  createdAt: epochMs("createdAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  // A channel's calls in time order: its upcoming sessions, and the card's lookups.
  index("meeting_channel_idx").on(table.channelId, table.scheduledStartAt),
  // The clock's work: calls to open reminders for, and live calls to end.
  index("meeting_state_idx").on(table.state, table.scheduledStartAt),
  index("meeting_seriesId_idx").on(table.seriesId).where(sql`${table.seriesId} IS NOT NULL`),
  index("meeting_journeyId_idx").on(table.journeyId).where(sql`${table.journeyId} IS NOT NULL`),
  index("meeting_messageId_idx").on(table.messageId).where(sql`${table.messageId} IS NOT NULL`),
  index("meeting_createdBy_idx").on(table.createdBy).where(sql`${table.createdBy} IS NOT NULL`),
  uniqueIndex("meeting_providerMeetingId_idx").on(table.providerMeetingId).where(sql`${table.providerMeetingId} IS NOT NULL`),
]);

/**
 * One place in a live call, one per person: the only thing a join token is minted for. HELD while
 * they are in; RELEASED when they leave or have been gone too long; REMOVED by a host, which keeps
 * them out. Every seat is deleted when the call ends, so no record of who attended survives.
 */
export const meetingSeat = sqliteTable("meeting_seat", {
  meetingId: text("meetingId").notNull().references(() => meeting.id, { onDelete: "cascade" }),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  role: text("role", { enum: MEETING_SEAT_ROLES }).notNull(),
  state: text("state", { enum: MEETING_SEAT_STATES }).notNull().default("HELD"),
  /** The provider's participant, deleted with the seat to revoke its token; empty until the provider adds them. */
  providerParticipantId: text("providerParticipantId"),
  lastSeenAt: integer("lastSeenAt").notNull(),
  createdAt: epochMs("createdAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  primaryKey({ columns: [table.meetingId, table.userId] }),
  // The seat claim counts a call's held seats by role.
  index("meeting_seat_state_idx").on(table.meetingId, table.state, table.role),
  index("meeting_seat_userId_idx").on(table.userId),
  uniqueIndex("meeting_seat_participant_idx").on(table.providerParticipantId).where(sql`${table.providerParticipantId} IS NOT NULL`),
  check("meeting_seat_role_check", inList(table.role, MEETING_SEAT_ROLES)),
  check("meeting_seat_state_check", inList(table.state, MEETING_SEAT_STATES)),
  check("meeting_seat_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt} AND ${table.lastSeenAt} >= 0`),
]);

/**
 * Each person's answer to recording a call between two people, given before joining, with the
 * version of the words they agreed to. Deleted with the recording, or when the call ends unrecorded.
 */
export const meetingConsent = sqliteTable("meeting_consent", {
  meetingId: text("meetingId").notNull().references(() => meeting.id, { onDelete: "cascade" }),
  userId: text("userId").notNull().references(() => user.id, { onDelete: "cascade" }),
  answer: text("answer", { enum: MEETING_CONSENT_ANSWERS }).notNull(),
  wordingVersion: integer("wordingVersion").notNull(),
  answeredAt: integer("answeredAt").notNull(),
}, (table) => [
  primaryKey({ columns: [table.meetingId, table.userId] }),
  index("meeting_consent_userId_idx").on(table.userId),
  check("meeting_consent_answer_check", inList(table.answer, MEETING_CONSENT_ANSWERS)),
  check("meeting_consent_wording_check", sql`${table.wordingVersion} >= 1`),
  check("meeting_consent_time_check", sql`${table.answeredAt} >= 0`),
]);

/**
 * A call's recording on its way in, at most one per call: the provider's recording, the spending
 * reserved for it and what it really used, the file in the ingest bucket, and the `recording` it
 * became. attempts and lastError are the clock's retries.
 */
export const meetingRecording = sqliteTable("meeting_recording", {
  id: cuid("id"),
  meetingId: text("meetingId").notNull().references(() => meeting.id, { onDelete: "cascade" }),
  state: text("state", { enum: MEETING_RECORDING_STATES }).notNull().default("STARTING"),
  providerRecordingId: text("providerRecordingId"),
  reservedSeconds: integer("reservedSeconds").notNull().default(0),
  usedSeconds: integer("usedSeconds"),
  ingestKey: text("ingestKey"),
  recordingId: text("recordingId").references(() => recording.id, { onDelete: "set null" }),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("lastError"),
  startedAt: integer("startedAt"),
  stoppedAt: integer("stoppedAt"),
  createdAt: epochMs("createdAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  uniqueIndex("meeting_recording_meetingId_idx").on(table.meetingId),
  // The clock's work: recordings still on their way in.
  index("meeting_recording_state_idx").on(table.state, table.updatedAt),
  uniqueIndex("meeting_recording_provider_idx").on(table.providerRecordingId).where(sql`${table.providerRecordingId} IS NOT NULL`),
  uniqueIndex("meeting_recording_recordingId_idx").on(table.recordingId).where(sql`${table.recordingId} IS NOT NULL`),
  check("meeting_recording_state_check", inList(table.state, MEETING_RECORDING_STATES)),
  check("meeting_recording_seconds_check", sql`${table.reservedSeconds} >= 0 AND coalesce(${table.usedSeconds}, 0) >= 0 AND ${table.attempts} >= 0`),
  check("meeting_recording_error_check", sql`${table.lastError} IS NULL OR length(${table.lastError}) <= 2000`),
  check("meeting_recording_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt} AND coalesce(${table.startedAt}, 0) >= 0 AND coalesce(${table.stoppedAt}, ${table.startedAt}, 0) >= coalesce(${table.startedAt}, 0)`),
]);

/**
 * A suggested call in a direct conversation: who suggested it, a check-in on one revision of one
 * piece of work or a plain call, up to three times (epoch milliseconds, as a JSON array), whether
 * they asked to record, and its state. One OPEN suggestion per conversation. meetingId is the call
 * it booked, or the booked call a new round of times would move; messageId is its card.
 */
export const callProposal = sqliteTable("call_proposal", {
  id: cuid("id"),
  channelId: text("channelId").notNull().references(() => channel.id, { onDelete: "cascade" }),
  proposedBy: text("proposedBy").notNull().references(() => user.id, { onDelete: "cascade" }),
  purpose: text("purpose", { enum: CALL_PROPOSAL_PURPOSES }).notNull(),
  journeyId: text("journeyId").references(() => communityJourney.id, { onDelete: "set null" }),
  journeyVersion: integer("journeyVersion"),
  times: text("times").notNull(),
  bookedMinutes: integer("bookedMinutes").notNull(),
  askToRecord: integer("askToRecord", { mode: "boolean" }).notNull().default(false),
  state: text("state", { enum: CALL_PROPOSAL_STATES }).notNull().default("OPEN"),
  meetingId: text("meetingId").references(() => meeting.id, { onDelete: "set null" }),
  messageId: text("messageId").references(() => channelMessage.id, { onDelete: "set null" }),
  decidedAt: integer("decidedAt"),
  createdAt: epochMs("createdAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  uniqueIndex("call_proposal_open_idx").on(table.channelId).where(sql`${table.state} = 'OPEN'`),
  index("call_proposal_channel_idx").on(table.channelId, table.createdAt),
  index("call_proposal_proposedBy_idx").on(table.proposedBy),
  index("call_proposal_journeyId_idx").on(table.journeyId).where(sql`${table.journeyId} IS NOT NULL`),
  index("call_proposal_meetingId_idx").on(table.meetingId).where(sql`${table.meetingId} IS NOT NULL`),
  index("call_proposal_messageId_idx").on(table.messageId).where(sql`${table.messageId} IS NOT NULL`),
  check("call_proposal_purpose_check", inList(table.purpose, CALL_PROPOSAL_PURPOSES)),
  check("call_proposal_state_check", inList(table.state, CALL_PROPOSAL_STATES)),
  // A check-in is always about one revision of one piece of work.
  check("call_proposal_journey_check", sql`(${table.purpose} <> 'CHECKIN' OR ${table.journeyVersion} IS NOT NULL) AND coalesce(${table.journeyVersion}, 1) >= 1`),
  check("call_proposal_times_check", sql`${isJsonArray(table.times)} AND json_array_length(${table.times}) BETWEEN 1 AND 3`),
  check("call_proposal_minutes_check", sql`${table.bookedMinutes} >= 1`),
  check("call_proposal_askToRecord_check", sql`${table.askToRecord} IN (0, 1)`),
  check("call_proposal_decided_check", sql`(${table.state} = 'OPEN') = (${table.decidedAt} IS NULL)`),
  check("call_proposal_time_check", sql`${table.createdAt} >= 0 AND ${table.updatedAt} >= ${table.createdAt} AND coalesce(${table.decidedAt}, ${table.createdAt}) >= ${table.createdAt}`),
]);

/**
 * TTV's own count of what calls cost, one row per UTC month (`YYYY-MM`): recording seconds
 * reserved by recordings not yet finished, recording seconds used, and participant seconds.
 * alertedAt is when the month's spending first crossed the alert, so the alert is written once.
 */
export const meetingUsageMonth = sqliteTable("meeting_usage_month", {
  month: text("month").primaryKey(),
  recordingSecondsReserved: integer("recordingSecondsReserved").notNull().default(0),
  recordingSecondsUsed: integer("recordingSecondsUsed").notNull().default(0),
  participantSeconds: integer("participantSeconds").notNull().default(0),
  alertedAt: integer("alertedAt"),
  updatedAt: epochMs("updatedAt"),
}, (table) => [
  check("meeting_usage_month_month_check", sql`${table.month} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]' AND substr(${table.month}, 6, 2) BETWEEN '01' AND '12'`),
  check("meeting_usage_month_seconds_check", sql`${table.recordingSecondsReserved} >= 0 AND ${table.recordingSecondsUsed} >= 0 AND ${table.participantSeconds} >= 0`),
  check("meeting_usage_month_time_check", sql`${table.updatedAt} >= 0 AND coalesce(${table.alertedAt}, 0) >= 0`),
]);
