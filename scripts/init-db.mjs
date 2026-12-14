import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import pg from 'pg';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('DATABASE_URL is not set in .env');
  process.exit(1);
}

const schemaPath = path.resolve(__dirname, '..', 'sql', 'schema.sql');
const sql = await fs.readFile(schemaPath, 'utf-8');

const pool = new pg.Pool({ connectionString: databaseUrl });
try {
  await pool.query(sql);
  // Purge legacy demo accounts if they exist from earlier prototype runs
  const removed = await pool.query(
    `DELETE FROM users WHERE id IN ('user-alex', 'user-sarah') RETURNING id`
  );
  if (removed.rowCount && removed.rowCount > 0) {
    console.log('Removed legacy demo users:', removed.rows.map((r) => r.id).join(', '));
  }
  const { rows } = await pool.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
  );
  console.log('Enterprise schema applied successfully. Tables:', rows.map((r) => r.tablename).join(', '));
} finally {
  await pool.end();
}
