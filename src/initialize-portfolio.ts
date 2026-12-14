import { initialize } from './portfolio.js';
import { raw } from './db.js';
try {
  await initialize();
} catch {
  console.error('Portfolio initialization failed');
  process.exitCode = 1;
} finally {
  await raw.end();
}
