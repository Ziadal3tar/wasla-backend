import 'dotenv/config';
import { initializePush } from './push-keys.js';
if (!process.env.WASLA_PUSH_DIR) throw Error('Configure WASLA_PUSH_DIR outside the project first');
initializePush(process.env.WASLA_PUSH_DIR);
console.log('Private push key file ready');
