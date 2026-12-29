# Coordinates: rs2 coords ↔ global coords

Two coordinate systems are in play. Knowing how to convert between them saves
re-deriving the formula every time an rs2 script is read.

## The two systems

**rs2 coords** — the 5-part underscore form used throughout the `.rs2` quest and
area scripts under `server/content/scripts` (sail destinations, distance checks,
loc/npc refs):

```
plane_sqX_sqZ_localX_localZ
```

| field | meaning |
| --- | --- |
| `plane` | vertical plane/floor. `0` = ground; ship decks and upper floors use `>0`. **This is the same as `level`** in sdk state and the locator caches (plane 1 == level 1). |
| `sqX`, `sqZ` | map-square indices. Every square is **64×64 tiles**. |
| `localX`, `localZ` | tile offset inside that square (`0..63`). |

**Global / world coords** — what sdk state, `loc-locate`, `npc-locate`, and bot
scripts all use (`worldX`/`worldZ`, `--near x,z`, `walkTo`, …):

```
globalX = sqX * 64 + localX
globalZ = sqZ * 64 + localZ
```

(Per plane. Inverse: `sq = floor(global / 64)`, `local = global % 64`.)

## Tools

**Decoder/encoder CLI** — `wiki/coord.ts`:

```bash
bun wiki/coord.ts 1_47_50_24_17        # decode  -> (3032, 3217)  plane 1
bun wiki/coord.ts 0_46_52_55_55 1_41_51_59_4   # decode several
bun wiki/coord.ts 3032,3217 1          # encode  -> 1_47_50_24_17  (plane optional, default 0)
```

Programmatically: `import { parseRs2Coord, encodeRs2Coord, parsePointArg, isRs2Coord } from "./coord";`

**Locators accept rs2 coords** — `loc-locate.ts --near` takes either form, and
results carry the rs2 coord (text output + a `rs2` field in `--json`):

```bash
bun wiki/loc-locate.ts crate --near 0_45_49_63_15 --radius 12   # rs2 form
bun wiki/loc-locate.ts crate --near 2943,3151 --radius 12       # global form (equivalent)
bun wiki/npc-locate.ts <name> --json                            # results include "rs2"
```

`--near` is proximity-only: an rs2 coord is decoded to its global point for
distance sorting; it does **not** filter by plane (each result shows its own
`L<level>` / plane, so filter yourself if the plane matters).

## Typical workflow

Reading `1_47_50_24_17` in a script and wanting to know what's there:

```bash
bun wiki/coord.ts 1_47_50_24_17                          # -> (3032, 3217) plane 1
bun wiki/loc-locate.ts <thing> --near 1_47_50_24_17      # what's near that point
```

## Notes

- `encodeRs2Coord` handles negative globals correctly (floor division; local
  stays `0..63`). The world is non-negative in practice, so this rarely matters.
- The locator caches store global `x`/`z` + `level`; `mapSquare` (`m<X>_<Z>`) is
  derived as `floor(x/64)_floor(z/64)` — the same square indices as rs2 coords.
