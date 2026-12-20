#!/usr/bin/env bun
/**
 * NPC Locator — find exact NPC spawn coordinates by name and/or area.
 *
 * Parses live server content (map .jm2 spawn sections, .npc configs, labels.txt)
 * and reports exact global spawn coordinates, optionally filtered by area name.
 *
 * Usage:
 *   bun wiki/npc-locate.ts <npcQuery> [--area <areaName>] [--json] [--limit <n>] [--all]
 *
 * Examples:
 *   bun wiki/npc-locate.ts cow
 *   bun wiki/npc-locate.ts "shop keeper" --area lumbridge
 *   bun wiki/npc-locate.ts guard --area varrock --limit 20
 *   bun wiki/npc-locate.ts --json > wiki/npc-spawns.json   (dump full index)
 *
 * Programmatic use (e.g. from a bot script or execute_code):
 *   import { findNpcSpawns, loadNpcIndex } from "./npc-locate";
 *   const spawns = await findNpcSpawns("cow", "lumbridge");
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'fs';
import { join } from 'path';

const CONTENT_DIR = join(import.meta.dir, '..', 'server', 'content');

// ─── Types ───────────────────────────────────────────────────────────────────

export interface NpcSpawn {
    configName: string;
    displayName: string;
    globalX: number;
    globalZ: number;
    level: number;
    mapSquare: string;
    area: string; // nearest area label within RADIUS, else "unknown"
    areaDistance: number;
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

/** npc.pack: id -> configName */
function loadNpcPack(): Map<number, string> {
    const idToName = new Map<number, string>();
    const content = readFileSync(join(CONTENT_DIR, 'pack', 'npc.pack'), 'utf-8');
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

/** Full spawn index: every NPC spawn across all maps, with area assignment. */
export function loadNpcIndex(): NpcSpawn[] {
    const idToName = loadNpcPack();
    const configs = loadNpcConfigs();
    const labels = loadAreaLabels();
    const mapsDir = join(CONTENT_DIR, 'maps');
    const spawns: NpcSpawn[] = [];

    for (const file of readdirSync(mapsDir).filter(f => f.endsWith('.jm2'))) {
        const match = file.match(/^m(\d+)_(\d+)\.jm2$/);
        if (!match) continue;
        const mapX = parseInt(match[1]);
        const mapZ = parseInt(match[2]);
        const mapSquare = `m${mapX}_${mapZ}`;

        const content = readFileSync(join(mapsDir, file), 'utf-8');
        const start = content.indexOf('==== NPC ====');
        if (start === -1) continue;
        const after = content.slice(start + 12);
        const next = after.indexOf('====');
        const npcBlock = next === -1 ? after : after.slice(0, next);

        for (const line of npcBlock.split('\n')) {
            const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+):\s*(\d+)$/);
            if (!m) continue;
            const configName = idToName.get(parseInt(m[4]));
            if (!configName) continue;
            const globalX = mapX * 64 + parseInt(m[2]);
            const globalZ = mapZ * 64 + parseInt(m[3]);
            const info = configs.get(configName);
            const { area, distance } = nearestArea(labels, globalX, globalZ);
            spawns.push({
                configName,
                displayName: info?.displayName || configName.replace(/_/g, ' '),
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

function main() {
    const argv = process.argv.slice(2);
    let query = '';
    let areaQuery = '';
    let json = false;
    let limit = 50;
    let dumpAll = false;

    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--area') areaQuery = argv[++i] || '';
        else if (argv[i] === '--json') json = true;
        else if (argv[i] === '--limit') limit = parseInt(argv[++i]) || 50;
        else if (argv[i] === '--all') { dumpAll = true; limit = Infinity; }
        else query += (query ? ' ' : '') + argv[i];
    }

    const index = loadNpcIndex();

    if (!query && !dumpAll) {
        console.log('Usage: bun wiki/npc-locate.ts <npcQuery> [--area <areaName>] [--json] [--limit <n>] [--all]');
        console.log('\nKnown areas (from labels.txt):');
        const areas = [...new Set(index.map(s => s.area))].filter(a => a !== 'unknown').sort();
        console.log('  ' + areas.join(', '));
        process.exit(query ? 1 : 0);
    }

    if (json || (!query && dumpAll)) {
        const out = query || areaQuery ? findNpcSpawns(query, areaQuery || undefined, index) : index;
        console.log(JSON.stringify(out, null, 2));
        return;
    }

    const results = findNpcSpawns(query, areaQuery || undefined, index);
    if (results.length === 0) {
        console.log(`No spawns found for "${query}"${areaQuery ? ` in area "${areaQuery}"` : ''}.`);
        console.log('Try a partial name, or list areas with: bun wiki/npc-locate.ts');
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
            const coords = areaSpawns
                .map(s => `(${s.globalX}, ${s.globalZ})${s.level > 0 ? ` L${s.level}` : ''}`)
                .join(', ');
            const list = shown < limit
                ? coords.split(', ').slice(0, Math.max(1, limit - shown)).join(', ')
                : '';
            if (list) {
                console.log(`  ${area}: ${list}${coords.split(', ').length > list.split(', ').length ? ' …' : ''}`);
                shown += list.split(', ').length;
            } else {
                console.log(`  ${area}: (+${areaSpawns.length} more)`);
            }
            if (shown >= limit) break;
        }
        console.log('');
    }
}

if (import.meta.main) main();