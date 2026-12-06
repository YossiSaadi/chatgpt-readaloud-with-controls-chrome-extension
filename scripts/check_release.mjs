// Checks what we ship, after `pnpm build` (and `pnpm build:zip` when a zip
// path is given):
//   node scripts/check_release.mjs dist [chatgpt-...-<version>.zip]
// The content scripts are classic scripts: an ES `import`/`export` or a shared
// chunk would make the extension silently do nothing, and the unit tests
// (which transpile single files) would stay green.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const [dist = 'dist', zip] = process.argv.slice(2);
const problems = [];
const fail = (message) => problems.push(message);

const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [relative(dist, path)];
  });
const shipped = files(dist).sort();

// Exactly our three scripts, each self-contained
const scripts = shipped.filter((path) => path.endsWith('.js'));
const expected = ['background.js', 'index.js', 'interceptor.js'];
if (JSON.stringify(scripts) !== JSON.stringify(expected)) fail(`scripts are ${scripts.join(', ')}, expected ${expected.join(', ')}`);
for (const name of scripts) {
  const code = readFileSync(join(dist, name), 'utf8');
  if (/^\s*(import|export)\b/m.test(code) || /\bimport\s*\(/.test(code)) fail(`${name} has an ES import/export`);
}

// Nothing but what the extension uses
for (const path of shipped) {
  if (/\.(map|ts)$/.test(path) || path === 'readme.png') fail(`${path} should not ship`);
}

// Every icon the manifest names exists and is a PNG
const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));
const png = (path) => readFileSync(join(dist, path)).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
for (const path of Object.values(manifest.icons ?? {})) {
  if (!existsSync(join(dist, path))) fail(`icon ${path} is missing`);
  else if (!png(path)) fail(`icon ${path} is not a PNG`);
}

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
if (manifest.version !== version) fail(`dist manifest is ${manifest.version}, package.json is ${version}`);

// The store zip: the same files, the dev-only key removed
if (zip) {
  const listed = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line && !line.endsWith('/'))
    .sort();
  if (JSON.stringify(listed) !== JSON.stringify(shipped)) fail('the zip does not hold exactly the files in dist');
  const zipped = JSON.parse(execFileSync('unzip', ['-p', zip, 'manifest.json'], { encoding: 'utf8' }));
  if ('key' in zipped) fail('the zip manifest still has "key" (the store rejects it)');
  if (zipped.version !== version) fail(`the zip manifest is ${zipped.version}, package.json is ${version}`);
  if (!zip.endsWith(`-${version}.zip`)) fail(`zip name ${zip} does not end in -${version}.zip`);
}

if (problems.length) {
  console.error(problems.map((line) => `✗ ${line}`).join('\n'));
  process.exit(1);
}
console.log(`✓ ${shipped.length} files checked${zip ? ` (and ${zip})` : ''}`);
