/**
 * Silverfox Production Package Builder
 * Copies and standardizes the web-ext zip output to a production .xpi artifact.
 */

const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const manifestPath = path.join(rootDir, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const version = manifest.version || '1.0.0';

const artifactsDir = path.join(rootDir, 'web-ext-artifacts');
const distDir = path.join(rootDir, 'dist');

if (!fs.existsSync(artifactsDir)) {
  console.error('[ERROR] web-ext-artifacts directory does not exist. Run "npx web-ext build" first.');
  process.exit(1);
}

if (!fs.existsSync(distDir)) {
  fs.mkdirSync(distDir, { recursive: true });
}

// Locate the zip artifact matching manifest.json version
const expectedSuffix = `-${version}.zip`;
const zipFiles = fs.readdirSync(artifactsDir).filter(f => f.endsWith(expectedSuffix));
if (zipFiles.length === 0) {
  console.error(`[ERROR] No *${expectedSuffix} artifact found in web-ext-artifacts.`);
  process.exit(1);
}

// Sort by modification time descending
zipFiles.sort((a, b) => {
  return fs.statSync(path.join(artifactsDir, b)).mtimeMs - fs.statSync(path.join(artifactsDir, a)).mtimeMs;
});

const latestZip = path.join(artifactsDir, zipFiles[0]);
const targetXpiName = `silverfox-${version}.xpi`;
const targetDistXpi = path.join(distDir, targetXpiName);
const targetArtifactsXpi = path.join(artifactsDir, targetXpiName);

// Copy to dist/ and web-ext-artifacts/
fs.copyFileSync(latestZip, targetDistXpi);
fs.copyFileSync(latestZip, targetArtifactsXpi);

const stats = fs.statSync(targetDistXpi);
console.log(`[SUCCESS] Packaged production Firefox extension: dist/${targetXpiName} (${stats.size} bytes)`);
