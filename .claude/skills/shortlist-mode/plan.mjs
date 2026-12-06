#!/usr/bin/env node
// plan.mjs
//
// Stage 1 of shortlist mode: turn candidate rows into a list of pulls. Pure
// code, no network, no model. See .temp/shortlist-mode-spec-v3.md section 3.
//
// Usage:
//   node .claude/skills/shortlist-mode/plan.mjs --candidates <candidates.json> [--out <dir>] [--today YYYY-MM-DD]
//
// Input is a JSON array of candidate rows (the sheet, exported by whoever reads
// it; this tool never writes to the sheet). See SKILL.md for the row shape.
//
// Writes plan.json (candidates, pulls, skipped, mergeLog) to --out and prints a
// short summary. Every merge made and every merge the cost test rejected is
// logged with its keys.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { FAMILIES, familiesForRole, queryTitles, seniorityExcludes } from './title-families.mjs';

const MERGE_COST_LIMIT = 1.5;
const RECENT_ROLES = 3;
const KEYWORD_CAP = 60;

function parseArgs(argv) {
    const args = { candidates: null, out: null, today: new Date().toISOString().slice(0, 10) };
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--candidates') args.candidates = argv[++i];
        else if (argv[i] === '--out') args.out = argv[++i];
        else if (argv[i] === '--today') args.today = argv[++i];
    }
    return args;
}

const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function monthIndex(ym, today) {
    const s = ym || today;
    const [y, m] = String(s).split('-').map(Number);
    return y * 12 + ((m || 1) - 1);
}

// Total years from dated full-time entries only, never a summary or a calendar
// span between first and last role: overlapping entries are merged so a
// concurrent role is not double counted. x.5 rounds up when used against a
// minimum (see wholeYears).
export function computeYears(experience, today) {
    const spans = (experience || [])
        .filter((e) => e.fullTime !== false && e.start)
        .map((e) => [monthIndex(e.start, today), monthIndex(e.end, today)])
        .filter(([a, b]) => b >= a)
        .sort((x, y) => x[0] - y[0]);
    const merged = [];
    for (const s of spans) {
        const last = merged[merged.length - 1];
        if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
        else merged.push([...s]);
    }
    const months = merged.reduce((n, [a, b]) => n + (b - a), 0);
    return months / 12;
}

export function wholeYears(years) {
    const base = Math.floor(years);
    return years - base >= 0.5 ? base + 1 : base;
}

// Years of paid, dated experience in roles whose own text or skills mention a
// skill. Used by the skill-years gate.
export function skillYears(experience, skill, today) {
    const re = new RegExp(`(^|[^a-z0-9])${String(skill).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i');
    const hit = (experience || []).filter((e) => e.fullTime !== false && e.start && re.test(`${e.text || ''} ${(e.skills || []).join(' ')}`));
    return computeYears(hit, today);
}

function metroLocation(c) {
    if (!c.city) return null;
    const region = c.state || '';
    return { key: slug(`${c.city}-${region}`), type: 'metro', city: c.city, region };
}

// `pullMetros` ([{ city, region }]) names the metros to pull when the
// candidate's own town is not the target market (a small town, or a candidate who
// wants the nearby big city). It replaces the home-town metro pull.
function locationElements(c) {
    if (c.remoteOnly) return [{ key: 'remote-US', type: 'remote' }];
    const els = [];
    const explicit = Array.isArray(c.locations) ? c.locations : [];
    for (const l of explicit) {
        if (l === 'remote-US') els.push({ key: 'remote-US', type: 'remote' });
        else if (l === 'us-wide') els.push({ key: 'us-wide', type: 'us-wide' });
    }
    const metros = Array.isArray(c.pullMetros) && c.pullMetros.length
        ? c.pullMetros.map((m) => ({ key: slug(`${m.city}-${m.region}`), type: 'metro', city: m.city, region: m.region }))
        : [metroLocation(c)].filter(Boolean);
    if (!els.length) {
        if (metros.length) els.push({ key: 'remote-US', type: 'remote' }, ...metros);
        else els.push({ key: 'us-wide', type: 'us-wide' });
    } else if (!els.some((e) => e.type === 'metro')) els.push(...metros);
    return els;
}

// Families come from the sheet when given, otherwise from the most recent roles.
// A candidate gets every family found among those roles, most recent first.
function candidateFamilies(c) {
    const notes = [];
    const fromSheet = (c.titleFamilies || []).filter((f) => FAMILIES.includes(f));
    const roles = [...(c.experience || [])]
        .filter((e) => e.start)
        .sort((a, b) => monthIndex(b.start) - monthIndex(a.start))
        .slice(0, RECENT_ROLES);
    const derived = [];
    for (const r of roles) {
        const m = familiesForRole(r.title, `${r.text || ''} ${(r.skills || []).join(' ')}`);
        if (m.unclear) notes.push(`role "${r.title}" has a generic title and unclear evidence; no family derived from it`);
        for (const f of m.families) if (!derived.includes(f)) derived.push(f);
    }
    if (fromSheet.length) {
        const missing = derived.filter((f) => !fromSheet.includes(f));
        if (missing.length) notes.push(`sheet families ${JSON.stringify(fromSheet)} differ from recent roles ${JSON.stringify(derived)}; using the sheet`);
        return { families: fromSheet, notes };
    }
    return { families: derived, notes };
}

export function buildCandidate(c, today) {
    const years = computeYears(c.experience, today);
    // A row may force this: a role with only a one-line description or a hidden
    // skill list is not role-tied stack evidence even though it has some text.
    const summaryOnly = c.summaryOnly ?? !(c.experience || []).some((e) => e.start && (e.skills?.length || e.text));
    const out = {
        id: c.id,
        name: c.name || c.id,
        targetTitle: c.targetTitle || '',
        profileText: c.profileText || '',
        skills: c.skills || [],
        denylist: c.denylist || [],
        city: c.city || null,
        state: c.state || null,
        desiredLocations: c.desiredLocations || [],
        willingToRelocate: c.willingToRelocate !== false,
        remoteOnly: Boolean(c.remoteOnly),
        workAuth: c.workAuth || '',
        clearance: Boolean(c.clearance),
        experience: c.experience || [],
        summaryOnly,
        years: Number(years.toFixed(2)),
        wholeYears: wholeYears(years),
        notes: [],
    };
    out.floor = out.wholeYears >= 6 ? 4 : Math.max(0, out.wholeYears - 1);
    if (c.yearsTotal != null && Math.abs(c.yearsTotal - years) > 1) {
        out.notes.push(`sheet years ${c.yearsTotal} differs from recomputed ${out.years}; using recomputed`);
    }
    const fam = candidateFamilies(c);
    out.families = fam.families;
    out.notes.push(...fam.notes);
    out.locationElements = locationElements(c);
    // Thin-profile skip: only for no dated roles, or no stack or described work anywhere.
    const hasEvidence = (c.skills || []).length || (c.experience || []).some((e) => e.text || (e.skills || []).length) || c.profileText;
    if (c.active === false) out.skip = 'not Active';
    else if (!(c.experience || []).some((e) => e.start)) out.skip = 'no dated roles in profile';
    else if (!hasEvidence) out.skip = 'no stack or described technical work anywhere';
    else if (!out.families.length) out.skip = 'no title family could be derived from the recent roles';
    else if (!c.profileText && !(c.experience || []).length) out.skip = 'no profile text';
    return out;
}

const bandOf = (c) => ({ min: c.floor, max: c.wholeYears });
const width = (b) => b.max - b.min + 1;
const overlaps = (a, b) => a.min <= b.max && b.min <= a.max;

export function planPulls(candidates) {
    const mergeLog = [];
    const groups = new Map();
    for (const c of candidates) {
        for (const family of c.families) {
            for (const loc of c.locationElements) {
                const key = `${family}|${loc.key}`;
                if (!groups.has(key)) groups.set(key, { family, loc, members: [] });
                groups.get(key).members.push(c);
            }
        }
    }
    const pulls = [];
    for (const g of groups.values()) {
        // Sort by band and merge overlapping bands, subject to the cost test. Only
        // remote-US and us-wide are shared across candidates, but identical keys
        // already share a group, so metros only merge when they are the same metro.
        const members = [...g.members].sort((a, b) => bandOf(a).min - bandOf(b).min);
        const clusters = [];
        for (const m of members) {
            const b = bandOf(m);
            const cl = clusters.find((x) => overlaps(x.band, b));
            if (cl) {
                const union = { min: Math.min(cl.band.min, b.min), max: Math.max(cl.band.max, b.max) };
                const ratio = width(union) / Math.max(width(cl.band), width(b));
                const rec = { family: g.family, location: g.loc.key, members: [...cl.members.map((x) => x.id), m.id], bands: [cl.band, b], union, ratio: Number(ratio.toFixed(2)), method: 'band-width proxy; confirm with the free page-999 total_count at fetch time' };
                if (ratio <= MERGE_COST_LIMIT) { cl.members.push(m); cl.band = union; mergeLog.push({ ...rec, decision: 'merged' }); }
                else { clusters.push({ band: b, members: [m] }); mergeLog.push({ ...rec, decision: 'rejected by cost test' }); }
            } else clusters.push({ band: b, members: [m] });
        }
        clusters.forEach((cl, i) => {
            const titles = queryTitles(g.family);
            const seniority = cl.members.map((m) => new Set(seniorityExcludes(m.wholeYears, g.family)));
            const shared = [...seniority[0]].filter((x) => seniority.every((s) => s.has(x)));
            const keywords = [];
            for (const m of cl.members) for (const s of m.skills) if (!keywords.includes(s)) keywords.push(s);
            pulls.push({
                id: `${slug(g.family)}__${g.loc.key}__${i + 1}`,
                family: g.family,
                location: g.loc,
                band: cl.band,
                ceiling: Math.max(...cl.members.map((m) => m.wholeYears)),
                members: cl.members.map((m) => m.id),
                jobTitles: [...titles.include, ...titles.exclude, ...shared],
                keywords: keywords.slice(0, KEYWORD_CAP),
            });
        });
    }
    return { pulls, mergeLog };
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!args.candidates) {
        console.error('Usage: node plan.mjs --candidates <candidates.json> [--out <dir>] [--today YYYY-MM-DD]');
        process.exitCode = 1;
        return;
    }
    const rows = JSON.parse(readFileSync(args.candidates, 'utf8'));
    const all = rows.map((r) => buildCandidate(r, args.today));
    const skipped = all.filter((c) => c.skip).map((c) => ({ id: c.id, reason: c.skip }));
    const active = all.filter((c) => !c.skip);
    const { pulls, mergeLog } = planPulls(active);
    const outDir = args.out || join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '.temp', 'shortlist', args.today);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'plan.json'), JSON.stringify({ today: args.today, candidates: active, skipped, pulls, mergeLog }, null, 2));
    console.log(`Plan: ${rows.length} rows -> ${active.length} scorable, ${skipped.length} skipped, ${pulls.length} pulls, ${mergeLog.filter((m) => m.decision === 'merged').length} merges, ${mergeLog.filter((m) => m.decision !== 'merged').length} merges rejected.`);
    for (const s of skipped) console.log(`  skipped ${s.id}: ${s.reason}`);
    for (const c of active) {
        console.log(`  ${c.id}: ${c.years}y (floor ${c.floor}, ceiling ${c.wholeYears}), families ${c.families.join(' + ')}, locations ${c.locationElements.map((l) => l.key).join(' + ')}${c.summaryOnly ? ', summary-only' : ''}`);
        for (const n of c.notes) console.log(`    note: ${n}`);
    }
    for (const p of pulls) console.log(`  pull ${p.id}: band ${p.band.min} to ${p.band.max}, members ${p.members.join(', ')}`);
    console.log(`Wrote ${join(outDir, 'plan.json')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
