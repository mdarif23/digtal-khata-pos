import { date, integer, jsonb, pgTable, primaryKey } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { users } from "./users.js";

export const aiBriefingPreferences = pgTable("ai_briefing_preferences", {
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  settings: jsonb().notNull(),
  lastCheckedOn: date("last_checked_on"),
}, (table) => [primaryKey({ columns: [table.businessId, table.actorUserId] })]);
