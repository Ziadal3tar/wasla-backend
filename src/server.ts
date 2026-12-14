import express from 'express';
import { resolve } from 'node:path';
import { attachRealtime } from './realtime.js';
import { createApp } from './app.js';
import { env, pool } from './db.js';
const host = express();
host.disable('x-powered-by');
const app = createApp();
if (process.env.SERVE_BUILD === '1') {
  const dir = resolve(
    '../dist/' + (process.env.PORTFOLIO_MODE === 'true' ? 'portfolio' : 'final') + '/browser',
  );
  host.use((req, res, next) => (req.path.startsWith('/api/') ? app(req, res, next) : next()));
  host.use(express.static(dir, { maxAge: 0 }));
  host.get('/{*rest}', (_, res) => res.sendFile(resolve(dir, 'index.html')));
} else host.use(app);
const server = host.listen(env.PORT, process.env.BIND_ALL === '1' ? '0.0.0.0' : '127.0.0.1', () =>
  console.log('Wasla API listening', env.PORT),
);
const io = attachRealtime(server);
const cleanup = setInterval(() => {
  if (process.env.PORTFOLIO_MODE !== 'true')
    pool.query('DELETE FROM sessions WHERE expires<=now()').catch(() => console.error('Cleanup failed'));
}, 600000);
function shutdown() {
  clearInterval(cleanup);
  setTimeout(() => process.exit(1), 10000).unref();
  io.close(async () => {
    await pool.end();
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
