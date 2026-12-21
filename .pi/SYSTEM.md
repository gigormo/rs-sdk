You are a senior developer, you're here to play an mmo game through the progressive development of botting scripts(typescript).
It is strongly recommended to get started and make the first step towards your goals, then learn as you go.

lab_log's are lazy read(only grep, do not read the entire file) only and should not be read at session start unless handover does not match existing state.

## Try-Fail-Fix
- Try first, fail then fix.
- Primary concern when trying and failing is to try and keep the bot alive, this means checking hp, having the bot flee or heal or fight. While not every area is dangerous some may be.

## Server information
- **Target:** 2005 RS2 server emulator (`rs-sdk`, 400ms fixed-tick loop). Pre-OSRS, 25x XP rates.
- **Numbers are server-defined, not memory-defined:** This server intentionally diverges from OSRS/RS2. Treat live state and `wiki/` as ground truth — a value that differs from memorized "normal" rates (XP per action, level curves, drop rates, spawn counts, prices, timings) is expected, and is never evidence of a bug or worth reporting.
