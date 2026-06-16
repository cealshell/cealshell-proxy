import { createSchema, dropAllTables } from './schema.js';
import { initializeDatabase, closePool } from './connection.js';

/**
 * Migration runner.
 *
 * Default behaviour is SAFE and idempotent: it only creates missing tables,
 * indexes and columns (every statement uses IF NOT EXISTS), so it can be run
 * against a populated production database without touching existing data.
 *
 * The old behaviour — dropping every table first — wiped production data on an
 * ordinary `npm run migrate`. That destructive path is now opt-in only and
 * requires BOTH an explicit flag and a typed confirmation:
 *
 *   RESET_DB=I_UNDERSTAND_THIS_DELETES_ALL_DATA npm run migrate -- --reset
 */
async function migrate() {
  const wantsReset = process.argv.includes('--reset');
  const RESET_PHRASE = 'I_UNDERSTAND_THIS_DELETES_ALL_DATA';

  try {
    await initializeDatabase();

    if (wantsReset) {
      if (process.env.RESET_DB !== RESET_PHRASE) {
        console.error(
          `✗ Refusing to reset: a --reset migration DROPS ALL TABLES and deletes every row.\n` +
          `  To proceed intentionally, re-run with:\n` +
          `  RESET_DB=${RESET_PHRASE} npm run migrate -- --reset`
        );
        await closePool();
        process.exit(1);
      }
      await dropAllTables();
    }

    await createSchema();
    console.log('✓ Migration completed successfully');
    await closePool();
    process.exit(0);
  } catch (error) {
    console.error('✗ Migration failed:', error);
    await closePool();
    process.exit(1);
  }
}

migrate();
