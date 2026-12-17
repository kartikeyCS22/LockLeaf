// Where things live, relative to this folder (LockLeaf/tests). Override the app folder with LOCKLEAF_DIR.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const STACK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const APP = process.env.LOCKLEAF_DIR || path.resolve(STACK, '..');
