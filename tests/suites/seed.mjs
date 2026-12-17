// Fresh database + two confirmed test accounts (password Passw0rd!x)
import { resetDatabase, createUser, closeAll } from '../lib/db.mjs';
await resetDatabase({ log: () => {} });
const a = await createUser('asha.k@gmail.com', 'Asha Kumar'); const b = await createUser('ben.r@gmail.com', 'Ben Rao');
await createUser('chris.m@gmail.com', 'Chris Mathew');
await closeAll(); console.log(JSON.stringify({ a: a.id, b: b.id }));
