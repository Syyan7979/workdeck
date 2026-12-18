// Inferred TypeScript models for the Workdeck schema — one select type and
// one insert type per table, derived from the Drizzle table objects in
// ./schema.js (which is the single source of truth).
import type { InferInsertModel, InferSelectModel } from 'drizzle-orm';
import type {
  activity,
  appConfig,
  artifactRoots,
  artifacts,
  hosts,
  operations,
  preferences,
  projects,
  pushSubscriptions,
  terminals,
  worktrees,
} from './schema.js';

export type AppConfigEntry = InferSelectModel<typeof appConfig>;
export type NewAppConfigEntry = InferInsertModel<typeof appConfig>;

export type Host = InferSelectModel<typeof hosts>;
export type NewHost = InferInsertModel<typeof hosts>;

export type Project = InferSelectModel<typeof projects>;
export type NewProject = InferInsertModel<typeof projects>;

export type Terminal = InferSelectModel<typeof terminals>;
export type NewTerminal = InferInsertModel<typeof terminals>;

export type Worktree = InferSelectModel<typeof worktrees>;
export type NewWorktree = InferInsertModel<typeof worktrees>;

export type Activity = InferSelectModel<typeof activity>;
export type NewActivity = InferInsertModel<typeof activity>;

export type Preference = InferSelectModel<typeof preferences>;
export type NewPreference = InferInsertModel<typeof preferences>;

export type PushSubscription = InferSelectModel<typeof pushSubscriptions>;
export type NewPushSubscription = InferInsertModel<typeof pushSubscriptions>;

export type Operation = InferSelectModel<typeof operations>;
export type NewOperation = InferInsertModel<typeof operations>;

export type ArtifactRoot = InferSelectModel<typeof artifactRoots>;
export type NewArtifactRoot = InferInsertModel<typeof artifactRoots>;

export type Artifact = InferSelectModel<typeof artifacts>;
export type NewArtifact = InferInsertModel<typeof artifacts>;
