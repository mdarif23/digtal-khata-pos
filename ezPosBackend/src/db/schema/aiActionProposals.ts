import { index, integer, jsonb, pgTable, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { businesses } from "./businesses.js";
import { users } from "./users.js";

export const aiActionProposals = pgTable("ai_action_proposals", {
  id: uuid().primaryKey(),
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  payload: jsonb().notNull(),
  snapshot: jsonb().notNull(),
  digest: varchar({ length: 64 }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
}, (t) => [index("ai_action_proposals_owner_idx").on(t.businessId, t.actorUserId, t.confirmedAt.desc()),
  index("ai_action_proposals_expiry_idx").on(t.expiresAt).where(sql`${t.confirmedAt} IS NULL`)]);
