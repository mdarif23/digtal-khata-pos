import { foreignKey, index, integer, jsonb, pgTable, serial, timestamp, unique, uuid, varchar } from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
import { users } from "./users.js";

export const aiConversations = pgTable("ai_conversations", {
  id: uuid().primaryKey().defaultRandom(),
  businessId: integer("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" }),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  title: varchar({ length: 100 }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  unique("ai_conversations_owner_id_uq").on(table.businessId, table.actorUserId, table.id),
  index("ai_conversations_owner_updated_idx").on(table.businessId, table.actorUserId, table.updatedAt, table.id),
]);

export const aiConversationTurns = pgTable("ai_conversation_turns", {
  id: serial().primaryKey(),
  businessId: integer("business_id").notNull(),
  actorUserId: integer("actor_user_id").notNull(),
  conversationId: uuid("conversation_id").notNull(),
  requestId: uuid("request_id").notNull(),
  question: varchar({ length: 2000 }).notNull(),
  answer: jsonb().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  foreignKey({ name: "ai_turns_conversation_owner_fk", columns: [table.businessId, table.actorUserId, table.conversationId],
    foreignColumns: [aiConversations.businessId, aiConversations.actorUserId, aiConversations.id] }).onDelete("cascade"),
  unique("ai_turns_business_request_uq").on(table.businessId, table.requestId),
  index("ai_turns_conversation_idx").on(table.conversationId, table.id),
]);
