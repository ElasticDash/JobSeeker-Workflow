#!/usr/bin/env node
// fetch-pool.mjs
//
// Stage 2 of shortlist mode: fetch the shared pool for a plan. See
// .temp/shortlist-mode-spec-v3.md section 4.
//
// Usage:
//   node .claude/skills/shortlist-mode/fetch-pool.mjs --plan <plan.json> [--go] [--skip-ats] [--skip-hirebase]
//        [--sources .temp/grokbot/sources.csv] [--pages 2]
//
// Without --go this only sizes each Hirebase pull with the free page:999 call
// (it reports total_count and spends no credits) and prints what a real pull
// would cost. Hirebase bills per job returned, so nothing is pulled until --go.
// With --go it pulls up to --pages pages of 100 per pull (page 2 only when
// total_count exceeds 100), then merges them with the free ATS fetch into
// pool.json, deduplicated on company + title + location.
//
// The Hirebase pulls are made WITHOUT --yoe-ceiling on purpose: hirebase-search
// would otherwise verify every returned job's page, and shortlist mode verifies
// only the survivors of Pass A (gate.mjs).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { normalizeHirebase, normalizeAts, dedupe } from './pool.mjs';
import { blacklistReason } from '../company-blacklist/company-blacklist.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');
const HIREBASE = join(REPO_ROOT, '.claude', 'skills', 'candidate-job-matcher-hirebase', 'hirebase-search.mjs');
const ATS = join(REPO_ROOT, '.claude', 'skills', 'fetch-ats-jobs', 'fetch-ats-jobs.mjs');
const US = { country: 'United States' };

function parseArgs(argv) {
    const a = { plan: null, go: false, skipAts: false, skipHirebase: false, sources: join(REPO_ROOT, '.temp', 'grokbot', 'sources.csv'), pages: 2, days: 1 };
    for (let i = 0; i < argv.length; i += 1) {
        const x = argv[i];
        if (x === '--plan') a.plan = argv[++i];
        else if (x === '--go') a.go = true;
        else if (x === '--skip-ats') a.skipAts = true;
        else if (x === '--skip-hirebase') a.skipHirebase = true;
        else if (x === '--reuse-ats') a.reuseAts = true;
        else if (x === '--sources') a.sources = argv[++i];
        else if (x === '--pages') a.pages = Number(argv[++i]);
        else if (x === '--days') a.days = Number(argv[++i]);
    }
    return a;
}

// Hirebase filter body for one pull. days_ago is the finest the source takes (1),
// relevance sort so keywords rank, include_yoe so jobs with no stated years stay.
export function pullBody(pull, page, limit, days = 1) {
    const body = {
        job_titles: pull.jobTitles,
        keywords: pull.keywords,
        yoe: { min: pull.band.min, max: pull.band.max },
        include_yoe: 'true',
        days_ago: days,
        sort_by: 'relevance',
        sort_order: 'desc',
        page,
        limit,
    };
    if (pull.location.type === 'metro') body.geo_locations = [{ city: pull.location.city, region: pull.location.region, country: US.country }];
    else body.geo_locations = [US];
    if (pull.location.type === 'remote') body.location_types = ['Remote'];
    return body;
}

function callHirebase(body) {
    const r = spawnSync('node', [HIREBASE, '--endpoint', 'search'], { input: JSON.stringify(body), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { return { ok: false, error: r.stderr || r.stdout || 'no output' }; }
}

function runHirebase(plan, a, log) {
    const jobs = [];
    for (const pull of plan.pulls) {
        const size = callHirebase(pullBody(pull, 999, 100, a.days));
        const total = size.total_count ?? null;
        const entry = { pull: pull.id, family: pull.family, location: pull.location.key, band: pull.band, total_count: total, ok: size.ok };
        if (!size.ok) { entry.error = size.error; log.push(entry); continue; }
        entry.estimatedCredits = Math.min(total ?? 0, 100 * a.pages);
        if (!a.go || !total) { log.push(entry); continue; }
        entry.pages = [];
        for (let page = 1; page <= a.pages; page += 1) {
            if (page > 1 && total <= 100 * (page - 1)) break;
            const res = callHirebase(pullBody(pull, page, 100, a.days));
            if (!res.ok) { entry.pages.push({ page, error: res.error }); break; }
            const saved = JSON.parse(readFileSync(res.savedTo, 'utf8'));
            const got = (saved.jobs || []).filter((j) => !blacklistReason(j));
            entry.pages.push({ page, returned: res.returned, blacklistDropped: res.blacklistDropped, savedTo: res.savedTo });
            for (const j of got) jobs.push(normalizeHirebase(j, pull.id));
        }
        log.push(entry);
    }
    return jobs;
}

function runAts(a, outDir, log) {
    if (!existsSync(a.sources)) { log.push({ ats: 'skipped', reason: `sources file not found: ${a.sources}` }); return []; }
    const dir = join(outDir, 'ats');
    const file = join(dir, 'all_jobs.json');
    // --reuse-ats reads an earlier free ATS fetch from this run folder, so a
    // later paid Hirebase pull does not repeat the 4 minute fetch.
    const r = a.reuseAts && existsSync(file)
        ? { stdout: '(reused earlier ATS fetch)', stderr: '' }
        : spawnSync('node', [ATS, '--sources', a.sources, '--out', dir, '--days', String(a.days)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 });
    if (!existsSync(file)) { log.push({ ats: 'failed', stderr: (r.stderr || '').slice(-500) }); return []; }
    const raw = JSON.parse(readFileSync(file, 'utf8')).filter((j) => !blacklistReason(j));
    log.push({ ats: 'ok', jobs: raw.length, tail: (r.stdout || '').trim().split('\n').slice(-4) });
    return raw.map(normalizeAts);
}

function main() {
    const a = parseArgs(process.argv.slice(2));
    if (!a.plan) { console.error('Usage: node fetch-pool.mjs --plan <plan.json> [--go] [--skip-ats] [--skip-hirebase]'); process.exitCode = 1; return; }
    const plan = JSON.parse(readFileSync(a.plan, 'utf8'));
    const outDir = dirname(a.plan);
    const log = [];
    const hb = a.skipHirebase ? [] : runHirebase(plan, a, log);
    const ats = a.skipAts ? [] : runAts(a, outDir, log);
    const { kept, dropped } = dedupe([...ats, ...hb]);
    writeFileSync(join(outDir, 'fetch-log.json'), JSON.stringify(log, null, 2));
    const credits = log.reduce((n, e) => n + (e.estimatedCredits || 0), 0);
    if (!a.go && !a.skipHirebase) {
        console.log(`SIZING ONLY (no jobs pulled). ${plan.pulls.length} pulls, up to ${credits} Hirebase credits if run with --go.`);
        for (const e of log.filter((x) => x.pull)) console.log(`  ${e.pull}: total_count ${e.total_count ?? 'n/a'}${e.ok ? '' : ` (error: ${e.error})`}, up to ${e.estimatedCredits ?? 0} credits`);
    }
    if (a.go || a.skipHirebase) {
        writeFileSync(join(outDir, 'pool.json'), JSON.stringify(kept, null, 2));
        console.log(`Pool: ${hb.length} Hirebase + ${ats.length} ATS -> ${kept.length} after dedupe (${dropped.length} duplicates dropped). Wrote ${join(outDir, 'pool.json')}`);
    }
    for (const e of log.filter((x) => x.ats)) console.log(`ATS: ${JSON.stringify(e)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
