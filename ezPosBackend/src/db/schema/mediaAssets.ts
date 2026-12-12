import {
  pgTable,
  uuid,
  text,
  integer,
  bigint,
  timestamp,
  jsonb,
  unique,
  index,
} from "drizzle-orm/pg-core";
import { businesses } from "./businesses.js";
export const mediaAssets = pgTable(
  "media_assets",
  {
    id: uuid().primaryKey(),
    businessId: integer("business_id")
      .notNull()
      .references(() => businesses.id),
    provider: text().notNull(),
    location: text().notNull(),
    filename: text().notNull(),
    mime: text().notNull(),
    originalBytes: integer("original_bytes").notNull(),
    bytes: bigint({ mode: "number" }).notNull(),
    width: integer().notNull(),
    height: integer().notNull(),
    checksum: text().notNull(),
    objects: jsonb().notNull(),
    uploadedBy: integer("uploaded_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    state: text().notNull(),
    deleteAt: timestamp("delete_at", { withTimezone: true }),
  },
  (t) => [
    unique().on(t.id, t.businessId),
    index("media_library").on(t.businessId, t.createdAt.desc()),
  ],
);
