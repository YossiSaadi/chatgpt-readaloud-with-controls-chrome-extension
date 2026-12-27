// Checks what we ship, after `pnpm build` (and `pnpm build:zip` when a zip
// path is given):
//   node scripts/check_release.mjs dist [chatgpt-...-<version>.zip]
// The content scripts are classic scripts: an ES `import`/`export`, an
// `import.meta` or a shared chunk would make the extension silently do
// nothing, and the unit tests (which transpile single files) would stay green.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import vm from 'node:vm';

const [dist = 'dist', zip] = process.argv.slice(2);
const problems = [];
const fail = (message) => problems.push(message);

const files = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [relative(dist, path)];
  });
const shipped = files(dist).sort();
const manifest = JSON.parse(readFileSync(join(dist, 'manifest.json'), 'utf8'));

// Only what the extension uses (an allowlist: a stray .DS_Store, CSS asset,
// sourcemap or chunk fails)
const ALLOWED = [
  /^(background|index|interceptor)\.js$/,
  /^manifest\.json$/,
  /^(README|privacy)\.md$/,
  /^icons\/icon(16|32|48|128)\.png$/,
  /^_locales\/[A-Za-z0-9_]+\/messages\.json$/,
];
for (const path of shipped) {
  if (!ALLOWED.some((pattern) => pattern.test(path))) fail(`${path} should not ship`);
}

// The scripts are exactly the ones the manifest loads
const scripts = [manifest.background?.service_worker, ...manifest.content_scripts.flatMap((script) => script.js)].sort();
const built = shipped.filter((path) => path.endsWith('.js'));
if (JSON.stringify(built) !== JSON.stringify(scripts)) fail(`built ${built.join(', ')}, the manifest loads ${scripts.join(', ')}`);

for (const name of built) {
  const code = readFileSync(join(dist, name), 'utf8');
  // Compiles as a classic script: no static import/export, import.meta or
  // top-level await
  try {
    new vm.Script(code, { filename: name });
  } catch (error) {
    fail(`${name} is not a valid classic script: ${error.message}`);
  }
  if (/\bimport\s*\(/.test(code)) fail(`${name} has a dynamic import()`);
  // Wrapped in its own scope, so nothing lands on the page's globals (the
  // interceptor runs in ChatGPT's own world)
  if (!/^\(\(\)\s*=>\s*\{/.test(code.trim()) || !/\}\)\(\);?$/.test(code.trim())) fail(`${name} is not wrapped in its own scope`);
}

// Every file the manifest names exists; icons are PNGs of the stated size
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const icon = (size, path) => {
  if (!existsSync(join(dist, path))) return fail(`icon ${path} is missing`);
  const bytes = readFileSync(join(dist, path));
  if (!bytes.subarray(0, 8).equals(PNG)) return fail(`icon ${path} is not a PNG`);
  const [width, height] = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (width !== Number(size) || height !== Number(size)) fail(`icon ${path} is ${width}x${height}, the manifest says ${size}`);
};
for (const [size, path] of Object.entries(manifest.icons ?? {})) icon(size, path);
for (const [size, path] of Object.entries(manifest.action?.default_icon ?? {})) icon(size, path);
if (!existsSync(join(dist, '_locales', manifest.default_locale, 'messages.json'))) fail(`no messages for default_locale ${manifest.default_locale}`);

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
if (manifest.version !== version) fail(`dist manifest is ${manifest.version}, package.json is ${version}`);

// The interceptor's failure line names the version (it cannot ask chrome.runtime)
if (built.includes('interceptor.js') && !readFileSync(join(dist, 'interceptor.js'), 'utf8').includes(`v${version}`)) {
  fail(`interceptor.js does not carry the version ${version}`);
}

// The store zip: the same files and bytes, the dev-only key removed
if (zip) {
  try {
    const listed = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line && !line.endsWith('/'))
      .sort();
    if (JSON.stringify(listed) !== JSON.stringify(shipped)) fail('the zip does not hold exactly the files in dist');
    for (const path of listed.filter((name) => name !== 'manifest.json')) {
      if (!execFileSync('unzip', ['-p', zip, path]).equals(readFileSync(join(dist, path)))) fail(`${path} in the zip differs from dist`);
    }
    const zipped = JSON.parse(execFileSync('unzip', ['-p', zip, 'manifest.json'], { encoding: 'utf8' }));
    if ('key' in zipped) fail('the zip manifest still has "key" (the store rejects it)');
    const { key: _key, ...rest } = manifest;
    if (JSON.stringify(zipped) !== JSON.stringify(rest)) fail('the zip manifest is not the dist manifest without "key"');
    if (!zip.endsWith(`-${version}.zip`)) fail(`zip name ${zip} does not end in -${version}.zip`);
  } catch (error) {
    fail(`could not read ${zip}: ${error.message}`);
  }
}

if (problems.length) {
  console.error(problems.map((line) => `✗ ${line}`).join('\n'));
  process.exit(1);
}
console.log(`✓ ${shipped.length} files checked${zip ? ` (and ${zip})` : ''}`);
