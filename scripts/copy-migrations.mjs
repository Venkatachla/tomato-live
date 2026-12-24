import { mkdir, readdir, copyFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const source = resolve('src/db/migrations');
const destination = resolve('dist/db/migrations');
await mkdir(destination, { recursive: true });
for (const file of (await readdir(source)).filter((name) => name.endsWith('.sql'))) {
  await copyFile(resolve(source, file), resolve(destination, file));
}
