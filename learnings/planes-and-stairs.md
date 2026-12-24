# Planes, Stairs & Ladders

Successful patterns for moving between world levels.

## What `level` is

`player.level` is the **map plane (floor)** the bot is standing on. It is *not*
a skill level and *not* a combat level. The world is a stack of up to four
planes:

| `player.level` | Meaning |
|---|---|
| 0 | Ground floor / surface |
| 1 | First floor (upstairs) |
| 2 | Second floor |
| 3 | Third floor |

- **Where it comes from:** the server tells the client which plane the player is
  on inside the teleport/move packet (the client reads a 2-bit `minusedlevel`,
  so the range is 0–3); the state collector copies it onto every snapshot as
  `player.level`. It is a property of *where the body is*, nothing else.
- **It only changes by teleporting:** walking never changes `level` — the client
  only updates the plane from teleport packets. Stairs, ladders, trapdoors, and
  entrance/exit teleports do. A climb is *the* way between planes.
- **Don't confuse it with the other "levels":**
  - `player.combatLevel` — combat level (PvP/wilderness danger)
  - `getSkill(name).level` / `skill.level` — skill level (Attack, Hitpoints, …)
  - `npc.combatLevel` / `npc.vislevel` — NPC combat level
  - `player.level` — plane/floor only. If you need HP or a skill level, use
    `getSkill(...)`; if you need PvP strength, use `combatLevel`.

## The floor model

- **Stacked `(x, z)` coordinates:** Building floors share the same `(worldX, worldZ)` footprint. Identical `(x, z)` pairs across levels are *different planes*, not duplicate/overlapping entities.
- **Plane-scoped queries & pathing:** `walkTo`, `find*`, and `scanNearbyLocs` are scoped to the player's current plane. Cross-plane movement requires stairs, ladders, trapdoors, or teleports. Pathfinding collision data and doors are keyed per plane (`level, x, z`), so a route can never silently pass through a wall onto another floor.
- **Locs carry their plane:** `NearbyLoc.level` is the plane the loc was observed on. A loc reference carried across a climb/descend is stale — re-scan instead of interacting, or the click resolves against the wrong floor.
- **Solid stair/ladder tiles:** Locs are obstacles you stand *adjacent* to; a climb places you on a nearby valid tile on the target plane, not on the loc itself.
- **Dungeons & basements are separate regions, not negative levels:** Underground areas are usually separate `(x, z)` regions (the SDK notes they share level 0 but use Z offsets of +6400) that can still have their own `level` values. Always read `(worldX, worldZ, level)` after a transition instead of assuming.
- **Doors:** Usually handled automatically by `walkTo` along a single-plane route. Door data exists on levels 0–2.

## Climbing between floors

Find the staircase part for the current floor, pick the direction **explicitly** (a mid landing offers both up and down — a loose `/climb/i` can bounce you back down), wait for the teleport, observe:

```typescript
async function climbTo(targetLevel: number) {
  for (let i = 0; i < 6; i++) {
    const level = sdk.getState()?.player?.level ?? 0;
    if (level === targetLevel) return true;
    const part = (await sdk.scanNearbyLocs(12)).find((l) => /staircase/i.test(l.name));
    if (!part) { console.warn(`no staircase on level ${level}`); await sdk.waitForTicks(3); continue; }
    const op = level < targetLevel ? /climb[- ]?up/i : /climb[- ]?down/i;
    const r = await bot.interactLoc(part, op);
    if (!r?.success) console.warn(`climb: ${r?.message ?? r?.reason}`);
    await sdk.waitForTicks(10); // plane change takes ~10 ticks to land
    const p = sdk.getState()?.player;
    console.log(`now level ${p?.level} at (${p?.worldX},${p?.worldZ})`);
  }
  return (sdk.getState()?.player?.level ?? 0) === targetLevel;
}
```

A change in `player.level` is the reliable success evidence for a climb — the
teleport can land between state polls with the climb animation never observed,
so the SDK itself treats `levelChanged` as proof the interaction worked
(`sdk/actions.ts`, `interactLoc`).

Doors are a non-issue — `walkTo` opens them along the route. Tolerance must force adjacency for solid locs (tol 1, not 4) or the climb can't connect. For staircases that refuse the interaction even when adjacent, see `bots/_shared/interaction-tiles.md` (ranked standing tiles + retry loop).

## Basements & dungeons

Entrance teleports usually drop you at a far-away location, often still on level 0. Rule of thumb: `z > 5000` ⇒ special region (dungeon/basement; typically a +6400 Z offset from the surface footprint). Heuristic, not absolute — a building at z 5500 can still have level-1 floors. Read the region's local coords/scripts instead of assuming.

## Wizards' Tower (worked example)

| Thing (config id) | Coords | Floor | Notes |
|---|---|---|---|
| Entrance / ladder top (`wizards_tower_laddertop`) | (3104,3162) | L0 | "Climb-down" → basement |
| Sedridor | (3103,9571) | z>5000 | basement NPC |
| Basement ladder up (`wizards_tower_ladder`) | (3103,9576) | z>5000 | → surface ~(3105,3162) |
| `spiralstairs` | (3103,3159) | L0 | display "Staircase"; up → L1 |
| `spiralstairsmiddle` | (3103,3159) | L1 | display "Staircase"; up + down |
| `spiralstairstop` | (3104,3160) | L2 | display "Staircase"; down → L1 |
| Wizard Mizgog | (3103,3163) | L2 | quest "3rd floor" |

**`scanNearbyLocs` returns the display name, not the config id.** All three staircase parts display as **"Staircase"** — match `/staircase/i` on `l.name` and pick the part by current plane (scanNearbyLocs is plane-scoped) and/or coords, never by id (`spiralstairs` etc. will not match `l.name`).

Basement → Mizgog: ladder up (3103,9576) → climb L0→L1 → climb L1→L2 → walk to (3103,3163).

(3103,3159) is the staircase tile on both L0 and L1 — same tile, different floors — and you never land on it (solid).
