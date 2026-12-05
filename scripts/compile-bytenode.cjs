/**
 * Runs under Electron's own V8 runtime (ELECTRON_RUN_AS_NODE=1) to compile
 * obfuscated CommonJS modules in dist/{core,protocol,main} into V8 bytecode (.jsc)
 * and replace each .js file with a minimal bytenode loader stub.
 */

const fs = require('fs');
const path = require('path');
const bytenode = require('bytenode');

const DIST_ROOT = path.resolve(process.cwd(), 'dist');
const TARGET_DIRS = ['core', 'protocol', 'main'];

function walkJs(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJs(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

let compiledCount = 0;

for (const rel of TARGET_DIRS) {
  const dir = path.join(DIST_ROOT, rel);
  const files = walkJs(dir);
  for (const jsPath of files) {
    const jscPath = jsPath.replace(/\.js$/, '.jsc');
    bytenode.compileFile({
      filename: jsPath,
      output: jscPath,
      compileAsModule: true,
    });

    const jscBase = path.basename(jscPath);
    const loaderStub = `"use strict";require("bytenode");module.exports=require("./${jscBase}");\n`;
    fs.writeFileSync(jsPath, loaderStub, 'utf8');
    compiledCount++;
  }
}

// Smoke test: verify compiled V8 bytecode loads cleanly in this exact Electron V8
require('bytenode');
const humanizer = require(path.join(DIST_ROOT, 'core', 'humanizer.js'));
const autoChat = require(path.join(DIST_ROOT, 'core', 'autoChatGenerator.js'));
if (typeof humanizer.computeHumanMoveDelayMs !== 'function') {
  throw new Error('Bytecode smoke test failed for core/humanizer');
}
if (autoChat.AutoChatGenerator.countTotalCombinations() < 1000) {
  throw new Error('Bytecode smoke test failed for core/autoChatGenerator');
}

console.log(`Bytenode compiled & verified ${compiledCount} modules with Electron V8 ${process.versions.v8}.`);
