import { integer, jsonb, pgTable, timestamp, varchar } from "drizzle-orm/pg-core";
import type { EncryptedSecret } from "../../utils/encryption.js";
import { businesses } from "./businesses.js";

export const steadfastCourierConfigs = pgTable("steadfast_courier_configs", {
  businessId: integer("business_id").primaryKey().references(() => businesses.id),
  credentialsEncrypted: jsonb("credentials_encrypted").$type<EncryptedSecret>().notNull(),
  webhookTokenHash: varchar("webhook_token_hash", { length: 64 }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
