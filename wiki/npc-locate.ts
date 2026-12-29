#!/usr/bin/env bun
/**
 * NPC Locator — find exact NPC spawn coordinates by name and/or area.
 *
 * Parses live server content (.jm2 `==== NPC ====` sections, npc.pack, .npc
 * configs, labels.txt) and reports exact global spawn coordinates, optionally
 * filtered by area name.
 *
 * Line format in .jm2 NPC sections:
 *   <level> <x> <z>: <npcId>
 * Global coords = mapSquare * 64 + x/z. NPC ids map to config names via
 * pack/npc.pack; display names come from .npc configs.
 *
 * Caching (wiki/cache/, gitignored) — self-maintaining, no manual build step:
 *   - npcs.jsonl     one JSON object per NPC spawn:
 *                    {"n":configName,"d":displayName,"x":globalX,"z":globalZ,
 *                     "l":level,"a":area}
 *                    mapSquare is derived: m<floor(x/64)>_<floor(z/64)>
 *   - npc-meta.json  freshness stamp: source-file count + newest mtime
 *   Caches rebuild transparently when server content changes (maps/*.jm2,
 *   npc.pack, labels.txt, recursive scripts/ .npc configs) or with --rebuild.
 *   Corrupt caches self-heal (rebuild once). The cache is an internal build
 *   artifact: query it through this tool's flags or the exported helpers
 *   (loadNpcIndex / findNpcSpawns) — never read or grep the raw files.
 *
 * Usage:
 *   bun wiki/npc-locate.ts <npcQuery> [--area <areaName>] [--json] [--limit <n>]
 *                          [--all] [--rebuild]
 *
 * Examples:
 *   bun wiki/npc-locate.ts cow
 *   bun wiki/npc-locate.ts "shop keeper" --area lumbridge
 *   bun wiki/npc-locate.ts guard --area varrock --limit 20
 *   bun wiki/npc-locate.ts cow --json
 *
 * Programmatic use (e.g. from a bot script or execute_code):
 *   import { findNpcSpawns, loadNpcIndex } from "./npc-locate";
 *   const spawns = findNpcSpawns("cow", "lumbridge");
 */

import { readFileSync, writeFileSync, readdirSync, statSync, renameSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { encodeRs2Coord } from './coord';

const CONTENT_DIR = join(import.meta.dir, '..', 'server', 'content');
const MAPS_DIR = join(CONTENT_DIR, 'maps');

const CACHE_DIR = join(import.meta.dir, 'cache');
const NPCS_CACHE = join(CACHE_DIR, 'npcs.jsonl');
const NPC_META = join(CACHE_DIR, 'npc-meta.json');

// ─── Types ───────────────────────────────────────────────────────────────────

export interface NpcSpawn {
    configName: string;
    displayName: string;
    globalX: number;
    globalZ: number;
    level: number;
    mapSquare: string; // derived from global coords: m<floor(x/64)>_<floor(z/64)>
    area: string; // nearest area label within AREA_RADIUS, else "unknown"
}

export interface NpcConfigInfo {
    configName: string;
    displayName: string;
    wanderrange: number;
    hasPatrol: boolean;
    defaultmode: string;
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
    npcRows: number;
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
function extractSection(content: string, name: 'NPC'): string[] {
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

/** pack file: id -> configName (npc.pack). */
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

/** All .npc configs: configName -> info (area scripts override all.npc for names) */
function loadNpcConfigs(): Map<string, NpcConfigInfo> {
    const configs = new Map<string, NpcConfigInfo>();
    const files = findFilesRecursive(join(CONTENT_DIR, 'scripts'), '.npc');
    // Parse all.npc first so more specific area configs override it.
    files.sort((a, b) => Number(a.includes('_unpack')) - Number(b.includes('_unpack')));
    for (const file of files) {
        const content = readFileSync(file, 'utf-8');
        let current: NpcConfigInfo | null = null;
        for (const rawLine of content.split('\n')) {
            const line = rawLine.trim();
            if (line.startsWith('//') || line.startsWith('/ ')) continue;
            const sec = line.match(/^\[([^\]]+)\]$/);
            if (sec) {
                if (current && !configs.has(current.configName)) {
                    configs.set(current.configName, current);
                }
                current = {
                    configName: sec[1],
                    displayName: '',
                    wanderrange: 0,
                    hasPatrol: false,
                    defaultmode: '',
                };
                continue;
            }
            if (!current) continue;
            const eq = line.indexOf('=');
            if (eq === -1) continue;
            const key = line.slice(0, eq).trim();
            const value = line.slice(eq + 1).trim();
            if (key === 'name' && value) current.displayName = value;
            else if (key === 'wanderrange') current.wanderrange = parseInt(value) || 0;
            else if (key === 'defaultmode') current.defaultmode = value;
            else if (key.startsWith('patrol')) current.hasPatrol = true;
        }
        if (current && !configs.has(current.configName)) configs.set(current.configName, current);
    }
    // Fall back to config name for unnamed NPCs.
    for (const info of configs.values()) {
        if (!info.displayName) info.displayName = info.configName.replace(/_/g, ' ');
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

/** Freshness stamp: source-file count + newest mtime across all NPC inputs. */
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
    consider(join(CONTENT_DIR, 'pack', 'npc.pack'));
    for (const f of findFilesRecursive(join(CONTENT_DIR, 'scripts'), '.npc')) consider(f);
    stampMemo = { stamp: `${sources}|${Math.round(maxMtimeMs)}`, sources, maxMtimeMs };
    return stampMemo;
}

function readMeta(): CacheMeta | null {
    try { return JSON.parse(readFileSync(NPC_META, 'utf-8')); } catch { return null; }
}

function writeAtomic(path: string, data: string): void {
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, data);
    renameSync(tmp, path);
}

/**
 * Rebuild the NPC cache in a single pass over the maps. Throws if a spawn's
 * mapSquare would not be derivable from its global coords (the cache omits
 * that field) — fail loudly rather than serve corrupted lookups.
 */
function rebuildCaches(): void {
    const idToName = loadIdPack('npc.pack');
    const configs = loadNpcConfigs();
    const labels = loadAreaLabels();
    const stamp = computeStamp();
    const rows: string[] = [];

    for (const entry of readdirSync(MAPS_DIR, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.jm2')) continue;
        const match = entry.name.match(/^m(\d+)_(\d+)\.jm2$/);
        if (!match) continue;
        const mapX = parseInt(match[1]);
        const mapZ = parseInt(match[2]);
        const mapSquare = `m${mapX}_${mapZ}`;
        const content = readFileSync(join(MAPS_DIR, entry.name), 'utf-8');

        for (const line of extractSection(content, 'NPC')) {
            const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+):\s*(\d+)$/);
            if (!m) continue;
            const configName = idToName.get(parseInt(m[4]));
            if (!configName) continue;
            const level = parseInt(m[1]);
            const globalX = mapX * 64 + parseInt(m[2]);
            const globalZ = mapZ * 64 + parseInt(m[3]);
            if (derivedSquare(globalX, globalZ) !== mapSquare) {
                throw new Error(
                    `mapSquare not derivable for ${entry.name} npc "${configName}" at (${globalX}, ${globalZ}) — cache format needs updating`
                );
            }
            const info = configs.get(configName);
            const { area } = nearestArea(labels, globalX, globalZ);
            rows.push(JSON.stringify({
                n: configName,
                d: info?.displayName || configName.replace(/_/g, ' '),
                x: globalX,
                z: globalZ,
                l: level,
                a: area,
            }));
        }
    }

    mkdirSync(CACHE_DIR, { recursive: true });
    writeAtomic(NPCS_CACHE, rows.join('\n') + (rows.length ? '\n' : ''));
    // meta last — it is the commit marker for the cache.
    writeAtomic(NPC_META, JSON.stringify({
        stamp: stamp.stamp,
        builtAt: new Date().toISOString(),
        sources: stamp.sources,
        npcRows: rows.length,
    }, null, 2) + '\n');
    stampMemo = stamp;
}

/** Ensure the cache exists and matches current server content; rebuild if not. */
function ensureCaches(opts?: { rebuild?: boolean }): void {
    if (!opts?.rebuild) {
        const meta = readMeta();
        if (meta?.stamp === computeStamp().stamp && existsSync(NPCS_CACHE)) return;
    }
    console.error('[npc-locate] rebuilding wiki/cache/npcs.jsonl (server content changed, cache missing, or --rebuild)...');
    rebuildCaches();
}

function parseNpcsFile(rebuildOnCorrupt = true): NpcSpawn[] {
    let rows: string;
    try {
        rows = readFileSync(NPCS_CACHE, 'utf-8');
    } catch {
        if (!rebuildOnCorrupt) throw new Error(`cannot read ${NPCS_CACHE}`);
        console.error('[npc-locate] npcs.jsonl missing/unreadable — rebuilding cache');
        rebuildCaches();
        return parseNpcsFile(false);
    }
    const out: NpcSpawn[] = [];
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
        if (!rebuildOnCorrupt) throw new Error(`${NPCS_CACHE} is corrupt and rebuilding did not fix it`);
        console.error('[npc-locate] npcs.jsonl corrupt — rebuilding cache');
        rebuildCaches();
        return parseNpcsFile(false);
    }
    return out;
}

// ─── Index loader (cache-backed) ─────────────────────────────────────────────

/** Every NPC spawn across all maps, with area assignment. */
export function loadNpcIndex(opts?: { rebuild?: boolean }): NpcSpawn[] {
    ensureCaches(opts);
    return parseNpcsFile();
}

// ─── Queries ─────────────────────────────────────────────────────────────────

/**
 * Find spawn locations for an NPC by display/config name, optionally filtered
 * to an area (fuzzy, case-insensitive). Results sorted by area then coordinates.
 */
export function findNpcSpawns(
    npcQuery: string,
    areaQuery?: string,
    index?: NpcSpawn[]
): NpcSpawn[] {
    const all = index ?? loadNpcIndex();
    const q = npcQuery.toLowerCase();
    let results = all.filter(s =>
        s.displayName.toLowerCase().includes(q) || s.configName.toLowerCase().includes(q)
    );
    if (areaQuery) {
        const aq = areaQuery.toLowerCase().split('/');
        results = results.filter(s =>
            s.area.toLowerCase().split('/').some(n => aq.some(q => n.includes(q)))
        );
    }
    results.sort((a, b) =>
        a.area.localeCompare(b.area) || a.globalX - b.globalX || a.globalZ - b.globalZ
    );
    return results;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function usage(areas: string[]) {
    console.log('Usage: bun wiki/npc-locate.ts <npcQuery> [--area <areaName>] [--json] [--limit <n>] [--all] [--rebuild]');
    console.log('\nCache: wiki/cache/npcs.jsonl (auto-rebuilt when server content changes; --rebuild to force).');
    console.log('\nKnown areas (from labels.txt):');
    console.log('  ' + areas.join(', '));
}

function main() {
    const argv = process.argv.slice(2);
    let query = '';
    let areaQuery = '';
    let json = false;
    let limit = 50;
    let rebuild = false;

    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--area') areaQuery = argv[++i] || '';
        else if (argv[i] === '--json') json = true;
        else if (argv[i] === '--limit') limit = parseInt(argv[++i]) || 50;
        else if (argv[i] === '--all') limit = Infinity;
        else if (argv[i] === '--rebuild') rebuild = true;
        else query += (query ? ' ' : '') + argv[i];
    }

    ensureCaches({ rebuild });

    if (!query) {
        const areas = [...new Set(loadNpcIndex().map(s => s.area))].filter(a => a !== 'unknown').sort();
        usage(areas);
        process.exit(0);
    }

    const results = findNpcSpawns(query, areaQuery || undefined);

    if (json) {
        const withRs2 = results.map(s => ({ ...s, rs2: encodeRs2Coord(s.globalX, s.globalZ, s.level) }));
        console.log(JSON.stringify(withRs2, null, 2));
        return;
    }

    if (results.length === 0) {
        console.log(`No spawns found for "${query}"${areaQuery ? ` in area "${areaQuery}"` : ''}.`);
        console.log('Try a partial name, --area <name>, or list areas with: bun wiki/npc-locate.ts');
        process.exit(1);
    }

    // Group by NPC config name + area
    const grouped = new Map<string, NpcSpawn[]>();
    for (const s of results) {
        const key = `${s.displayName} [${s.configName}]`;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(s);
    }

    console.log(`Found ${results.length} spawn point(s)` +
        (areaQuery ? ` for "${query}" in "${areaQuery}"` : ` for "${query}"`) +
        (results.length > limit ? ` (showing ${limit})` : '') + ':\n');

    for (const [key, spawns] of grouped) {
        console.log(`■ ${key} — ${spawns.length} spawn(s)`);
        const byArea = new Map<string, NpcSpawn[]>();
        for (const s of spawns) {
            if (!byArea.has(s.area)) byArea.set(s.area, []);
            byArea.get(s.area)!.push(s);
        }
        let shown = 0;
        for (const [area, areaSpawns] of [...byArea].sort((a, b) => a[0].localeCompare(b[0]))) {
            // Slice an array of per-spawn strings (the old join/split(', ') broke
            // tuples apart at the comma inside "(x, z)" and miscounted the limit).
            const items = areaSpawns.map(s =>
                `(${s.globalX}, ${s.globalZ})${s.level > 0 ? ` L${s.level}` : ''} rs2=${encodeRs2Coord(s.globalX, s.globalZ, s.level)}`);
            if (shown >= limit) break;
            const take = items.slice(0, limit - shown);
            console.log(`  ${area}: ${take.join(', ')}${items.length > take.length ? ' …' : ''}`);
            shown += take.length;
        }
        console.log('');
    }
}

if (import.meta.main) main();