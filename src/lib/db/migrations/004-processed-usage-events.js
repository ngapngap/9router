import { TABLES, buildCreateTableSql } from "../schema.js";

export default {
  version: 4,
  name: "processed-usage-events",
  up(db) {
    const schema = TABLES.processedUsageEvents;
    db.exec(buildCreateTableSql("processedUsageEvents", schema));
    for (const index of schema.indexes) db.exec(index);
  },
};
