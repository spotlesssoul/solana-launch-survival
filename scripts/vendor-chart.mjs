// Vendor chart.js into public/vendor/ so the dashboard has no CDN
// dependency. Runs automatically on `npm install` (postinstall) and can be
// re-run manually: `node scripts/vendor-chart.mjs`.
// Cross-platform: plain Node fs copy, no shell commands.
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(ROOT, 'node_modules', 'chart.js', 'dist', 'chart.umd.min.js');
const destDir = join(ROOT, 'public', 'vendor');
const dest = join(destDir, 'chart.umd.min.js');

if (!existsSync(src)) {
  console.error('vendor-chart: chart.js not found in node_modules — run `npm install` first.');
  process.exit(1);
}
mkdirSync(destDir, { recursive: true });
copyFileSync(src, dest);
console.log(`vendor-chart: chart.umd.min.js -> public/vendor/chart.umd.min.js`);
