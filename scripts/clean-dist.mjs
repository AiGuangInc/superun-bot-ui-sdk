import { rmSync } from 'node:fs';

// Removed/renamed modules must disappear from the next package, even in an existing checkout.
rmSync(new URL('../dist/', import.meta.url), { recursive: true, force: true });
