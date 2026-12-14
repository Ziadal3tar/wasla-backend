import { pool } from './db.js';
import { migrate } from './migrations.js';
try {
  await migrate();
} finally {
  await pool.end();
}
