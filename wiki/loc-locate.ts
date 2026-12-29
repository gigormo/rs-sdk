#!/usr/bin/env bun
/**
 * World Locator — find static object (LOC) placements AND ground-item (OBJ)
 * spawns by name, area, and/or proximity. The loc + ground-item equivalent of
 * npc-locate.ts. Supersedes item-spawn-locate.ts (kept as a thin wrapper).
 *
 * Two sources, one query:
 *
 *   1. LOC placements — .jm2 `==== LOC ====` sections (static world objects:
 *      rocks, doors, ladders, ranges...). Line format (see
 *      server/engine/tools/unpack/map/Unpack.ts):
 *        <level> <x> <z>: <locId> <shape> [angle]
 *      Global coords = mapSquare * 64 + x/z. Loc ids map to config names via
 *      pack/loc.pack; display names come from .loc configs (ore rocks are
 *      named generically "Rocks" — query their config name, e.g. "tin"
 *      matches "tinrock1"/"tinrock2").
 *
 *   2. Ground-item spawns (OBJ) — .jm2 `==== OBJ ====` sections:
 *        <level> <x> <z>: <objId> <quantity>
 *      Ids map via pack/obj.pack. These are exposed to the client as GROUND
 *      ITEMS (sdk.findGroundItem / bot.pickupItem), NOT locs — quest objects
 *      and item spots live here. If a query finds no LOC placements but does
 *      find OBJ spawns, the output says so explicitly.
 *
 * Caching (wiki/cache/, gitignored) — self-maintaining, no manual build step:
 *   - locs.jsonl        one JSON object per LOC placement:
 *                       {"n":configName,"d":displayName,"x":globalX,
 *                        "z":globalZ,"l":level,"a":area}
 *                       mapSquare is derived: m<floor(x/64)>_<floor(z/64)>
 *   - ground-items.json every OBJ spawn (small file)
 *   - meta.json         freshness stamp: source-file count + newest mtime
 *   Caches rebuild transparently when server content changes (maps/*.jm2,
 *   loc.pack, obj.pack, labels.txt, recursive scripts/ .loc configs) or with --rebuild.
 *   Warm query ~0.3s vs ~3s cold. Corrupt caches self-heal (rebuild once).
 *
 * Usage:
 *   bun wiki/loc-locate.ts <query> [--area <areaName>] [--near <x>,<z>]
 *                          [--radius <tiles>] [--json] [--limit <n>] [--all]
 *                          [--locs-only] [--objs-only] [--rebuild]
 *
 * Examples:
 *   bun wiki/loc-locate.ts tin
 *   bun wiki/loc-locate.ts "copper" --area varrock
 *   bun wiki/loc-locate.ts knife --near 3232,3424 --radius 200
 *   bun wiki/loc-locate.ts skull --objs-only        # ground items only
 *   bun wiki/loc-locate.ts rock --near 3222,3222 --radius 300
 *
 * The cache files (wiki/cache/) are internal build artifacts: query them
 * through this tool's flags or the exported helpers below — never read,
 * grep, or jq the raw files (970k entries; scanning them burns context).
 *
 * Programmatic use (e.g. from a bot script or execute_code):
 *   import { findLocSpawns, findGroundItemSpawns, loadLocIndex,
 *            loadGroundItemIndex } from "./loc-locate";
 *   const spawns = findLocSpawns("tin", undefined, loadLocIndex());
 */

import { readFileSync, writeFileSync, readdirSync, statSync, renameSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { parsePointArg, encodeRs2Coord } from './coord';

const CONTENT_DIR = join(import.meta.dir, '..', 'server', 'content');
const MAPS_DIR = join(CONTENT_DIR, 'maps');

const CACHE_DIR = join(import.meta.dir, 'cache');
const LOCS_CACHE = join(CACHE_DIR, 'locs.jsonl');
const OBJS_CACHE = join(CACHE_DIR, 'ground-items.json');
const META_CACHE = join(CACHE_DIR, 'meta.json');

// ─── Types ───────────────────────────────────────────────────────────────────

export interface LocSpawn {
    configName: string;
    displayName: string;
    globalX: number;
    globalZ: number;
    level: number; // vertical level (0 = ground); multi-level buildings use >0
    mapSquare: string; // derived from global coords: m<floor(x/64)>_<floor(z/64)>
    area: string; // nearest area label within AREA_RADIUS, else "unknown"
}

export interface GroundItemSpawn {
    configName: string; // obj.pack name
    objId: number;
    mapSquare: string;
    level: number; // jm2 plane/floor field (0 = ground)
    localX: number;
    localZ: number;
    globalX: number;
    globalZ: number;
    quantity: number;
    area: string;
}

export interface AreaLabel {
    name: string; // raw Name1/Name2 field; any '/'-separated part is a valid area alias
    x: number;
    z: number;
}

interface CacheMeta {
    stamp: string;
    builtAt: string;
    sources: number;
    locRows: number;
    objRows: number;
}

const AREA_RADIUS = 96; // world units; ~1.5 map squares to count as "in an area"

// ─── Parsing helpers ─────────────────────────────────────────────────────────

function findFilesRecursive(dir: string, ext: string): string[] {
    const out: string[] = [];
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const entry of entries) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...findFilesRecursive(p, ext));
        else if (entry.name.endsWith(ext)) out.push(p);
    }
    return out;
}

/** Extract one `==== NAME ====` section's lines from a .jm2 file. */
function extractSection(content: string, name: 'LOC' | 'OBJ'): string[] {
    const header = `==== ${name} ====`;
    const start = content.indexOf(header);
    if (start === -1) return [];
    const after = content.slice(start + header.length);
    const next = after.indexOf('====');
    return (next === -1 ? after : after.slice(0, next)).split('\n');
}

/** Map square for global coords — inverse of global = square*64 + local. */
function derivedSquare(x: number, z: number): string {
    return `m${Math.floor(x / 64)}_${Math.floor(z / 64)}`;
}

/** pack file: id -> configName (loc.pack / obj.pack share the format). */
function loadIdPack(fileName: string): Map<number, string> {
    const idToName = new Map<number, string>();
    const content = readFileSync(join(CONTENT_DIR, 'pack', fileName), 'utf-8');
    for (const line of content.split('\n')) {
        const eq = line.indexOf('=');
        if (eq === -1) continue;
        const id = parseInt(line.slice(0, eq));
        const name = line.slice(eq + 1).trim();
        if (!isNaN(id) && name) idToName.set(id, name);
    }
    return idToName;
}

/** All .loc configs: configName -> display name (specific files override _unpack/all.loc) */
function loadLocConfigs(): Map<string, string> {
    const configs = new Map<string, string>();
    const files = findFilesRecursive(join(CONTENT_DIR, 'scripts'), '.loc');
    // Parse specific area configs first so _unpack/all.loc acts as fallback.
    files.sort((a, b) => Number(a.includes('_unpack')) - Number(b.includes('_unpack')));
    for (const file of files) {
        const content = readFileSync(file, 'utf-8');
        let current: string | null = null;
        for (const rawLine of content.split('\n')) {
            const line = rawLine.trim();
            if (line.startsWith('//') || line.startsWith('/ ')) continue;
            const sec = line.match(/^\[([^\]]+)\]$/);
            if (sec) {
                if (current && !configs.has(current)) {
                    configs.set(current, '');
                }
                current = sec[1];
                continue;
            }
            if (!current) continue;
            const eq = line.indexOf('=');
            if (eq === -1) continue;
            const key = line.slice(0, eq).trim();
            const value = line.slice(eq + 1).trim();
            if (key === 'name' && value && !configs.get(current)) {
                configs.set(current, value);
            }
        }
        if (current && !configs.has(current)) configs.set(current, '');
    }
    // Fall back to config name for unnamed locs.
    for (const [name, display] of configs) {
        if (!display) configs.set(name, name.replace(/_/g, ' '));
    }
    return configs;
}

/** labels.txt: =Name1/Name2,X,Z,flag — same coordinate system as map spawns */
function loadAreaLabels(): AreaLabel[] {
    const labels: AreaLabel[] = [];
    const content = readFileSync(join(MAPS_DIR, 'labels.txt'), 'utf-8');
    for (const rawLine of content.split('\n')) {
        const line = rawLine.trim();
        if (!line.startsWith('=') || line.startsWith('==')) continue;
        const parts = line.slice(1).split(',');
        if (parts.length < 3) continue;
        const x = parseInt(parts[1]);
        const z = parseInt(parts[2]);
        if (isNaN(x) || isNaN(z)) continue;
        if (parts[0]) labels.push({ name: parts[0], x, z });
    }
    return labels;
}

function nearestArea(labels: AreaLabel[], x: number, z: number): { area: string; distance: number } {
    let best = 'unknown';
    let bestDist = Infinity;
    for (const l of labels) {
        const d = Math.hypot(l.x - x, l.z - z);
        if (d < bestDist) {
            bestDist = d;
            best = l.name;
        }
    }
    return { area: bestDist <= AREA_RADIUS ? best : 'unknown', distance: Math.round(bestDist) };
}

// ─── Cache ───────────────────────────────────────────────────────────────────

interface Stamp { stamp: string; sources: number; maxMtimeMs: number; }
let stampMemo: Stamp | null = null;

/** Freshness stamp: source-file count + newest mtime across all inputs. */
function computeStamp(): Stamp {
    if (stampMemo) return stampMemo;
    let sources = 0;
    let maxMtimeMs = 0;
    const consider = (p: string) => {
        let st;
        try { st = statSync(p); } catch { return; }
        if (!st.isFile()) return;
        sources++;
        if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
    };
    let mapEntries;
    try { mapEntries = readdirSync(MAPS_DIR, { withFileTypes: true }); } catch { mapEntries = []; }
    for (const e of mapEntries) if (e.isFile() && e.name.endsWith('.jm2')) consider(join(MAPS_DIR, e.name));
    consider(join(MAPS_DIR, 'labels.txt'));
    consider(join(CONTENT_DIR, 'pack', 'loc.pack'));
    consider(join(CONTENT_DIR, 'pack', 'obj.pack'));
    for (const f of findFilesRecursive(join(CONTENT_DIR, 'scripts'), '.loc')) consider(f);
    stampMemo = { stamp: `${sources}|${Math.round(maxMtimeMs)}`, sources, maxMtimeMs };
    return stampMemo;
}

function readMeta(): CacheMeta | null {
    try { return JSON.parse(readFileSync(META_CACHE, 'utf-8')); } catch { return null; }
}

function writeAtomic(path: string, data: string): void {
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, data);
    renameSync(tmp, path);
}

/**
 * Rebuild both caches in a single pass over the maps. Throws if a LOC row's
 * mapSquare would not be derivable from its global coords (the cache omits
 * that field) — fail loudly rather than serve corrupted lookups.
 */
function rebuildCaches(): void {
    const locIdToName = loadIdPack('loc.pack');
    const objIdToName = loadIdPack('obj.pack');
    const configs = loadLocConfigs();
    const labels = loadAreaLabels();
    const stamp = computeStamp();
    const locRows: string[] = [];
    const objSpawns: GroundItemSpawn[] = [];

    for (const entry of readdirSync(MAPS_DIR, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jm2')) continue;
        const match = entry.name.match(/^m(\d+)_(\d+)\.jm2$/);
        if (!match) continue;
        const mapX = parseInt(match[1]);
        const mapZ = parseInt(match[2]);
        const mapSquare = `m${mapX}_${mapZ}`;
        const content = readFileSync(join(MAPS_DIR, entry.name), 'utf-8');

        // ── LOC section ──
        for (const line of extractSection(content, 'LOC')) {
            const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+):\s*(\d+)/);
            if (!m) continue;
            const configName = locIdToName.get(parseInt(m[4]));
            if (!configName) continue;
            const level = parseInt(m[1]);
            const globalX = mapX * 64 + parseInt(m[2]);
            const globalZ = mapZ * 64 + parseInt(m[3]);
            if (derivedSquare(globalX, globalZ) !== mapSquare) {
                throw new Error(
                    `mapSquare not derivable for ${entry.name} loc "${configName}" at (${globalX}, ${globalZ}) — cache format needs updating`
                );
            }
            const { area } = nearestArea(labels, globalX, globalZ);
            locRows.push(JSON.stringify({
                n: configName,
                d: configs.get(configName) || configName.replace(/_/g, ' '),
                x: globalX,
                z: globalZ,
                l: level,
                a: area,
            }));
        }

        // ── OBJ section (ground items) ──
        for (const line of extractSection(content, 'OBJ')) {
            const lm = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+):\s*(\d+)\s+(\d+)$/);
            if (!lm) continue;
            const objId = parseInt(lm[4]);
            const configName = objIdToName.get(objId);
            if (!configName) continue;
            const localX = parseInt(lm[2]);
            const localZ = parseInt(lm[3]);
            const globalX = mapX * 64 + localX;
            const globalZ = mapZ * 64 + localZ;
            const { area } = nearestArea(labels, globalX, globalZ);
            objSpawns.push({
                configName,
                objId,
                mapSquare,
                level: parseInt(lm[1]),
                localX,
                localZ,
                globalX,
                globalZ,
                quantity: parseInt(lm[5]),
                area,
            });
        }
    }

    mkdirSync(CACHE_DIR, { recursive: true });
    writeAtomic(LOCS_CACHE, locRows.join('\n') + (locRows.length ? '\n' : ''));
    writeAtomic(OBJS_CACHE, JSON.stringify({ spawns: objSpawns }, null, 2) + '\n');
    // meta.json last — it is the commit marker for the two caches.
    writeAtomic(META_CACHE, JSON.stringify({
        stamp: stamp.stamp,
        builtAt: new Date().toISOString(),
        sources: stamp.sources,
        locRows: locRows.length,
        objRows: objSpawns.length,
    }, null, 2) + '\n');
    stampMemo = stamp;
}

/** Ensure caches exist and match current server content; rebuild if not. */
function ensureCaches(opts?: { rebuild?: boolean }): void {
    if (!opts?.rebuild) {
        const meta = readMeta();
        if (meta?.stamp === computeStamp().stamp && existsSync(LOCS_CACHE) && existsSync(OBJS_CACHE)) return;
    }
    console.error('[loc-locate] rebuilding wiki/cache (server content changed, cache missing, or --rebuild)...');
    rebuildCaches();
}

function parseLocsFile(rebuildOnCorrupt = true): LocSpawn[] {
    let rows: string;
    try {
        rows = readFileSync(LOCS_CACHE, 'utf-8');
    } catch {
        if (!rebuildOnCorrupt) throw new Error(`cannot read ${LOCS_CACHE}`);
        console.error('[loc-locate] locs.jsonl missing/unreadable — rebuilding cache');
        rebuildCaches();
        return parseLocsFile(false);
    }
    const out: LocSpawn[] = [];
    try {
        for (const line of rows.split('\n')) {
            if (!line) continue;
            const r = JSON.parse(line);
            out.push({
                configName: r.n,
                displayName: r.d,
                globalX: r.x,
                globalZ: r.z,
                level: r.l,
                mapSquare: derivedSquare(r.x, r.z),
                area: r.a,
            });
        }
    } catch {
        if (!rebuildOnCorrupt) throw new Error(`${LOCS_CACHE} is corrupt and rebuilding did not fix it`);
        console.error('[loc-locate] locs.jsonl corrupt — rebuilding cache');
        rebuildCaches();
        return parseLocsFile(false);
    }
    return out;
}

function parseObjsFile(rebuildOnCorrupt = true): GroundItemSpawn[] {
    let raw: string;
    try {
        raw = readFileSync(OBJS_CACHE, 'utf-8');
    } catch {
        if (!rebuildOnCorrupt) throw new Error(`cannot read ${OBJS_CACHE}`);
        console.error('[loc-locate] ground-items.json missing/unreadable — rebuilding cache');
        rebuildCaches();
        return parseObjsFile(false);
    }
    try {
        const parsed = JSON.parse(raw);
        if (!parsed || !Array.isArray(parsed.spawns)) throw new Error('bad shape');
        return parsed.spawns as GroundItemSpawn[];
    } catch {
        if (!rebuildOnCorrupt) throw new Error(`${OBJS_CACHE} is corrupt and rebuilding did not fix it`);
        console.error('[loc-locate] ground-items.json corrupt — rebuilding cache');
        rebuildCaches();
        return parseObjsFile(false);
    }
}

// ─── Index loaders (cache-backed) ────────────────────────────────────────────

/** Every static loc placement across all maps, with area assignment. */
export function loadLocIndex(opts?: { rebuild?: boolean }): LocSpawn[] {
    ensureCaches(opts);
    return parseLocsFile();
}

/** Every ground-item (OBJ) spawn across all maps, with area assignment. */
export function loadGroundItemIndex(opts?: { rebuild?: boolean }): GroundItemSpawn[] {
    ensureCaches(opts);
    return parseObjsFile();
}

// ─── Queries ─────────────────────────────────────────────────────────────────

interface AreaAware { area: string; globalX: number; globalZ: number; }

function filterByArea<T extends AreaAware>(results: T[], areaQuery?: string): T[] {
    if (!areaQuery) return results;
    const aq = areaQuery.toLowerCase().split('/');
    return results.filter(s =>
        s.area.toLowerCase().split('/').some(n => aq.some(q => n.includes(q)))
    );
}

function applyNear<T extends AreaAware>(results: T[], near?: { x: number; z: number; radius?: number }): T[] {
    if (!near) return results;
    const clipped = near.radius !== undefined
        ? results.filter(s => Math.hypot(s.globalX - near.x, s.globalZ - near.z) <= near.radius)
        : results;
    return clipped.sort((a, b) =>
        Math.hypot(a.globalX - near.x, a.globalZ - near.z) -
        Math.hypot(b.globalX - near.x, b.globalZ - near.z)
    );
}

/**
 * Find LOC placements by display/config name (substring, case-insensitive),
 * optionally filtered to an area (fuzzy) and/or sorted+filtered by distance
 * from a point. Sorted by area then coords, or by distance when near is given.
 */
export function findLocSpawns(
    locQuery: string,
    areaQuery?: string,
    index?: LocSpawn[],
    near?: { x: number; z: number; radius?: number }
): LocSpawn[] {
    const all = index ?? loadLocIndex();
    const q = locQuery.toLowerCase();
    let results = all.filter(s =>
        s.displayName.toLowerCase().includes(q) || s.configName.toLowerCase().includes(q)
    );
    results = filterByArea(results, areaQuery);
    if (near) return applyNear(results, near);
    results.sort((a, b) =>
        a.area.localeCompare(b.area) || a.globalX - b.globalX || a.globalZ - b.globalZ
    );
    return results;
}

/**
 * Find ground-item (OBJ) spawns by config name (substring, case-insensitive),
 * with the same area / near / radius semantics as findLocSpawns.
 */
export function findGroundItemSpawns(
    itemQuery: string,
    areaQuery?: string,
    index?: GroundItemSpawn[],
    near?: { x: number; z: number; radius?: number }
): GroundItemSpawn[] {
    const all = index ?? loadGroundItemIndex();
    const q = itemQuery.toLowerCase();
    let results = all.filter(s => s.configName.toLowerCase().includes(q));
    results = filterByArea(results, areaQuery);
    if (near) return applyNear(results, near);
    results.sort((a, b) =>
        a.area.localeCompare(b.area) || a.globalX - b.globalX || a.globalZ - b.globalZ
    );
    return results;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function usage(areas: string[]) {
    console.log('Usage: bun wiki/loc-locate.ts <query> [--area <areaName>] [--near <x,z>|rs2coord] [--radius <tiles>] [--json] [--limit <n>] [--all] [--locs-only] [--objs-only] [--rebuild]');
    console.log('--near accepts global "x,z" or an rs2 coord (plane_sqX_sqZ_localX_localZ, e.g. 1_47_50_24_17).');
    console.log('Decode/encode rs2 <-> global coords: bun wiki/coord.ts <coord>  (see wiki/coordinates.md).');
    console.log('\nSearches BOTH static LOC placements (.jm2 LOC sections) and ground-item');
    console.log('spawns (.jm2 OBJ sections — they appear in-game as ground items).');
    console.log('Caches: wiki/cache/ (auto-rebuilt when server content changes).');
    console.log('\nKnown areas (from labels.txt):');
    console.log('  ' + areas.join(', '));
}

function main() {
    const argv = process.argv.slice(2);
    let query = '';
    let areaQuery = '';
    let nearX: number | undefined;
    let nearZ: number | undefined;
    let radius: number | undefined;
    let json = false;
    let limit = 50;
    let locsOnly = false;
    let objsOnly = false;
    let rebuild = false;

    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--area') areaQuery = argv[++i] || '';
        else if (argv[i] === '--near') {
            // Accepts global "x,z" or an rs2 coord (plane_sqX_sqZ_localX_localZ,
            // e.g. 1_47_50_24_17) — rs2 is decoded to global via coord.ts.
            const pt = parsePointArg(argv[++i] || '');
            if (!pt) {
                console.error('--near expects "x,z" (e.g. 3222,3222) or an rs2 coord (e.g. 1_47_50_24_17)');
                process.exit(1);
            }
            nearX = pt.x; nearZ = pt.z;
        }
        else if (argv[i] === '--radius') radius = parseInt(argv[++i]) || undefined;
        else if (argv[i] === '--json') json = true;
        else if (argv[i] === '--limit') limit = parseInt(argv[++i]) || 50;
        else if (argv[i] === '--all') limit = Infinity;
        else if (argv[i] === '--locs-only') locsOnly = true;
        else if (argv[i] === '--objs-only') objsOnly = true;
        else if (argv[i] === '--rebuild') rebuild = true;
        else query += (query ? ' ' : '') + argv[i];
    }

    ensureCaches({ rebuild });

    if (!query) {
        const areas = [...new Set(loadLocIndex().map(s => s.area))].filter(a => a !== 'unknown').sort();
        usage(areas);
        process.exit(0);
    }

    const near = nearX !== undefined ? { x: nearX, z: nearZ!, radius } : undefined;

    const locs = !objsOnly ? findLocSpawns(query, areaQuery || undefined, undefined, near) : [];
    const objs = !locsOnly ? findGroundItemSpawns(query, areaQuery || undefined, undefined, near) : [];

    if (json) {
        const withRs2 = (s: { globalX: number; globalZ: number; level: number }) =>
            ({ ...s, rs2: encodeRs2Coord(s.globalX, s.globalZ, s.level) });
        console.log(JSON.stringify({ locs: locs.map(withRs2), objs: objs.map(withRs2) }, null, 2));
        return;
    }

    // ── Text output ──
    const areaNote = areaQuery ? ` in area "${areaQuery}"` : '';
    if (locs.length === 0 && objs.length === 0) {
        console.log(`No LOC placements or ground-item spawns found for "${query}"${areaNote}.`);
        console.log('Searched both sources: .jm2 LOC sections (static objects) and OBJ sections (ground items).');
        console.log('Try a partial name (config names like "tinrock" work), --near x,z --radius N, or list areas with: bun wiki/loc-locate.ts');
        process.exit(1);
    }

    const nearNote = nearX !== undefined ? ` within ${radius !== undefined ? radius + ' tiles of ' : ''}(${nearX}, ${nearZ})` : '';
    const foundNote: string[] = [];
    if (locs.length) foundNote.push(`${locs.length} LOC placement(s)`);
    if (objs.length) foundNote.push(`${objs.length} ground-item spawn(s)`);
    console.log(`Found ${foundNote.join(' + ')} for "${query}"${areaNote}${nearNote}` +
        ((locs.length > limit || objs.length > limit) ? ` (showing ${limit} per source)` : '') + ':\n');

    // ── LOC section (grouped by config + area, as before) ──
    if (locs.length) {
        const grouped = new Map<string, LocSpawn[]>();
        for (const s of locs) {
            const key = `${s.displayName} [${s.configName}]`;
            if (!grouped.has(key)) grouped.set(key, []);
            grouped.get(key)!.push(s);
        }

        let shown = 0;
        for (const [key, spawns] of grouped) {
            if (shown >= limit) break;
            const head = spawns.slice(0, limit - shown);
            console.log(`■ LOC: ${key} — ${spawns.length} placement(s)`);
            if (nearX !== undefined) {
                // Distance-sorted: one line per placement, nearest first.
                for (const s of head) {
                    const d = Math.round(Math.hypot(s.globalX - nearX, s.globalZ - nearZ));
                    console.log(`  (${s.globalX}, ${s.globalZ}) d=${d} [${s.area}]${s.level > 0 ? ` L${s.level}` : ''} rs2=${encodeRs2Coord(s.globalX, s.globalZ, s.level)}`);
                }
            } else {
                const byArea = new Map<string, LocSpawn[]>();
                for (const s of spawns) {
                    if (!byArea.has(s.area)) byArea.set(s.area, []);
                    byArea.get(s.area)!.push(s);
                }
                let areaShown = 0;
                for (const [area, areaSpawns] of [...byArea].sort((a, b) => a[0].localeCompare(b[0]))) {
                    if (areaShown >= limit - shown) break;
                    const coords = areaSpawns
                        .map(s => `(${s.globalX}, ${s.globalZ})${s.level > 0 ? ` L${s.level}` : ''}`);
                    const take = coords.slice(0, Math.max(1, limit - shown - areaShown));
                    console.log(`  ${area}: ${take.join(', ')}${coords.length > take.length ? ' …' : ''}`);
                    areaShown += take.length;
                }
            }
            shown += head.length;
            console.log('');
        }
    }

    // ── Ground-item section ──
    if (objs.length) {
        console.log(`■ Ground items (OBJ) — ${objs.length} spawn(s):`);
        const head = objs.slice(0, limit);
        for (const s of head) {
            const d = nearX !== undefined ? ` d=${Math.round(Math.hypot(s.globalX - nearX, s.globalZ - nearZ))}` : '';
            const areaTag = s.area !== 'unknown' ? ` [${s.area}]` : '';
            console.log(`  ${s.configName} (id ${s.objId}) — (${s.globalX}, ${s.globalZ}) L${s.level} x${s.quantity}${areaTag}${d} rs2=${encodeRs2Coord(s.globalX, s.globalZ, s.level)}`);
        }
        if (objs.length > head.length) console.log(`  … ${objs.length - head.length} more (raise --limit)`);
        console.log('');
    }

    // ── Discoverability hint: the trap that fooled previous agents ──
    if (locs.length === 0 && objs.length > 0 && !objsOnly) {
        console.log('Note: no static LOC placements matched — these are ground-item map spawns');
        console.log('(OBJ section). In-game they appear as ground items, NOT locs: use');
        console.log('sdk.findGroundItem / bot.pickupItem. Index: wiki/cache/ground-items.json');
    }
}

if (import.meta.main) main();