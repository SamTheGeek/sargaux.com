import { defineConfig } from 'drizzle-kit';

// Only `drizzle-kit generate` is used, which needs no database.
// Migrations are applied by `npm run db:migrate`.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema.ts',
  out: './drizzle',
});
