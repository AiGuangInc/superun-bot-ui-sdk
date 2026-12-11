import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync(new URL('../dist/ui/', import.meta.url), { recursive: true });
copyFileSync(new URL('../src/ui/styles.css', import.meta.url), new URL('../dist/ui/styles.css', import.meta.url));
