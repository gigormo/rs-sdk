#!/usr/bin/env bun
/**
 * rs2 coordinate <-> global (world) coordinate converter.
 *
 * rs2 coords — the 5-part underscore form used throughout the .rs2 quest and
 *   area scripts under server/content/scripts (set_sail, distance checks, loc refs):
 *
 *       plane_sqX_sqZ_localX_localZ
 *
 *     plane        vertical plane/floor (0 = ground; ship decks / upper floors
 *                  use >0). Matches the `level` field in sdk state and the
 *                  locator caches — plane 1 in an rs2 coord == level 1.
 *     sqX, sqZ     map-square indices; every square is 64x64 tiles.
 *     localX/Z     tile offset inside that square (0..63).
 *
 * Global / world coords — what sdk state, loc-locate, npc-locate and bot
 *   scripts all use:
 *
 *     globalX = sqX * 64 + localX
 *     globalZ = sqZ * 64 + localZ
 *
 * Worked examples (verified against live state):
 *     0_46_52_55_55  ->  (2999, 3383) plane 0   Falador Park dig spot
 *     1_47_50_24_17  ->  (3032, 3217) plane 1   Port Sarim ship arrival
 *     1_41_51_59_4   ->  (2683, 3268) plane 1   Ardougne (Brimhaven sail dest)
 *
 * CLI:
 *   bun wiki/coord.ts 1_47_50_24_17          # decode rs2 -> plane + global
 *   bun wiki/coord.ts 1_47_50_24_17 0_46_52_55_55   # decode several
 *   bun wiki/coord.ts 3032,3217 1            # encode global (+plane) -> rs2
 *   bun wiki/coord.ts 2999,3383              # encode, plane defaults to 0
 */

export const TILE_PER_SQUARE = 64;

/** Matches a 5-field rs2 coord: plane_sqX_sqZ_localX_localZ (non-negative ints). */
export const RS2_COORD_RE = /^(\d+)_(\d+)_(\d+)_(\d+)_(\d+)$/;

export interface Rs2Coord {
    plane: number;
    sqX: number;
    sqZ: number;
    localX: number;
    localZ: number;
    globalX: number;
    globalZ: number;
}

/** True if `s` is a 5-field rs2 coord. */
export function isRs2Coord(s: string): boolean {
    return RS2_COORD_RE.test(s.trim());
}

/**
 * Parse `plane_sqX_sqZ_localX_localZ` into all fields incl. global coords.
 * Returns null when the string is not a valid rs2 coord.
 */
export function parseRs2Coord(input: string): Rs2Coord | null {
    const m = input.trim().match(RS2_COORD_RE);
    if (!m) return null;
    const plane = parseInt(m[1], 10);
    const sqX = parseInt(m[2], 10);
    const sqZ = parseInt(m[3], 10);
    const localX = parseInt(m[4], 10);
    const localZ = parseInt(m[5], 10);
    return {
        plane, sqX, sqZ, localX, localZ,
        globalX: sqX * TILE_PER_SQUARE + localX,
        globalZ: sqZ * TILE_PER_SQUARE + localZ,
    };
}

/**
 * Encode global coords + plane into rs2 form `plane_sqX_sqZ_localX_localZ`.
 * Handles negative coords correctly (floor division; local stays 0..63).
 */
export function encodeRs2Coord(globalX: number, globalZ: number, plane = 0): string {
    const sqX = Math.floor(globalX / TILE_PER_SQUARE);
    const sqZ = Math.floor(globalZ / TILE_PER_SQUARE);
    const localX = globalX - sqX * TILE_PER_SQUARE;
    const localZ = globalZ - sqZ * TILE_PER_SQUARE;
    return `${plane}_${sqX}_${sqZ}_${localX}_${localZ}`;
}

/**
 * Accept either a global `x,z` pair or an rs2 coord; return the global point
 * (plus `plane` when an rs2 coord was given). Null if unparseable.
 */
export function parsePointArg(arg: string): { x: number; z: number; plane?: number } | null {
    const rs2 = parseRs2Coord(arg);
    if (rs2) return { x: rs2.globalX, z: rs2.globalZ, plane: rs2.plane };
    const [x, z] = arg.split(',').map(Number);
    if (isNaN(x) || isNaN(z)) return null;
    return { x, z };
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function main(): void {
    const argv = process.argv.slice(2).filter(a => a.length > 0);
    if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
        console.log('Usage:');
        console.log('  bun wiki/coord.ts <rs2coord> [<rs2coord> ...]     decode plane_sq_sq_lx_lz -> plane + global');
        console.log('  bun wiki/coord.ts <x>,<z> [plane]                 encode global (+plane, default 0) -> rs2');
        console.log('\nrs2 coord = plane_sqX_sqZ_localX_localZ; global = square*64 + local (per plane).');
        console.log('Example: bun wiki/coord.ts 1_47_50_24_17   ->   (3032, 3217) plane 1');
        process.exit(0);
    }

    // All-rs2 -> decode each.
    if (argv.every(isRs2Coord)) {
        for (const a of argv) {
            const c = parseRs2Coord(a)!;
            console.log(`${a}  ->  (${c.globalX}, ${c.globalZ})  plane ${c.plane}  [square (${c.sqX}, ${c.sqZ}), local (${c.localX}, ${c.localZ})]`);
        }
        return;
    }

    // Otherwise treat argv[0] as "x,z" (+ optional plane argv[1]) and encode.
    const pt = parsePointArg(argv[0]);
    if (!pt) {
        console.error(`Could not parse "${argv[0]}". Expected an rs2 coord (plane_sq_sq_lx_lz) or "x,z" (optionally "x,z plane").`);
        process.exit(1);
    }
    const plane = argv[1] !== undefined ? parseInt(argv[1], 10) : 0;
    const rs2 = encodeRs2Coord(pt.x, pt.z, isNaN(plane) ? 0 : plane);
    console.log(`(${pt.x}, ${pt.z}) plane ${isNaN(plane) ? 0 : plane}  ->  ${rs2}`);
}

if (import.meta.main) main();