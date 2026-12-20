# RS-Agent Bot Guide
---

## Client & MCP Tools

- **Starting a client:** `bun bots/{username}/*.ts` and `bun sdk/cli.ts` require a running client. Run MCP `execute_code` once to auto-connect/start one (call `sdk.getState()` instead of `cli.ts` if the bot is offline). Upon receiving a handover, the bot is online.
- **Available Tools:**
  - `execute_code(bot_name, code)`: Runs in an async context with `bot` and `sdk` globals (e.g., `execute_code({ bot_name: "mybot", code: "return sdk.getInventory();" })`).
  - `disconnect_bot(name)`: Disconnects the bot.
  - See `mcp/README.md` for full API details.

---

## Session Workflow (Persistent Character)

1. **Check state:** Run `bun sdk/cli.ts {username}` for position, inventory, skills, and nearby entities (skip if newly created at spawn).
2. **Write script:** Edit `bots/{username}/script_name.ts` (keep one focused task per script).
3. **Run & iterate:** Execute `bun bots/{username}/script_name.ts`, then re-check `bun sdk/cli.ts {username}` after completion or failure.

### Script Duration
- **Fail fast:** Use **10s** for new/untested logic, **30s–1m** for validated steps, and **5+ min** sparingly for proven grinding runs.

---

### Knowledge Base
- **Blocked paths:** On `"I can't reach"` messages, check for closed gates or inaccessible targets.
- **Reference:** Grep `learnings/` and `wiki/` for skill guides, item/NPC locations, and shop info.
---

## NPC Locate tool
- Can be used to find locations like banks
 ```bash
   bun wiki/npc-locate.ts cow
   bun wiki/npc-locate.ts "shop keeper" --area lumbridge
   bun wiki/npc-locate.ts guard --area varrock --limit 20
 ```

## Loc Locate tool
- Finds exact static-object (loc) spawn coordinates — ore rocks, doors, scenery. Generic display names (e.g. "Rocks") mean you usually query the config name instead (`tin` matches `tinrock1`/`tinrock2`).
 ```bash
   bun wiki/loc-locate.ts tin
   bun wiki/loc-locate.ts "copper" --area varrock
   bun wiki/loc-locate.ts rock --near 3222,3222 --radius 300
 ```

## Dialog-choice extractor
- Prints the exact `~p_choice` strings an NPC script offers, with trigger values and the label each choice jumps to — check it before clicking dialog options (`sdk.clickDialogByText` / `navigateDialog`).
 ```bash
   bun wiki/dialog-choices.ts gujuo                  # by NPC config name
   bun wiki/dialog-choices.ts jerico.rs2 --labels    # direct script path
   bun wiki/dialog-choices.ts "shop keeper" --json   # fuzzy search, machine-readable
 ```

## SDK API Reference

For the complete method reference, exact async signatures, parameter defaults, and return types, see `sdk/API.md` (auto-generated from source).

- `bot.*`: High-level actions that attempt to observe method-specific evidence (`chopTree`, `walkTo`, `attack`, etc.). Always check the result when a method returns one.
- `sdk.*`: State queries and low-level browser-client dispatches. A successful `send*` result does **not** prove the game server applied the effect.

### `bot.*` Quick Reference
*All actions auto-call `dismissBlockingUI()`. Optional arguments are marked with `?`.*

- **Movement & World:** `walkTo(x, z, tol?)` (pathfinds, opens doors), `openDoor(target?)`, `pickupItem(target)`
- **NPCs & Combat:** `talkTo(target)`, `interactNpc(target, opt?)` (`'trade'`, `'fish'`), `attack(target)`, `castSpell(target, spell)`, `pickpocketNpc(target)` (detects XP vs. stun)
- **Objects & Skills:** `interactLoc(target, opt?)` (`'mine'`, `'smelt'`), `chopTree(target?)`, `burnLogs(target?)`, `fletchLogs(product?)`, `craftLeather(product?)`, `smithAtAnvil(product)`
- **Items & Gear:** `equipItem(target)`, `unequipItem(target)`, `eatFood(target)` (returns HP gained), `useItemOnLoc(item, loc)`, `useItemOnNpc(item, npc)`
- **Bank & Shop:** `openBank()`, `depositItem(target, amt?)`, `withdrawItem(slot, amt?)`, `openShop(target?)`, `buyFromShop(target, amt?)`, `sellToShop(target, amt?)`
- **UI & Dialog:** `closeInterface()`, `closeShop()`, `closeBank()`, `dismissBlockingUI()`, `navigateDialog(choices)`, `skipTutorial()`

### `sdk.*` Quick Reference (Direct Calls)
- **State & Queries:** `getState()`, `getSkill(name)`, `getSkillXp(name)`, `getInventory()`, `findInventoryItem(pat)`, `findNearbyNpc(pat)`, `findNearbyLoc(pat)`, `findNearbyPlayer(pat)`, `getNearbyPlayers()`, `findGroundItem(pat)`, `scanNearbyLocs(radius?)` (async, `await` it)
- **UI & Dialog:** `getDialog()`, `clickDialogByText(pat)` (prefer), `sendClickDialog(opt)` (by `index`), `sendClickComponent(id)`, `sendCloseModal()`, `sendCloseShop()`
- **Inventory:** `sendDropItem(slot)`, `sendUseItem(slot)` (bury, etc.), `sendUseItemOnItem(src, dst)`
- **Chat & Timing:** `say(text)` (auto-chunks), `dm(name, text)` (auto-chunks), `getChat(opts?)` (chat history, 500-deep), `getNewChat(opts?)` (unseen only), `waitForChat({from, matching, timeout})`, `waitForCondition(pred)`, `waitForTicks(n)`

---

## UI, Modals & Dialogs

- **Modals hide inventory:** Open shops/banks replace the inventory tab, causing the server to silently reject inventory packets (`component not visible`). Always close them first via `bot.closeInterface()`, `bot.closeShop()`, or `sdk.sendCloseModal()`. Never click the UI's "Close Window" component ID.
- **Dialog option order:** Skill dialogs (fletching, crafting) emit 4 buttons per product (`Make X`, `Make 10`, `Make 5`, `Product Name`). Never assume index order—use `sdk.clickDialogByText(/arrow shaft/i)` or `bot.fletchLogs('arrow shaft')`.
- **Level-up dialogs:** All `bot.*` methods auto-call `dismissBlockingUI()`. Only call it manually (or check `sdk.getState()?.dialog.isOpen`) when looping raw `sdk.*` calls.

---

## Error Handling & Troubleshooting

- **Check `bot.*` results:**
  ```typescript
  const res = await bot.chopTree();
  if (!res.success) { /* handle res.message */ }
  ```
- **Script stalls:** Check `state.dialog.isOpen` (level-ups block all actions).
- **Wrong target:** Anchor regexes (`/^tree$/i`, not `/tree/i` which matches `"tree stump"`).
- **Silent failures (`send*`):** `send*` returning success only means bytes were written, not that the action ran:
  - **Client `cant_reach`:** The client pathfinds before sending and drops unreachable ops with no server message. Check `target.reachable` or pass `{reachable: true}` to `find*` (returns `null` if unreachable).
  - **Server `UNSET_MAP_FLAG`:** Refused ops (mid-action, stunned, gone target, bad option) or blocking modals fail silently. Check `state.opFeedback.opRejectedCount` around sends, and gate loops on observed state changes rather than timers.
