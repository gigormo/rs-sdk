#!/usr/bin/env bun
/**
 * Item Spawn Locator — find exact ground-item spawn coordinates by item name.
 *
 * Parses the server's obj.pack (objId → configName) and the map .jm2 files'
 * `==== OBJ ====` sections (`level localX localZ: itemID quantity`), then
 * reports global spawn coords (global = square*64 + local).
 *
 * Usage:
 *   bun wiki/item-spawn-locate.ts knife
 *   bun wiki/item-spawn-locate.ts knife --square m50_53
 *   bun wiki/item-spawn-locate.ts knife --near 3232,3424 --radius 200
 *   bun wiki/item-spawn-locate.ts knife --json
 *
 * Notes:
 *   - `level` is the jm2 plane/floor field (0 = ground).
 *   - Query matches obj.pack config names case-insensitively (substring).
 *   - Same parsing conventions as generate-items.ts / npc-locate.ts.
 */

import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';

const CONTENT_DIR = join(import.meta.dir, '..', 'server', 'content');
const MAPS_DIR = join(CONTENT_DIR, 'maps');
const PACK_FILE = join(CONTENT_DIR, 'pack', 'obj.pack');

interface Spawn {
  configName: string;
  objId: number;
  mapSquare: string;
  level: number;
  localX: number;
  localZ: number;
  globalX: number;
  globalZ: number;
  quantity: number;
}

function loadIdToName(query: string): Map<number, string> {
  const out = new Map<number, string>();
  const q = query.toLowerCase();
  for (const line of readFileSync(PACK_FILE, 'utf-8').split('\n')) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const id = parseInt(line.slice(0, eq));
    const name = line.slice(eq + 1).trim();
    if (isNaN(id) || !name) continue;
    if (name.toLowerCase().includes(q)) out.set(id, name);
  }
  return out;
}

function parseObjSection(content: string): string[] {
  const start = content.indexOf('==== OBJ ====');
  if (start === -1) return [];
  const after = content.slice(start + '==== OBJ ===='.length);
  const next = after.indexOf('====');
  return (next === -1 ? after : after.slice(0, next)).split('\n');
}

function findSpawns(idToName: Map<number, string>): Spawn[] {
  const spawns: Spawn[] = [];
  for (const file of readdirSync(MAPS_DIR).filter((f) => f.endsWith('.jm2'))) {
    const m = file.match(/^m(\d+)_(\d+)\.jm2$/);
    if (!m) continue;
    const mapX = parseInt(m[1]);
    const mapZ = parseInt(m[2]);
    const mapSquare = `m${mapX}_${mapZ}`;

    const content = readFileSync(join(MAPS_DIR, file), 'utf-8');
    for (const line of parseObjSection(content)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // Format: level localX localZ: itemID quantity
      const lm = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+):\s*(\d+)\s+(\d+)$/);
      if (!lm) continue;
      const objId = parseInt(lm[4]);
      const configName = idToName.get(objId);
      if (!configName) continue;
      const localX = parseInt(lm[2]);
      const localZ = parseInt(lm[3]);
      spawns.push({
        configName,
        objId,
        mapSquare,
        level: parseInt(lm[1]),
        localX,
        localZ,
        globalX: mapX * 64 + localX,
        globalZ: mapZ * 64 + localZ,
        quantity: parseInt(lm[5]),
      });
    }
  }
  return spawns;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const query = argv.find((a) => !a.startsWith('--'));
if (!query) {
  console.log('Usage: bun wiki/item-spawn-locate.ts <itemQuery> [--square mXX_YY] [--near x,z --radius n] [--json]');
  process.exit(1);
}

const getOpt = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 ? argv[i + 1] : undefined;
};

const idToName = loadIdToName(query);
if (idToName.size === 0) {
  console.log(`No obj.pack entries matching "${query}"`);
  process.exit(0);
}

let spawns = findSpawns(idToName);

const square = getOpt('square');
if (square) spawns = spawns.filter((s) => s.mapSquare === square);

const near = getOpt('near');
if (near) {
  const [nx, nz] = near.split(',').map(Number);
  const radius = Number(getOpt('radius') ?? 100);
  spawns = spawns
    .map((s) => ({ s, d: Math.hypot(s.globalX - nx, s.globalZ - nz) }))
    .filter(({ d }) => d <= radius)
    .sort((a, b) => a.d - b.d)
    .map(({ s }) => s);
}

if (getOpt('json')) {
  console.log(JSON.stringify(spawns, null, 2));
} else {
  console.log(`Found ${spawns.length} spawn(s) for "${query}":`);
  for (const s of spawns) {
    console.log(
      `  ${s.configName} (id ${s.objId}) — (${s.globalX}, ${s.globalZ}) level ${s.level} [${s.mapSquare} local ${s.localX},${s.localZ}] x${s.quantity}`
    );
  }
}