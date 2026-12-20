#!/usr/bin/env bun
/**
 * Locator — find exact static object (loc) placement coordinates by name
 * and/or area. The loc equivalent of npc-locate.ts.
 *
 * Parses live server content (map .jm2 LOC sections, loc.pack, .loc configs,
 * labels.txt) and reports exact global coordinates, optionally filtered by
 * area name or distance from a point.
 *
 * Line format in .jm2 LOC sections (see server/engine/tools/unpack/map/Unpack.ts):
 *   <level> <x> <z>: <locId> <shape> [angle]
 * Global coords = mapSquare * 64 + x/z. Loc ids map to config names via
 * pack/loc.pack; display names come from .loc configs (ore rocks are named
 * generically "Rocks" — query their config name, e.g. "tin" matches
 * "tinrock1"/"tinrock2").
 *
 * Usage:
 *   bun wiki/loc-locate.ts <locQuery> [--area <areaName>] [--near <x>,<z>]
 *                          [--radius <tiles>] [--json] [--limit <n>] [--all]
 *
 * Examples:
 *   bun wiki/loc-locate.ts tin
 *   bun wiki/loc-locate.ts "copper" --area varrock
 *   bun wiki/loc-locate.ts rock --near 3222,3222 --radius 300
 *   bun wiki/loc-locate.ts --json > wiki/loc-spawns.json   (dump full index)
 *
 * Programmatic use (e.g. from a bot script or execute_code):
 *   import { findLocSpawns, loadLocIndex } from "./loc-locate";
 *   const spawns = findLocSpawns("tin", undefined, loadLocIndex());
 */

import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

const CONTENT_DIR = join(import.meta.dir, '..', 'server', 'content');

// ─── Types ───────────────────────────────────────────────────────────────────

export interface LocSpawn {
    configName: string;
    displayName: string;
    globalX: number;
    globalZ: number;
    level: number; // vertical level (0 = ground); multi-level buildings use >0
    mapSquare: string;
    area: string; // nearest area label within RADIUS, else "unknown"
    areaDistance: number;
}

export interface AreaLabel {
    name: string; // raw Name1/Name2 field; any '/'-separated part is a valid area alias
    x: number;
    z: number;
}

const AREA_RADIUS = 96; // world units; ~1.5 map squares to count as "in an area"

// ─── Parsing ─────────────────────────────────────────────────────────────────

function findFilesRecursive(dir: string, ext: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        const st = statSync(p);
        if (st.isDirectory()) out.push(...findFilesRecursive(p, ext));
        else if (entry.endsWith(ext)) out.push(p);
    }
    return out;
}

/** loc.pack: id -> configName */
function loadLocPack(): Map<number, string> {
    const idToName = new Map<number, string>();
    const content = readFileSync(join(CONTENT_DIR, 'pack', 'loc.pack'), 'utf-8');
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
    const content = readFileSync(join(CONTENT_DIR, 'maps', 'labels.txt'), 'utf-8');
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

/** Full placement index: every static loc across all maps, with area assignment. */
export function loadLocIndex(): LocSpawn[] {
    const idToName = loadLocPack();
    const configs = loadLocConfigs();
    const labels = loadAreaLabels();
    const mapsDir = join(CONTENT_DIR, 'maps');
    const spawns: LocSpawn[] = [];

    for (const file of readdirSync(mapsDir).filter(f => f.endsWith('.jm2'))) {
        const match = file.match(/^m(\d+)_(\d+)\.jm2$/);
        if (!match) continue;
        const mapX = parseInt(match[1]);
        const mapZ = parseInt(match[2]);
        const mapSquare = `m${mapX}_${mapZ}`;

        const content = readFileSync(join(mapsDir, file), 'utf-8');
        const start = content.indexOf('==== LOC ====');
        if (start === -1) continue;
        const after = content.slice(start + '==== LOC ===='.length);
        const next = after.indexOf('====');
        const locBlock = next === -1 ? after : after.slice(0, next);

        for (const line of locBlock.split('\n')) {
            const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+):\s*(\d+)/);
            if (!m) continue;
            const configName = idToName.get(parseInt(m[4]));
            if (!configName) continue;
            const globalX = mapX * 64 + parseInt(m[2]);
            const globalZ = mapZ * 64 + parseInt(m[3]);
            const { area, distance } = nearestArea(labels, globalX, globalZ);
            spawns.push({
                configName,
                displayName: configs.get(configName) || configName.replace(/_/g, ' '),
                globalX,
                globalZ,
                level: parseInt(m[1]),
                mapSquare,
                area,
                areaDistance: distance,
            });
        }
    }
    return spawns;
}

// ─── Queries ─────────────────────────────────────────────────────────────────

/**
 * Find placements for a loc by display/config name, optionally filtered to an
 * area (fuzzy, case-insensitive) and/or sorted+filtered by distance from a
 * point (--near/--radius). Results sorted by area then coordinates, or by
 * distance when nearX/nearZ are given.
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
    if (areaQuery) {
        const aq = areaQuery.toLowerCase().split('/');
        results = results.filter(s =>
            s.area.toLowerCase().split('/').some(n => aq.some(q => n.includes(q)))
        );
    }
    if (near) {
        if (near.radius !== undefined) {
            results = results.filter(s => Math.hypot(s.globalX - near.x, s.globalZ - near.z) <= near.radius);
        }
        results.sort((a, b) =>
            Math.hypot(a.globalX - near.x, a.globalZ - near.z) -
            Math.hypot(b.globalX - near.x, b.globalZ - near.z)
        );
        return results;
    }
    results.sort((a, b) =>
        a.area.localeCompare(b.area) || a.globalX - b.globalX || a.globalZ - b.globalZ
    );
    return results;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function main() {
    const argv = process.argv.slice(2);
    let query = '';
    let areaQuery = '';
    let nearX: number | undefined;
    let nearZ: number | undefined;
    let radius: number | undefined;
    let json = false;
    let limit = 50;
    let dumpAll = false;

    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--area') areaQuery = argv[++i] || '';
        else if (argv[i] === '--near') {
            const [x, z] = (argv[++i] || '').split(',').map(Number);
            if (isNaN(x) || isNaN(z)) {
                console.error('--near expects "x,z", e.g. --near 3222,3222');
                process.exit(1);
            }
            nearX = x; nearZ = z;
        }
        else if (argv[i] === '--radius') radius = parseInt(argv[++i]) || undefined;
        else if (argv[i] === '--json') json = true;
        else if (argv[i] === '--limit') limit = parseInt(argv[++i]) || 50;
        else if (argv[i] === '--all') { dumpAll = true; limit = Infinity; }
        else query += (query ? ' ' : '') + argv[i];
    }

    const index = loadLocIndex();

    if (!query && !dumpAll) {
        console.log('Usage: bun wiki/loc-locate.ts <locQuery> [--area <areaName>] [--near <x>,<z>] [--radius <tiles>] [--json] [--limit <n>] [--all]');
        console.log('\nKnown areas (from labels.txt):');
        const areas = [...new Set(index.map(s => s.area))].filter(a => a !== 'unknown').sort();
        console.log('  ' + areas.join(', '));
        process.exit(query ? 1 : 0);
    }

    if (json || (!query && dumpAll)) {
        const out = query || areaQuery
            ? findLocSpawns(query, areaQuery || undefined, index, nearX !== undefined ? { x: nearX, z: nearZ!, radius } : undefined)
            : index;
        console.log(JSON.stringify(out, null, 2));
        return;
    }

    const results = findLocSpawns(
        query, areaQuery || undefined, index,
        nearX !== undefined ? { x: nearX, z: nearZ!, radius } : undefined
    );
    if (results.length === 0) {
        console.log(`No placements found for "${query}"${areaQuery ? ` in area "${areaQuery}"` : ''}.`);
        console.log('Try a partial name (config names like "tinrock" work), or list areas with: bun wiki/loc-locate.ts');
        process.exit(1);
    }

    // Group by loc config name + area
    const grouped = new Map<string, LocSpawn[]>();
    for (const s of results) {
        const key = `${s.displayName} [${s.configName}]`;
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key)!.push(s);
    }

    const nearNote = nearX !== undefined ? ` within ${radius !== undefined ? radius + ' tiles of ' : ''}(${nearX}, ${nearZ})` : '';
    console.log(`Found ${results.length} placement(s)` +
        (areaQuery ? ` for "${query}" in "${areaQuery}"` : ` for "${query}"`) +
        nearNote +
        (results.length > limit ? ` (showing ${limit})` : '') + ':\n');

    let shown = 0;
    for (const [key, spawns] of grouped) {
        if (shown >= limit) break;
        const head = spawns.slice(0, limit - shown);
        console.log(`■ ${key} — ${spawns.length} placement(s)`);
        if (nearX !== undefined) {
            // Distance-sorted: one line per placement, nearest first.
            for (const s of head) {
                const d = Math.round(Math.hypot(s.globalX - nearX, s.globalZ - nearZ));
                console.log(`  (${s.globalX}, ${s.globalZ}) d=${d} [${s.area}]${s.level > 0 ? ` L${s.level}` : ''}`);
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

if (import.meta.main) main();
