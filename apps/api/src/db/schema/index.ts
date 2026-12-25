import { drizzle } from "drizzle-orm/node-postgres";
import { pool } from "../../config/db.js";
export { pool, databasePoolStats, isDatabaseUnavailable } from "../../config/db.js";

export const db = drizzle(pool);
