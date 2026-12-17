import { resetDatabase, closeAll } from '../lib/db.mjs';
const notices = await resetDatabase();
const odd = notices.filter(n => !/already exists|does not exist, skipping|skipping/.test(n));
if (odd.length) console.log('notices:', odd);
await closeAll(); console.log('migrations OK');
