import { sql, type SQL } from "drizzle-orm";

export type ReportLocationScope = number | readonly number[];

export function reportLocationFilter(column: SQL, scope: ReportLocationScope | undefined) {
  if (scope === undefined) return sql``;
  if (typeof scope === "number") return sql` AND ${column} = ${scope}`;
  if (scope.length === 0) return sql` AND FALSE`;
  return sql` AND ${column} IN (${sql.join(scope.map((id) => sql`${id}`), sql`, `)})`;
}
