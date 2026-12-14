import { createServer } from 'node:http';
import { createApp } from '../dist/app.js';
import { attachRealtime } from '../dist/realtime.js';
import { portfolio } from '../dist/db.js';
if (!portfolio) throw Error('This entry point requires an isolated portfolio database');
const server = createServer(createApp());
attachRealtime(server);
export default server;
