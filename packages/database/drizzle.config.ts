import { defineConfig } from 'drizzle-kit';

// drizzle-kit reads WORKDECK_DB_PATH / WORKDECK_DATA_DIR at migration time.
// Generated SQL migrations land in ./migrations (packages/database/migrations).
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/schema.ts',
  out: './migrations',
  dbCredentials: {
    url:
      process.env['WORKDECK_DB_PATH'] ??
      `${process.env['WORKDECK_DATA_DIR'] ?? './data'}/workdeck.sqlite`,
  },
});
