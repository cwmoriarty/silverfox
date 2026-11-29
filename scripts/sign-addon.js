/**
 * Silverfox Mozilla AMO Signing Script
 * Automates unlisted self-signing via Mozilla Add-ons API using web-ext sign.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const apiKey = process.env.AMO_JWT_ISSUER || process.env.WEB_EXT_API_KEY;
const apiSecret = process.env.AMO_JWT_SECRET || process.env.WEB_EXT_API_SECRET;
const channel = process.env.AMO_CHANNEL || 'unlisted';

const distSignedDir = path.join(rootDir, 'dist', 'signed');

if (!apiKey || !apiSecret) {
  console.log('[ERROR] Missing Mozilla Add-ons API credentials.');
  console.log('');
  console.log('To sign your extension for standard release Firefox:');
  console.log('1. Generate API credentials at: https://addons.mozilla.org/developers/addon/api/key/');
  console.log('2. Set the environment variables in your terminal:');
  console.log('   export AMO_JWT_ISSUER="your_api_issuer_key"');
  console.log('   export AMO_JWT_SECRET="your_api_secret"');
  console.log('3. Run the signing command:');
  console.log('   npm run sign');
  console.log('');
  console.log('Optional parameters:');
  console.log('   AMO_CHANNEL="unlisted" (default) or "listed"');
  process.exit(1);
}

if (!fs.existsSync(distSignedDir)) {
  fs.mkdirSync(distSignedDir, { recursive: true });
}

console.log('[INFO] Building and signing extension via Mozilla Add-ons API...');
console.log(`[INFO] Signing channel: ${channel}`);

try {
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  execFileSync(
    npxBin,
    [
      'web-ext', 'sign',
      '--source-dir', rootDir,
      '--artifacts-dir', distSignedDir,
      '--channel', channel
    ],
    {
      cwd: rootDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        WEB_EXT_API_KEY: apiKey,
        WEB_EXT_API_SECRET: apiSecret
      }
    }
  );

  console.log(`[SUCCESS] Signed extension saved to: ${distSignedDir}`);
} catch (err) {
  console.error('[FAIL] AMO signing failed:', err.message);
  process.exit(1);
}
