#!/usr/bin/env node
/**
 * Release Protection Pipeline:
 *  1. Strips all .map source maps from dist/
 *  2. Obfuscates dist/{core,protocol,main,renderer}/*.js with javascript-obfuscator
 *     (console output disabled, RC4 string array, control flow flattening, bytecode-safe)
 *  3. Compiles dist/{core,protocol,main}/*.js to V8 Bytecode (.jsc) via Electron's V8
 */

import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';

const require = createRequire(import.meta.url);
const JavaScriptObfuscator = require('javascript-obfuscator');

const DIST_ROOT = path.resolve(process.cwd(), 'dist');

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

// 1. Delete all .map files
let removedMaps = 0;
for (const f of walkFiles(DIST_ROOT)) {
  if (f.endsWith('.map')) {
    fs.rmSync(f, { force: true });
    removedMaps++;
  }
}
console.log(`Removed ${removedMaps} source map files.`);

// 2. Obfuscate all JS files in dist/
const jsFiles = walkFiles(DIST_ROOT).filter((f) => f.endsWith('.js'));
for (const jsFile of jsFiles) {
  const rel = path.relative(DIST_ROOT, jsFile).replace(/\\/g, '/');
  const isRenderer = rel.startsWith('renderer/');
  const code = fs.readFileSync(jsFile, 'utf8');

  const result = JavaScriptObfuscator.obfuscate(code, {
    compact: true,
    controlFlowFlattening: true,
    controlFlowFlatteningThreshold: 0.45,
    deadCodeInjection: false,
    debugProtection: false,
    disableConsoleOutput: true,
    identifierNamesGenerator: 'hexadecimal',
    log: false,
    numbersToExpressions: true,
    renameGlobals: false,
    selfDefending: false, // required for V8 bytecode (.jsc) compatibility
    simplify: true,
    splitStrings: true,
    splitStringsChunkLength: 10,
    stringArray: true,
    stringArrayCallsTransform: true,
    stringArrayEncoding: ['rc4'],
    stringArrayIndexShift: true,
    stringArrayRotate: true,
    stringArrayShuffle: true,
    stringArrayThreshold: 0.85,
    target: isRenderer ? 'browser' : 'node',
    unicodeEscapeSequence: false,
  });

  fs.writeFileSync(jsFile, result.getObfuscatedCode(), 'utf8');
}
console.log(`Obfuscated ${jsFiles.length} JavaScript bundles.`);

// 3. Compile Node/Main/Preload/Core/Protocol modules to V8 Bytecode (.jsc) using Electron's exact V8
let electronBin = '';
try {
  electronBin = require('electron');
} catch {
  electronBin = '';
}

if (typeof electronBin === 'string' && fs.existsSync(electronBin)) {
  const compilerScript = path.resolve(process.cwd(), 'scripts', 'compile-bytenode.cjs');
  const res = spawnSync(electronBin, [compilerScript], {
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
    },
  });
  if (res.status !== 0) {
    throw new Error(`Bytenode Electron-V8 compilation failed with exit code ${res.status}`);
  }
} else {
  if (process.env.CI || process.env.REQUIRE_BYTENODE === '1') {
    throw new Error('Electron binary not available for bytenode V8 bytecode compilation');
  }
  console.warn('Warning: Electron binary not installed locally — skipped .jsc step (runs automatically on Windows CI).');
}
