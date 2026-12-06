#!/usr/bin/env node
// report.mjs
//
// Final stage of shortlist mode: turn Pass B's selections into the markdown
// report a human reviews and copies into the sheet. This tool never writes to
// the sheet. See .temp/shortlist-mode-spec-v3.md sections 5 and 6.
//
// Usage:
//   node .claude/skills/shortlist-mode/report.mjs --plan <plan.json> --selections <selections.json> [--floor 75] [--force]
//
// selections.json (written by whoever scored the gated jobs):
//   { "candidates": [ { "id": "...", "windowReached": 12|24,
//       "jobs": [ { "poolId": "...", "score": 82, "essentialsMet": true, "optionalCoverage": 0.7 } ],
//       "nearMisses": [ { "poolId": "...", "score": 68, "why": "..." } ] } ] }
//
// The bar is enforced here, not trusted: a job is listed only if its score is at
// least the floor AND every essential requirement is met, at most 3 per
// candidate, ranked by score with optional coverage as the tiebreak. Never
// padded: 0, 1, 2 or 3. Listed links are added to the candidate's seen cache so
// a later day never repeats them. A candidate that already has a result for this
// run date is read back, not rescored, unless --force.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { normalizeUrl } from './pool.mjs';

const CAP = 3;

function parseArgs(argv) {
    const a = { plan: null, selections: null, floor: 75, force: false };
    for (let i = 0; i < argv.length; i += 1) {
        const x = argv[i];
        if (x === '--plan') a.plan = argv[++i];
        else if (x === '--selections') a.selections = argv[++i];
        else if (x === '--floor') a.floor = Number(argv[++i]);
        else if (x === '--force') a.force = true;
    }
    return a;
}

const cell = (s) => String(s ?? '').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();

// Pure: applies the bar to one candidate's selection. Returns the listed jobs
// and the selections that were rejected, each with a reason.
export function applyBar(selection, gated, floor) {
    const byId = new Map((gated?.window24 || []).map((j) => [j.poolId, j]));
    const listed = []; const rejected = [];
    for (const s of selection?.jobs || []) {
        const job = byId.get(s.poolId);
        if (!job) rejected.push({ ...s, reason: 'not in this candidate\'s gated list' });
        else if (!(s.score >= floor)) rejected.push({ ...s, reason: `score ${s.score} below floor ${floor}` });
        else if (s.essentialsMet !== true) rejected.push({ ...s, reason: 'an essential requirement is not met' });
        else if (listed.some((l) => l.job.poolId === s.poolId)) rejected.push({ ...s, reason: 'duplicate' });
        else listed.push({ ...s, job });
    }
    listed.sort((x, y) => y.score - x.score || (y.optionalCoverage ?? 0) - (x.optionalCoverage ?? 0));
    for (const extra of listed.splice(CAP)) rejected.push({ poolId: extra.poolId, score: extra.score, reason: `beyond the top ${CAP}` });
    return { listed, rejected };
}

function main() {
    const a = parseArgs(process.argv.slice(2));
    if (!a.plan || !a.selections) { console.error('Usage: node report.mjs --plan <plan.json> --selections <selections.json> [--floor 75] [--force]'); process.exitCode = 1; return; }
    const plan = JSON.parse(readFileSync(a.plan, 'utf8'));
    const selections = JSON.parse(readFileSync(a.selections, 'utf8'));
    const runDir = dirname(a.plan);
    const seenDir = join(runDir, '..', 'seen');
    const resultsDir = join(runDir, 'results');
    mkdirSync(seenDir, { recursive: true });
    mkdirSync(resultsDir, { recursive: true });

    const lines = [`# Shortlist report ${plan.today}`, ''];
    const runLog = [];
    for (const c of plan.candidates) {
        const resultFile = join(resultsDir, `${c.id}.json`);
        const sel = (selections.candidates || []).find((x) => x.id === c.id);
        let result;
        if (existsSync(resultFile) && !a.force) {
            result = JSON.parse(readFileSync(resultFile, 'utf8'));
            result.readBack = true;
        } else if (sel) {
            const gatedFile = join(runDir, 'gated', `${c.id}.json`);
            const gated = existsSync(gatedFile) ? JSON.parse(readFileSync(gatedFile, 'utf8')) : null;
            const { listed, rejected } = applyBar(sel, gated, a.floor);
            result = {
                id: c.id,
                windowReached: sel.windowReached ?? null,
                jobs: listed.map((l) => ({ poolId: l.poolId, company: l.job.company, title: l.job.title, url: l.job.url, score: l.score, optionalCoverage: l.optionalCoverage ?? null, postedAt: l.job.postedAt, dateConfidence: l.job.dateConfidence, forcedAts: l.job.forcedAts })),
                nearMisses: sel.nearMisses || [],
                rejectedSelections: rejected,
            };
            writeFileSync(resultFile, JSON.stringify(result, null, 2));
            const seenFile = join(seenDir, `${c.id}.json`);
            const seen = new Set(existsSync(seenFile) ? JSON.parse(readFileSync(seenFile, 'utf8')) : []);
            for (const j of result.jobs) { seen.add(normalizeUrl(j.url)); seen.add(`${j.company}|${j.title}`.toLowerCase()); }
            writeFileSync(seenFile, JSON.stringify([...seen], null, 2));
        } else {
            lines.push(`## ${c.name} (${c.id})`, '', 'Not scored: no selection was provided for this candidate.', '');
            runLog.push({ id: c.id, status: 'not scored' });
            continue;
        }
        lines.push(`## ${c.name} (${c.id})`, '');
        if (c.summaryOnly) lines.push('_Scored on the summary stack only, so the evidence is weaker than for a candidate with role-level detail._', '');
        if (result.jobs.length) {
            lines.push('| Company | Role | Link |', '|---|---|---|');
            for (const j of result.jobs) lines.push(`| ${cell(j.company)} | ${cell(j.title)} | ${j.url} |`);
        } else lines.push('No matches.');
        lines.push('');
        runLog.push({ id: c.id, status: result.readBack ? 'read back' : 'scored', returned: result.jobs.length, windowReached: result.windowReached, nearMisses: result.nearMisses.length, rejectedSelections: result.rejectedSelections.length, families: c.families, notes: c.notes });
    }
    if (plan.skipped?.length) {
        lines.push('## Skipped', '');
        for (const s of plan.skipped) lines.push(`- ${s.id}: ${s.reason}`);
        lines.push('');
        for (const s of plan.skipped) runLog.push({ id: s.id, status: 'skipped', reason: s.reason });
    }
    writeFileSync(join(runDir, 'report.md'), lines.join('\n'));
    writeFileSync(join(runDir, 'run-log.json'), JSON.stringify(runLog, null, 2));
    console.log(lines.join('\n'));
    console.log(`\nWrote ${join(runDir, 'report.md')} and run-log.json`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
