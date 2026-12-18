import { defineConfig } from "drizzle-kit";

// Migrations are generated from the FROZEN shared schema (read-only for this package).
// Output ./drizzle is loaded at startup by drizzle-orm/node-postgres/migrator.
export default defineConfig({
	schema: "../platform-shared/src/schema.ts",
	out: "./drizzle",
	dialect: "postgresql",
});
