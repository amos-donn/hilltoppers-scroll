// Saves one copy of the mashup page for local tests and inspection.
// The sync pipeline fetches the page itself; this script is only for offline
// work, and it reads the page once.

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fetchPage } from './sync.mjs';

const root = path.resolve(import.meta.dirname, '..');
const target = path.join(root, 'research/mashup.html');

const html = await fetchPage();
await mkdir(path.dirname(target), { recursive: true });
await writeFile(target, html);
console.log(`saved ${(html.length / 1024).toFixed(0)} KiB to research/mashup.html`);
