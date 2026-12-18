import { defineConfig } from 'drizzle-kit';

// drizzle-kit reads WORKDECK_DB_PATH / WORKDECK_DATA_DIR at generation and
// migration time; the schema itself is a G0 placeholder (see src/schema.ts).
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/schema.ts',
  out: './drizzle',
  dbCredentials: {
    url:
      process.env['WORKDECK_DB_PATH'] ??
      `${process.env['WORKDECK_DATA_DIR'] ?? './data'}/workdeck.sqlite`,
  },
});
