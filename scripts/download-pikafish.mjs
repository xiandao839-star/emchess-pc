#!/usr/bin/env node
/**
 * Downloads the latest official Pikafish PC binary & pikafish.nnue into ./engine/
 * Works on Windows, Linux, and macOS (uses 7z/7za if installed).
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
    ? ['pikafish-avx2.exe', 'pikafish-bmi2.exe', 'pikafish-sse41-popcnt.exe', 'pikafish-x86-64.exe']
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
  console.log('Fetching latest official Pikafish release metadata...');
  const res = await fetch(RELEASE_API, {
    headers: { 'User-Agent': 'EMChessPC/3.9' },
  });
  if (!res.ok) {
    throw new Error(`GitHub API error: ${res.status} ${res.statusText}`);
  }
  const release = await res.json();
  const asset = (release.assets || []).find((a) => a.name.endsWith('.7z'));
  if (!asset) {
    throw new Error('Could not find .7z asset in latest Pikafish release');
  }

  const archivePath = path.join(ENGINE_DIR, asset.name);
  console.log(`Downloading ${asset.name} (${release.tag_name})...`);
  const dl = await fetch(asset.browser_download_url, {
    headers: { 'User-Agent': 'EMChessPC/3.9' },
  });
  if (!dl.ok) throw new Error(`Download failed: ${dl.status}`);
  const buf = Buffer.from(await dl.arrayBuffer());
  fs.writeFileSync(archivePath, buf);
  console.log(`Saved ${archivePath} (${(buf.length / 1024 / 1024).toFixed(1)} MB)`);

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
      `\nArchive downloaded to ${archivePath}. Extract it with 7-Zip into ./engine/ so pikafish.exe and pikafish.nnue are present.`
    );
    return;
  }

  const allFiles = walkFiles(TMP_DIR);
  const nnueSrc = allFiles.find((f) => path.basename(f).toLowerCase() === 'pikafish.nnue');
  const binSrc = pickBestBinary(allFiles);

  if (nnueSrc) {
    const dest = path.join(ENGINE_DIR, 'pikafish.nnue');
    fs.copyFileSync(nnueSrc, dest);
    console.log(`Installed NNUE -> ${dest}`);
  }
  if (binSrc) {
    const binName = process.platform === 'win32' ? 'pikafish.exe' : 'pikafish';
    const dest = path.join(ENGINE_DIR, binName);
    fs.copyFileSync(binSrc, dest);
    if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
    console.log(`Installed engine (${path.basename(binSrc)}) -> ${dest}`);
  }

  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  fs.rmSync(archivePath, { force: true });
  console.log('\nPikafish PC setup complete!');
}

main().catch((err) => {
  console.error('Setup failed:', err.message);
  process.exit(1);
});
