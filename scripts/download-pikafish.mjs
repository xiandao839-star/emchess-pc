#!/usr/bin/env node
/**
 * Downloads the latest official Pikafish PC binary & NNUE weights and stores them
 * under neutral system resource names inside ./engine/:
 *   - engine/core_svc.bin
 *   - engine/weights.dat
 */

import { execSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const ENGINE_DIR = path.resolve(process.cwd(), 'engine');
const TMP_DIR = path.join(ENGINE_DIR, '_extract_tmp');
const RELEASE_API = 'https://api.github.com/repos/official-pikafish/Pikafish/releases/latest';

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

function pickBestBinary(files) {
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const priorities = isWin
    ? [
        'pikafish-windows-x86-64-universal.exe',
        'pikafish-avx2.exe',
        'pikafish-bmi2.exe',
        'pikafish-sse41-popcnt.exe',
        'pikafish-x86-64.exe',
      ]
    : isMac
      ? ['pikafish-apple-silicon', 'pikafish-avx2', 'pikafish-sse41-popcnt']
      : ['pikafish-avx2', 'pikafish-bmi2', 'pikafish-sse41-popcnt'];

  const filtered = files.filter((f) => {
    const low = f.toLowerCase();
    if (isWin) return low.endsWith('.exe');
    if (isMac) return low.includes('macos') || low.includes('apple');
    return !low.endsWith('.exe') && !low.includes('android') && !low.includes('macos') && !low.includes('windows');
  });

  for (const target of priorities) {
    const hit = filtered.find((f) => path.basename(f).toLowerCase() === target);
    if (hit) return hit;
  }
  return filtered.find((f) => path.basename(f).toLowerCase().startsWith('pikafish')) || null;
}

async function main() {
  fs.mkdirSync(ENGINE_DIR, { recursive: true });
  console.log('Fetching latest core package metadata...');
  const res = await fetch(RELEASE_API, {
    headers: { 'User-Agent': 'EMChessPC/3.9' },
  });
  if (!res.ok) {
    throw new Error(`API error: ${res.status} ${res.statusText}`);
  }
  const release = await res.json();
  const asset = (release.assets || []).find((a) => a.name.endsWith('.7z'));
  if (!asset) {
    throw new Error('Could not find .7z asset in latest release');
  }

  const archivePath = path.join(ENGINE_DIR, asset.name);
  console.log(`Downloading ${asset.name} (${release.tag_name})...`);
  const dl = await fetch(asset.browser_download_url, {
    headers: { 'User-Agent': 'EMChessPC/3.9' },
  });
  if (!dl.ok) throw new Error(`Download failed: ${dl.status}`);
  const buf = Buffer.from(await dl.arrayBuffer());
  fs.writeFileSync(archivePath, buf);
  console.log(`Saved archive (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });

  let extracted = false;
  for (const tool of ['7z', '7za']) {
    try {
      execSync(`${tool} x -y -o"${TMP_DIR}" "${archivePath}"`, { stdio: 'inherit' });
      extracted = true;
      break;
    } catch {
      // try next tool
    }
  }

  if (!extracted) {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
    console.log(
      `\nArchive downloaded to ${archivePath}. Extract with 7-Zip and rename binary -> engine/core_svc.bin, weights -> engine/weights.dat.`
    );
    return;
  }

  const allFiles = walkFiles(TMP_DIR);
  const nnueSrc = allFiles.find((f) => path.basename(f).toLowerCase() === 'pikafish.nnue');
  const binSrc = pickBestBinary(allFiles);

  // Clean any old exposed filenames in engine/
  for (const oldName of ['pikafish.exe', 'pikafish', 'pikafish.nnue']) {
    const oldPath = path.join(ENGINE_DIR, oldName);
    if (fs.existsSync(oldPath)) fs.rmSync(oldPath, { force: true });
  }

  if (nnueSrc) {
    const dest = path.join(ENGINE_DIR, 'weights.dat');
    fs.copyFileSync(nnueSrc, dest);
    console.log(`Installed weights -> ${dest}`);
  } else {
    throw new Error('Weights file not found inside downloaded archive');
  }

  if (binSrc) {
    const dest = path.join(ENGINE_DIR, 'core_svc.bin');
    fs.copyFileSync(binSrc, dest);
    if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
    console.log(`Installed core binary (${path.basename(binSrc)}) -> ${dest}`);
  } else {
    throw new Error('Core binary not found inside downloaded archive');
  }

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.rmSync(archivePath, { force: true });
  console.log('\nCore resources setup complete (engine/core_svc.bin + engine/weights.dat)!');
}

main().catch((err) => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});
