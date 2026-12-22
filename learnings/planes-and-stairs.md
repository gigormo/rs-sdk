# Planes, Floors, Stairs & Ladders

Ground-truth mental model for multi-floor movement. Read this before writing any
script that goes up/down a tower, castle, dungeon, or ladder. These are **normal
server mechanics, not bugs** — the server is not "doing something wrong." Do not
enumerate speculative failure modes as "confusion"; run one cheap live test and
fix what actually breaks (try-fail-fix).

## The model

- **`player.level` = the building floor (the plane).** `0` = ground floor, `1` =
  first floor, `2` = second floor, and so on. It is *not* a "zone floor index" —
  an older handover note saying so is misleading.
- **A building stacks its floors at the same x,z.** The *same* coordinates on
  *different* levels are different floors of one building. This is why locator
  output looks like coordinates "overlap" — they don't overlap; they are the same
  tile seen on two floors. (`(3103,3159)` appearing at both L0 and L1 in the
  Wizards' Tower is exactly this.)
- **Staircase / ladder tiles are SOLID — you cannot stand on them.** You interact
  from an adjacent tile, and a climb/ladder teleport lands you on an *adjacent*
  tile, never on top of the destination staircase part. So each segment is:
  stand adjacent → interact → land adjacent to the next part → (walk 1–2 tiles if
  needed) → interact again. Never expect to land on the next staircase's tile.
- **Cross-plane pathfinding FAILS.** `walkTo`, `findNearbyNpc`, and
  `scanNearbyLocs` are plane-scoped. Stairs, ladders, and teleport NPCs are the
  only ways between planes. You must physically be on the correct plane before
  walking.
- **State latency:** a plane-change teleport takes ~10 ticks to land in state.
  Wait, then **observe** `(x, z, level)` — never assume the change happened.
- **Basements / dungeons:** the entrance teleport usually drops you at a *far away
  location*, often still on level 0 (a long-standing dev decision). Rule of thumb:
  `z > 5000` ⇒ a special region (dungeon/basement/etc.). This is a heuristic, not
  an absolute: a building at z 5500 can still have level-1 floors. Treat `z > 5000`
  as "read this region's local coords/scripts," not as "no floors here."

## Pattern: climb a building floor by floor

Drive it with **concrete waypoints + observed verification**. Do not build an
abstract "which floor am I on" model — that is where the fear loop starts.

```typescript
// Climb to targetLevel. Select the staircase part BY NAME for the current floor
// (spiralstairs / spiralstairsmiddle / spiralstairstop), never a loose
// /staircase/i match, and pick an EXPLICIT up/down op — a mid landing can offer
// both "Climb up" and "Climb down", and a loose regex can bounce you back down.
async function climbTo(targetLevel: number) {
  for (let guard = 0; guard < 8; guard++) {
    const lvl = sdk.getState()?.player?.level ?? 0;
    if (lvl === targetLevel) return true;

    const up = lvl < targetLevel;
    const part = staircasePartForLevel(lvl);            // by name, per-floor part
    // Stand ADJACENT to the solid staircase tile, then interact:
    await bot.walkTo(part.standNextTo.x, part.standNextTo.z, 2);
    const r = await bot.interactLoc(part.loc, up ? /climb[- ]?up/i : /climb[- ]?down/i);
    if (!r?.success) console.warn(`climb op failed: ${r?.message ?? r?.reason}`);

    await sdk.waitForTicks(10);                          // let the plane change land
    const p = sdk.getState()?.player;
    console.log(`climb: now level ${p?.level} at (${p?.worldX},${p?.worldZ})`);
    // If level did NOT change, the part/op was wrong — re-scan and retry.
    // Any mismatch is DATA to fix, not confirmation of a fear.
  }
  return (sdk.getState()?.player?.level ?? 0) === targetLevel;
}
```

Doors are **not** something to pre-worry about: `walkTo` opens doors/gates along
its route automatically.

## Worked example: Wizards' Tower

| Thing | Where | Notes |
|---|---|---|
| Entrance / ladder top | (3104,3162) L0 | "Climb-down" → basement region (z~957x) |
| Sedridor (basement) | (3103,9571) | z > 5000 region |
| Basement ladder up | (3103,9576) | "Climb-up" → surface (~3105,3162) |
| `spiralstairs` | (3103,3159) **L0** | "Climb up" → lands on **L1** near (3104,3161) |
| `spiralstairsmiddle` | (3103,3159) **L1** | has BOTH up & down — pick "Climb up" → lands on **L2** |
| `spiralstairstop` | (3104,3160) **L2** | "Climb down" → back to L1 |
| Wizard Mizgog | (3103,3163) **L2** | the quest's "3rd floor" = plane 2 |

Route basement → Mizgog: ladder up at (3103,9576) → walk to (3103,3159) →
**Climb up** → wait 10 ticks → walk to (3103,3159) on L1 (you landed adjacent to
the middle part) → **Climb up** → wait → walk to Mizgog (3103,3163).

Why the coords "overlap": (3103,3159) is the staircase tile on *both* L0 and L1 —
same tile, different floors — and you never land ON it because it's solid.

## Anti-fear-loop rules

- These mechanics are normal and well-defined. Nothing here suggests the server is
  misbehaving.
- Don't stack speculation on speculation. One cheap live run beats five paragraphs
  of worry.
- Verify every plane change with observed state `(x, z, level)`.
- When a step actually fails, treat the failure message/position as data and fix
  that specific thing — don't widen it into a general dread.