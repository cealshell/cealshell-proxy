import pkg from 'pg';
import dotenv from 'dotenv';

const { Pool } = pkg;
dotenv.config();

export const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432'),
  database: process.env.DB_NAME || 'cealshell',
  user: process.env.DB_USER || 'cealshell',
  password: process.env.DB_PASSWORD,
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle client', err);
});

export async function query(sql: string, params?: any[]) {
  try {
    const start = Date.now();
    const res = await pool.query(sql, params);
    const duration = Date.now() - start;
    console.log(`Executed query in ${duration}ms`);
    return res;
  } catch (error) {
    console.error('Database query error:', error);
    throw error;
  }
}

export async function initializeDatabase() {
  try {
    const res = await pool.query('SELECT NOW()');
    console.log('✓ Database connection established');
    return true;
  } catch (error) {
    console.error('✗ Database connection failed:', error);
    throw error;
  }
}

export async function closePool() {
  await pool.end();
  console.log('✓ Database pool closed');
}
