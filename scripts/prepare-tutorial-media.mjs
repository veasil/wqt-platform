import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Run against the release workspace before packaging it; never accept a different draft silently.
const manifest = JSON.parse(await readFile(new URL('../public/player/media/tutorial-manifest.json', import.meta.url), 'utf8'));
const source = process.argv[2];
if (!source) throw new Error('Usage: node scripts/prepare-tutorial-media.mjs <V4-1080p.mp4>');
const data = await readFile(source);
if (createHash('sha256').update(data).digest('hex') !== manifest.sha256) throw new Error('Tutorial video SHA256 mismatch');
const target = new URL('../public/player/media/' + manifest.file, import.meta.url);
await mkdir(new URL('.', target), { recursive: true });
await writeFile(target, data);
console.log(`Prepared verified tutorial media: ${fileURLToPath(target)} (${data.length} bytes)`);
