/**
 * electron-builder afterPack hook:
 * Flips Electron security fuses on the packaged executable to enforce
 * ASAR integrity validation and disable Node CLI / inspect / RunAsNode bypasses.
 */

const fs = require('fs');
const path = require('path');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName;
  const appOutDir = context.appOutDir;
  const productFilename = context.packager.appInfo.productFilename;

  let exePath = '';
  if (platform === 'win32') {
    exePath = path.join(appOutDir, `${productFilename}.exe`);
  } else if (platform === 'linux') {
    exePath = path.join(appOutDir, productFilename);
  } else {
    return;
  }

  if (!fs.existsSync(exePath)) {
    throw new Error(`afterPack: executable not found at ${exePath}`);
  }

  await flipFuses(exePath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });

  console.log(`afterPack: Applied Electron Fuses + ASAR Integrity on ${path.basename(exePath)}`);
};
