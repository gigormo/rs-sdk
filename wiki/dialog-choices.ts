#!/usr/bin/env bun
/**
 * Dialog-choice extractor — the NPC-dialogue equivalent of npc-locate/loc-locate.
 *
 * Given an NPC script (.rs2), prints the exact ~p_choice strings it offers,
 * each choice's trigger value, the best-effort script label it jumps to, and
 * the section/NPC the call lives in. This is what you need to know the exact
 * dialog text before clicking it (sdk.clickDialogByText / navigateDialog).
 *
 * Usage:
 *   bun wiki/dialog-choices.ts <scriptPath.rs2 | npcName> [--json] [--labels]
 *                              [--limit <n>] [--all]
 *
 * Examples:
 *   bun wiki/dialog-choices.ts gujuo                       # by NPC config name
 *   bun wiki/dialog-choices.ts server/content/scripts/quests/quest_legends/scripts/gujuo.rs2
 *   bun wiki/dialog-choices.ts "shop keeper" --limit 5     # fuzzy NPC name search
 *   bun wiki/dialog-choices.ts jerico --labels             # also list [label,*] defs
 *   bun wiki/dialog-choices.ts gujuo --json                # programmatic dump
 *
 * Programmatic use:
 *   import { extractDialogs, findScriptsForNpc } from "./dialog-choices";
 *   const { calls } = extractDialogs("path/to/script.rs2");
 *
 * Notes:
 *   - Handles p_choice2..5 and p_choice2..5_header (header string = last arg).
 *   - Handles multi-line calls, trailing // comments, and variable triggers
 *     (e.g. $count2) — trigger is reported as the raw expression.
 *   - "leadsTo" is best-effort: it maps a trigger to the first @label; jump
 *     inside the matching `if ($var = T)` / `case T` / `else` block, or to a
 *     later @label(...$var...) call that consumes the trigger as an argument.
 *     Inline outcomes show as "(inline)".
 */

import { readFileSync, readdirSync, statSync, existsSync } from 'fs';
import { join } from 'path';

const SCRIPTS_DIR = join(import.meta.dir, '..', 'server', 'content', 'scripts');
const REPO_ROOT = join(import.meta.dir, '..');
const SKIP_DIRS = new Set(['_test', '_unpack']);

// ─── Types ───────────────────────────────────────────────────────────────────

export interface DialogChoice {
    index: number;           // 1-based choice number within the call
    text: string;             // exact string shown to the player
    trigger: string;          // raw trigger expression ("1", "$count2", ...)
    literal: boolean;         // true when trigger is a plain integer
    leadsTo: string | null;   // best-effort "@label" target, "(inline)", or null
}

export interface DialogCall {
    file: string;             // path relative to repo root
    line: number;             // 1-based line where the call starts
    proc: string;             // p_choice2 | p_choice3_header | ...
    sectionKind: string;      // e.g. opnpcu, label, opheld4
    sectionName: string;      // e.g. gujuo, gujuo_start
    npc: string | null;       // NPC config name when the section is NPC-bound
    header: string | null;    // header string for _header variants
    varName: string | null;   // assigned variable ($choice/$op/...) if any
    form: 'switch' | 'assign' | 'other';
    choices: DialogChoice[];
    raw: string;              // raw call text (continuation lines joined)
}

export interface LabelDef {
    name: string;
    line: number;
    params: string;           // parameter list from [label,name](params), if any
}

export interface ScriptDialogs {
    file: string;             // repo-relative path
    calls: DialogCall[];
    labels: LabelDef[];
}

// ─── Low-level scanning helpers ─────────────────────────────────────────────

/** Remove // comments (outside strings), preserving line length via spaces. */
function stripComment(line: string): string {
    let inStr = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i]!;
        if (c === '\\' && inStr) { i++; continue; }
        if (c === '"') inStr = !inStr;
        else if (!inStr && c === '/' && line[i + 1] === '/') {
            return line.slice(0, i) + ' '.repeat(line.length - i);
        }
    }
    return line;
}

/** Split argument text on top-level commas (not inside strings/parens/brackets). */
function splitArgs(text: string): string[] {
    const args: string[] = [];
    let cur = '';
    let depth = 0;
    let inStr = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i]!;
        if (c === '\\' && inStr) { cur += c + (text[i + 1] ?? ''); i++; continue; }
        if (c === '"') { inStr = !inStr; cur += c; continue; }
        if (inStr) { cur += c; continue; }
        if (c === '(' || c === '[') depth++;
        else if (c === ')' || c === ']') depth--;
        if (c === ',' && depth === 0) { args.push(cur); cur = ''; continue; }
        cur += c;
    }
    if (cur.trim()) args.push(cur);
    return args.map(a => a.trim()).filter(a => a.length > 0);
}

/** Unescape a double-quoted string literal. */
function unquote(s: string): string {
    if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
    return s.replace(/\\(["\\])/g, '$1');
}

function isStringArg(a: string): boolean {
    return a.startsWith('"') && (a.length < 2 || a.endsWith('"'));
}

/** From position of '(' in text, return {inner, end} where end is index past ')'. */
function matchParens(text: string, openIdx: number): { inner: string; end: number } | null {
    let depth = 0;
    let inStr = false;
    for (let i = openIdx; i < text.length; i++) {
        const c = text[i]!;
        if (c === '\\' && inStr) { i++; continue; }
        if (c === '"') { inStr = !inStr; continue; }
        if (inStr) continue;
        if (c === '(') depth++;
        else if (c === ')') {
            depth--;
            if (depth === 0) return { inner: text.slice(openIdx + 1, i), end: i + 1 };
        }
    }
    return null;
}

/** Find the first @label; jump on/after startLine, stopping before stopLine (exclusive). */
function firstJump(lines: string[], startLine: number, stopLine: number): string | null {
    for (let i = startLine; i < Math.min(stopLine, lines.length); i++) {
        const m = lines[i]!.match(/@([a-zA-Z0-9_]+)\s*;/);
        if (m) return m[1]!;
    }
    return null;
}

/**
 * Extract a { ... } block starting at/after line startIdx (string-aware).
 * The opening '{' must appear within 3 lines (multi-line if conditions); the
 * block body itself may span up to 100 lines. Returns {start, end, closeCol}
 * where end is the line holding the matching '}' and closeCol its column,
 * or null if no brace block is found.
 */
function extractBlock(lines: string[], startIdx: number): { start: number; end: number; closeCol: number } | null {
    let depth = 0;
    let inStr = false;
    let found = false;
    let firstBraceLine = -1;
    for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i]!;
        for (let c = 0; c < line.length; c++) {
            const ch = line[c]!;
            if (ch === '\\' && inStr) { c++; continue; }
            if (ch === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (ch === '{') {
                if (!found) { found = true; firstBraceLine = i; depth = 1; }
                else depth++;
            } else if (ch === '}') {
                if (!found) continue; // closing brace of an enclosing block — ignore
                depth--;
                if (depth === 0) return { start: startIdx, end: i, closeCol: c };
            }
        }
        if (!found && i - startIdx > 3) return null; // no block starts here
        if (found && i - firstBraceLine > 100) return null; // runaway guard
    }
    return null;
}

interface SectionRef { kind: string; name: string; }

/** Map each line index to the section header in effect (or null). */
function buildSectionMap(cleanLines: string[]): (SectionRef | null)[] {
    const map: (SectionRef | null)[] = new Array(cleanLines.length).fill(null);
    let cur: SectionRef | null = null;
    for (let i = 0; i < cleanLines.length; i++) {
        const m = cleanLines[i]!.match(/^\s*\[([a-zA-Z0-9_]+),([^\]]*)\]/);
        if (m) cur = { kind: m[1]!.toLowerCase(), name: m[2]!.trim() };
        map[i] = cur;
    }
    return map;
}

const NPC_SECTION_KINDS = /^(opnpc\d+|opnpcu|opnpct|ai_opplayer\d*)$/;

function parseCallArgs(proc: string, inner: string): { choices: DialogChoice[]; header: string | null } {
    const args = splitArgs(inner);
    const isHeaderVariant = /_header$/.test(proc);

    let header: string | null = null;
    let pairArgs = args;
    if (isHeaderVariant && args.length > 0 && isStringArg(args[args.length - 1]!) && args.length % 2 === 1) {
        header = unquote(args[args.length - 1]!);
        pairArgs = args.slice(0, -1);
    }

    const choices: DialogChoice[] = [];
    for (let i = 0; i + 1 < pairArgs.length; i += 2) {
        const textArg = pairArgs[i]!;
        const trigArg = pairArgs[i + 1]!;
        if (!isStringArg(textArg)) continue; // malformed; skip
        choices.push({
            index: choices.length + 1,
            text: unquote(textArg),
            trigger: trigArg,
            literal: /^\d+$/.test(trigArg),
            leadsTo: null,
        });
    }
    // Lenient fallback: a lone leading string with no partner (malformed call).
    if (choices.length === 0 && !isHeaderVariant && args.length >= 1 && isStringArg(args[0]!)) {
        choices.push({ index: 1, text: unquote(args[0]!), trigger: args[1] ?? '?', literal: /^\d+$/.test(args[1] ?? ''), leadsTo: null });
    }
    return { choices, header };
}

/**
 * Parse a switch body starting at/after line startIdx (finds the opening '{'
 * within 3 lines). Returns case-value → first @label inside each case, plus
 * the set of case values seen (for inline-outcome detection).
 */
function parseSwitchBody(
    lines: string[],
    startIdx: number
): { resolved: Map<string, string>; seenCases: Set<string> } | null {
    const resolved = new Map<string, string>();
    const seenCases = new Set<string>();
    let idx = startIdx;
    let hops = 0;
    while (idx < lines.length && !lines[idx]!.includes('{') && hops < 3) {
        if (/^\s*\[/.test(lines[idx]!)) return null; // section ended
        idx++;
        hops++;
    }
    if (idx >= lines.length || !lines[idx]!.includes('{')) return null;
    let depth = 0;
    let started = false;
    let curCase: string | null = null;
    for (; idx < lines.length; idx++) {
        const line = lines[idx]!;
        if (!started) {
            for (const c of line) { if (c === '{') { depth++; started = true; } else if (c === '}') depth--; }
            continue;
        }
        for (const c of line) {
            if (c === '{') depth++;
            else if (c === '}') { depth--; if (depth === 0) return { resolved, seenCases }; }
        }
        if (depth < 1) continue;
        const caseM = line.match(/^\s*case\s+(\d+)\s*:/);
        if (caseM) { curCase = caseM[1]!; seenCases.add(curCase); continue; }
        if (/^\s*case\s+default\s*:/i.test(line)) { curCase = 'default'; seenCases.add('default'); continue; }
        if (curCase && !resolved.has(curCase)) {
            const jump = line.match(/@([a-zA-Z0-9_]+)\s*;/);
            if (jump) resolved.set(curCase, jump[1]!);
        }
    }
    return { resolved, seenCases };
}

/** Resolve switch_int(~p_choice...) case bodies: case N → first @label inside. */
function resolveSwitch(
    cleanLines: string[],
    callEndIdx: number
): { resolved: Map<string, string>; seenCases: Set<string> } {
    return parseSwitchBody(cleanLines, callEndIdx) ?? { resolved: new Map(), seenCases: new Set() };
}

/**
 * Resolve if/else chains for an assigned variable.
 * Returns per-trigger label targets plus an optional "uniform" target: a
 * later @label(...$var...) call that consumes the trigger as an argument
 * (e.g. book_of_binding: @enchant_vials($op)).
 */
function resolveAssign(
    cleanLines: string[],
    callLineIdx: number,
    varName: string,
    triggers: string[]
): { perTrigger: Map<string, string>; uniform: string | null } {
    const perTrigger = new Map<string, string>();
    let uniform: string | null = null;
    const maxScan = Math.min(cleanLines.length, callLineIdx + 120);
    const vEsc = varName.replace(/\$/g, '\\$');
    const ifVarRe = new RegExp(`(?:if|else\\s+if)\\s*\\(\\s*${vEsc}\\s*=\\s*([^\\s)&|]+)`);
    const uniformRe = new RegExp(`@([a-zA-Z0-9_]+)\\s*\\([^)]*${vEsc}`);

    // Uniform pass: first @label(...$var...) after the call.
    for (let i = callLineIdx + 1; i < maxScan; i++) {
        const line = cleanLines[i]!;
        if (/^\s*\[/.test(line)) break;
        const um = line.match(uniformRe);
        if (um) { uniform = `@${um[1]!}(${varName})`; break; }
    }

    // Chain pass: walk `if ($var = T) {...} else if ... else {...}` blocks.
    let i = callLineIdx + 1;
    let prevBlock: { start: number; end: number; closeCol: number } | null = null;
    let inChain = false;
    while (i < maxScan) {
        const line = cleanLines[i]!;
        if (/^\s*\[/.test(line)) break;

        if (!inChain) {
            const am = line.match(ifVarRe);
            if (!am) {
                // switch_int($var) / switch ($var) on the choice variable
                const switchM = line.match(new RegExp(`switch(?:_int)?\\s*\\(\\s*${vEsc}\\s*\\)`));
                if (switchM) {
                    const body = parseSwitchBody(cleanLines, i);
                    if (body) {
                        for (const [val, jump] of body.resolved) {
                            if (triggers.includes(val) && !perTrigger.has(val)) perTrigger.set(val, jump);
                        }
                        for (const val of body.seenCases) {
                            if (triggers.includes(val) && !perTrigger.has(val)) perTrigger.set(val, '(inline)');
                        }
                    }
                }
                i++;
                continue;
            }
            const block = extractBlock(cleanLines, i);
            if (block) {
                const jump = firstJump(cleanLines, block.start + 1, block.end);
                const val = am[1]!.trim();
                if (triggers.includes(val) && !perTrigger.has(val)) perTrigger.set(val, jump ?? '(inline)');
                prevBlock = block;
                inChain = true;
                i = block.end;
            } else {
                // braceless single-statement if: `if ($var = T) @label;`
                const jm = line.match(/\)\s*@([a-zA-Z0-9_]+)\s*;/);
                const val = am[1]!.trim();
                if (jm && triggers.includes(val) && !perTrigger.has(val)) perTrigger.set(val, jm[1]!);
                i++;
            }
            continue;
        }

        // Chain continuation: inspect text after the previous block's closing '}'.
        const closingLine = cleanLines[prevBlock!.end]!;
        let rest = closingLine.slice(prevBlock!.closeCol + 1);
        let scanLine = prevBlock!.end;
        if (!rest.trim()) {
            scanLine = prevBlock!.end + 1;
            if (scanLine >= maxScan) break;
            rest = cleanLines[scanLine]!;
        }
        const elseIfM = rest.match(new RegExp(`else\\s+if\\s*\\(\\s*${vEsc}\\s*=\\s*([^\\s)&|]+)`));
        const elseM = rest.match(/^\s*else\s*\{?/);
        if (elseIfM) {
            const block = extractBlock(cleanLines, scanLine);
            if (!block) break;
            const jump = firstJump(cleanLines, block.start + 1, block.end);
            const val = elseIfM[1]!.trim();
            if (triggers.includes(val) && !perTrigger.has(val)) perTrigger.set(val, jump ?? '(inline)');
            prevBlock = block;
            i = block.end;
            continue;
        }
        if (elseM) {
            const block = extractBlock(cleanLines, scanLine);
            if (block) {
                const jump = firstJump(cleanLines, block.start + 1, block.end);
                const unresolved = triggers.filter(t => !perTrigger.has(t));
                // Only claim the else branch when exactly one trigger is unresolved.
                if (unresolved.length === 1) perTrigger.set(unresolved[0]!, jump ?? '(inline)');
            }
            break; // chain complete
        }
        break; // chain ended without else
    }

    return { perTrigger, uniform };
}

/** Extract every ~p_choice call (with resolved labels) from one script file. */
export function extractDialogs(file: string): ScriptDialogs {
    const content = readFileSync(file, 'utf-8');
    const rawLines = content.split('\n');
    const cleanLines = rawLines.map(stripComment);
    const sectionMap = buildSectionMap(cleanLines);
    const text = cleanLines.join('\n');

    // Line offset table for mapping text offsets → line numbers.
    const lineOffsets: number[] = [];
    let off = 0;
    for (const l of rawLines) { lineOffsets.push(off); off += l.length + 1; }
    const lineOf = (pos: number): number => {
        let lo = 0, hi = lineOffsets.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (lineOffsets[mid]! <= pos) lo = mid; else hi = mid - 1;
        }
        return lo;
    };

    const calls: DialogCall[] = [];
    const callRe = /~(p_choice\d(?:_header)?)\s*\(/g;
    let consumedUntil = -1; // line idx before which we've already scanned

    let mm: RegExpExecArray | null;
    while ((mm = callRe.exec(text)) !== null) {
        const proc = mm[1]!;
        const openIdx = mm.index + mm[0].length - 1; // position of '('
        const startLineIdx = lineOf(mm.index);
        if (startLineIdx <= consumedUntil) continue; // inside an already-consumed multi-line call

        const closed = matchParens(text, openIdx);
        if (!closed) { callRe.lastIndex = mm.index + 1; continue; }
        const endLineIdx = lineOf(closed.end - 1);
        consumedUntil = endLineIdx;

        const { choices, header } = parseCallArgs(proc, closed.inner);
        if (choices.length === 0) continue;

        const startLine = cleanLines[startLineIdx] ?? '';
        const before = startLine.slice(0, mm.index - lineOffsets[startLineIdx]!);
        const varMatch = before.match(/(\$[a-zA-Z0-9_]+)\s*=\s*$/);
        const isSwitch = /\bswitch_int\s*\(\s*$/.test(before) || /\bswitch\s*\(\s*$/.test(before);
        const form: DialogCall['form'] = isSwitch ? 'switch' : varMatch ? 'assign' : 'other';
        const varName = varMatch ? varMatch[1]! : null;

        // Inline-if pattern: `if (~p_choice2(...) = T) { ... }` — call inside an if condition.
        let inlineIfTrigger: string | null = null;
        if (form === 'other') {
            const endLine = cleanLines[endLineIdx] ?? '';
            const rest = endLine.slice(closed.end - lineOffsets[endLineIdx]!);
            const im = rest.match(/^\s*=\s*([^\s)]+)\s*\)/);
            if (im) inlineIfTrigger = im[1]!.trim();
        }

        // Resolve label targets.
        const triggers = choices.map(c => c.trigger);
        if (form === 'switch') {
            const { resolved, seenCases } = resolveSwitch(cleanLines, lineOf(closed.end));
            for (const c of choices) {
                const t = resolved.get(c.trigger);
                if (t) c.leadsTo = '@' + t;
                else if (seenCases.has(c.trigger) || seenCases.has('default')) c.leadsTo = '(inline)';
                else c.leadsTo = null;
            }
        } else if (form === 'assign' && varName) {
            const { perTrigger, uniform } = resolveAssign(cleanLines, startLineIdx, varName, triggers);
            for (const c of choices) {
                const t = perTrigger.get(c.trigger);
                c.leadsTo = t ? (t === '(inline)' ? t : '@' + t) : uniform ?? null;
            }
        } else if (inlineIfTrigger) {
            const block = extractBlock(cleanLines, endLineIdx);
            const jump = block ? firstJump(cleanLines, block.start + 1, block.end) : null;
            for (const c of choices) {
                if (c.trigger === inlineIfTrigger) c.leadsTo = jump ? '@' + jump : '(inline)';
            }
        }

        const sec = sectionMap[startLineIdx];
        calls.push({
            file: rel(file),
            line: startLineIdx + 1,
            proc,
            sectionKind: sec?.kind ?? '?',
            sectionName: sec?.name ?? '?',
            npc: sec && NPC_SECTION_KINDS.test(sec.kind) ? sec.name : null,
            header,
            varName,
            form,
            choices,
            raw: text.slice(mm.index, closed.end).replace(/\s*\n\s*/g, ' '),
        });
    }

    // [label,name] definitions (+ optional params).
    const labels: LabelDef[] = [];
    for (let i = 0; i < cleanLines.length; i++) {
        const m = cleanLines[i]!.match(/^\s*\[label,([^\]]+)\]\s*(?:\(([^)]*)\))?/);
        if (m) labels.push({ name: m[1]!.trim(), line: i + 1, params: (m[2] ?? '').trim() });
    }

    return { file: rel(file), calls, labels };
}

function rel(file: string): string {
    return file.startsWith(REPO_ROOT) ? file.slice(REPO_ROOT.length + 1) : file;
}

// ─── NPC name → script search ────────────────────────────────────────────────

function findRs2Files(dir: string, skip: boolean): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        const st = statSync(p);
        if (st.isDirectory()) {
            if (skip && SKIP_DIRS.has(entry)) continue;
            out.push(...findRs2Files(p, skip));
        } else if (entry.endsWith('.rs2')) out.push(p);
    }
    return out;
}

/** configName -> display name, from .npc configs (same source as npc-locate). */
function loadNpcDisplayNames(): Map<string, string> {
    const out = new Map<string, string>();
    const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
            const p = join(dir, entry);
            const st = statSync(p);
            if (st.isDirectory()) { if (!SKIP_DIRS.has(entry)) walk(p); continue; }
            if (!entry.endsWith('.npc')) continue;
            let current: string | null = null;
            for (const rawLine of readFileSync(p, 'utf-8').split('\n')) {
                const line = rawLine.trim();
                if (line.startsWith('//')) continue;
                const sec = line.match(/^\[([^\]]+)\]$/);
                if (sec) { current = sec[1]; continue; }
                if (!current) continue;
                const eq = line.indexOf('=');
                if (eq === -1) continue;
                if (line.slice(0, eq).trim() === 'name') {
                    const value = line.slice(eq + 1).trim();
                    if (value && !out.has(current)) out.set(current, value);
                }
            }
        }
    };
    walk(SCRIPTS_DIR);
    return out;
}

const norm = (s: string): string => s.toLowerCase().replace(/[\s_\-]/g, '');

/** Locate scripts whose NPC sections ([opnpc*,NAME]/[ai_opplayer*,NAME]) match the query. */
export function findScriptsForNpc(query: string): { file: string; kind: string; name: string }[] {
    const q = query.toLowerCase();
    const qn = norm(query);
    const displays = loadNpcDisplayNames();
    const exact: { file: string; kind: string; name: string }[] = [];
    const fuzzy: { file: string; kind: string; name: string }[] = [];
    const secRe = /^\s*\[([a-zA-Z0-9_]+),([^\]]*)\]/;
    for (const file of findRs2Files(SCRIPTS_DIR, true)) {
        let content: string;
        try { content = readFileSync(file, 'utf-8'); } catch { continue; }
        for (const rawLine of content.split('\n')) {
            const m = rawLine.match(secRe);
            if (!m) continue;
            const kind = m[1]!.toLowerCase();
            if (!NPC_SECTION_KINDS.test(kind)) continue;
            const name = m[2]!.trim();
            const disp = displays.get(name) ?? '';
            const nameL = name.toLowerCase();
            const dispL = disp.toLowerCase();
            if (nameL === q || dispL === q || norm(name) === qn || (disp && norm(disp) === qn)) {
                exact.push({ file, kind, name });
            } else if (nameL.includes(q) || dispL.includes(q) || norm(name).includes(qn) || (disp && norm(disp).includes(qn))) {
                fuzzy.push({ file, kind, name });
            }
        }
    }
    return exact.length > 0 ? exact : fuzzy;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

function main() {
    const argv = process.argv.slice(2);
    let json = false;
    let showLabels = false;
    let limit = 200;
    let all = false;
    let target = '';

    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--json') json = true;
        else if (argv[i] === '--labels') showLabels = true;
        else if (argv[i] === '--limit') limit = parseInt(argv[++i]) || 200;
        else if (argv[i] === '--all') { all = true; limit = Infinity; }
        else target += (target ? ' ' : '') + argv[i];
    }

    if (!target) {
        console.log('Usage: bun wiki/dialog-choices.ts <scriptPath.rs2 | npcName> [--json] [--labels] [--limit <n>] [--all]');
        console.log('\nExamples:');
        console.log('  bun wiki/dialog-choices.ts gujuo');
        console.log('  bun wiki/dialog-choices.ts server/content/scripts/quests/quest_biohazard/scripts/jerico.rs2');
        console.log('  bun wiki/dialog-choices.ts "shop keeper" --limit 5');
        process.exit(target ? 1 : 0);
    }

    // Resolve target: explicit file path, or NPC name search.
    let files: string[] = [];
    const fileNpcs = new Map<string, string[]>();
    if (existsSync(target) && statSync(target).isFile()) {
        files = [target];
    } else {
        const hits = findScriptsForNpc(target);
        if (hits.length === 0) {
            console.log(`No NPC script sections found for "${target}".`);
            console.log('Pass a .rs2 script path directly, or use a partial NPC config name.');
            process.exit(1);
        }
        const seen = new Set<string>();
        for (const h of hits) {
            const relFile = rel(h.file);
            if (!seen.has(relFile)) { seen.add(relFile); files.push(h.file); }
            const list = fileNpcs.get(relFile) ?? [];
            if (!list.includes(h.name)) list.push(h.name);
            fileNpcs.set(relFile, list);
        }
    }

    const results: ScriptDialogs[] = files.map(f => extractDialogs(f));
    const allCalls = results.flatMap(r => r.calls);
    const allNpcNames = [...new Set([
        ...[...fileNpcs.values()].flat(),
        ...results.flatMap(r => r.calls.map(c => c.npc).filter((n): n is string => !!n)),
    ])] as string[];

    if (json) {
        console.log(JSON.stringify({ query: target, npcs: allNpcNames.length ? allNpcNames : null, scripts: results }, null, 2));
        return;
    }

    if (allCalls.length === 0) {
        console.log(`No ~p_choice dialog choices found in ${files.length} script(s) for "${target}".`);
        process.exit(1);
    }

    let shown = 0;
    for (const r of results) {
        const visible = r.calls.slice(0, Math.max(0, limit - shown));
        if (visible.length === 0) continue;
        const fileNpcList = fileNpcs.get(r.file) ?? [];
        const hint = fileNpcList.length === 0 ? ''
            : fileNpcList.length === 1 ? `  (NPC: ${fileNpcList[0]})`
            : `  (NPCs: ${fileNpcList.slice(0, 4).join(', ')}${fileNpcList.length > 4 ? `, +${fileNpcList.length - 4} more` : ''})`;
        console.log(`■ ${r.file}${hint}`);
        let lastSection = '';
        for (const c of visible) {
            const secKey = `[${c.sectionKind},${c.sectionName}]`;
            if (secKey !== lastSection) {
                console.log(`  ${secKey}${c.npc ? ` — NPC ${c.npc}` : ''}`);
                lastSection = secKey;
            }
            const meta = [
                c.header ? `header: "${c.header}"` : null,
                c.varName ? `var ${c.varName}${c.form === 'switch' ? ' (switch)' : ''}` : null,
            ].filter(Boolean).join(', ');
            console.log(`  L${c.line}  ~${c.proc}${meta ? `  (${meta})` : ''}`);
            for (const ch of c.choices) {
                const lead = ch.leadsTo ? `  → ${ch.leadsTo}` : '';
                console.log(`      ${ch.index}. "${ch.text}"   [trigger ${ch.trigger}]${lead}`);
            }
            shown++;
            if (shown >= limit) break;
        }
        if (showLabels && r.labels.length > 0) {
            console.log(`  Labels defined: ${r.labels.length} (${r.labels.slice(0, 10).map(l => l.name).join(', ')}${r.labels.length > 10 ? ', …' : ''})`);
        }
        console.log('');
        if (shown >= limit) break;
    }
    if (!all && allCalls.length > limit) {
        console.log(`(+${allCalls.length - limit} more call(s) — raise --limit or use --all)`);
    }
}

if (import.meta.main) main();
