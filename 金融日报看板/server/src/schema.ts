import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per day (Asia/Shanghai date key): the full daily-brief payload as
// JSON, written only by the refresh action. Kept indefinitely so past issues
// stay browsable.
export const snapshots = sqliteTable("snapshots", {
  dateKey: text("date_key").primaryKey(),
  payload: text("payload").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
