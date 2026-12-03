// Initial table bootstrap. The additive sync installs indexes after adding
// missing columns to existing, unstamped databases.
import { TABLES, buildCreateTableSql } from "../schema.js";

export default {
  version: 1,
  name: "initial",
  up(db) {
    for (const [name, def] of Object.entries(TABLES)) {
      db.exec(buildCreateTableSql(name, def));
    }
  },
};
