#!/usr/bin/env node
// gate.mjs
//
// Stage 3, Pass A of shortlist mode: per-candidate gates, code only, no model.
// See .temp/shortlist-mode-spec-v3.md section 5.
//
// Usage:
//   node .claude/skills/shortlist-mode/gate.mjs --plan <plan.json> --pool <pool.json>
//        [--now <ISO time>] [--skip-verify] [--force] [--only <candidateId>]
//
// For every candidate: run the gates on the pool, verify the survivors' posting
// pages (Hirebase rows only; ATS rows already carry the employer's own date),
// re-run the date and years gates on what the page says, then write
// gated/<id>.json with two lists: jobs within 12 hours, and jobs within 24 hours.
// Pass B (scoring) reads those files; a candidate that already has a result for
// this run date is skipped unless --force, so a re-run never changes a set.
//
// Every drop is logged with its reason in gate-log.json.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { classifyJob } from '../us-location-filter/us-location-filter.mjs';
import { blacklistReason } from '../company-blacklist/company-blacklist.mjs';
import { scanYears, verifyJobs } from '../candidate-job-matcher-hirebase/verify-hirebase-jobs.mjs';
import { titleMatchesFamilies, titleSeniorityOk } from './title-families.mjs';
import { computeYears, skillYears } from './plan.mjs';
import { normalizeUrl } from './pool.mjs';

const STATES = { AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia' };

const CLEARANCE_RE = /\b(security clearance|ts\/sci|top[- ]secret|secret clearance|active secret|polygraph|public trust|dod clearance|clearance (is )?required|must (be able to|have) (obtain|an? active) .{0,20}clearance)\b/i;
const CITIZEN_RE = /\b(u\.?s\.? citizen(ship)?|citizenship (is )?required|must be a (u\.?s\.?|united states) citizen|u\.?s\.? persons?|itar|export[- ]control(led)?)\b/i;
const NATSEC_RE = /\b(national security|intelligence community|classified (work|information|programs?)|defense contractor)\b/i;

function parseArgs(argv) {
    const a = { plan: null, pool: null, now: new Date().toISOString(), skipVerify: false, force: false, only: null, maxHours: 24 };
    for (let i = 0; i < argv.length; i += 1) {
        const x = argv[i];
        if (x === '--plan') a.plan = argv[++i];
        else if (x === '--pool') a.pool = argv[++i];
        else if (x === '--now') a.now = argv[++i];
        else if (x === '--skip-verify') a.skipVerify = true;
        else if (x === '--force') a.force = true;
        else if (x === '--only') a.only = argv[++i];
        else if (x === '--max-hours') a.maxHours = Number(argv[++i]);
    }
    return a;
}

const isRemote = (j) => /remote/i.test(j.locationType) || /remote/i.test(j.locations.join(' '));

// Window step a job qualifies for: 12 (time-stamped and within 12 hours), 24
// (within 24 hours, or date-only and dated today in UTC), or null. A date-only
// posting can never be placed inside a 12 hour window, so it only ever
// qualifies at 24 and only when dated today: conservative on purpose, it may
// miss valid jobs but never exceeds the 24 hour cap. Before verification a
// Hirebase date is provisional, so yesterday is allowed through to be checked.
export function windowStep(job, nowIso, { verified, maxHours = 24 }) {
    if (!job.postedAt) return { drop: 'no readable posting date' };
    if (job.dateConfidence === 'index-only' && verified) return { drop: 'index-only posting date (page did not confirm it)' };
    const now = new Date(nowIso);
    if (job.postedPrecision === 'time') {
        const age = (now.getTime() - new Date(job.postedAt).getTime()) / 3600000;
        if (Number.isNaN(age)) return { drop: 'unparseable posting date' };
        if (age <= 12) return { step: 12 };
        if (age <= maxHours) return { step: 24 };
        return { drop: `posted ${Math.round(age)}h ago, outside ${maxHours}h` };
    }
    const day = String(job.postedAt).slice(0, 10);
    const today = now.toISOString().slice(0, 10);
    const yesterday = new Date(now.getTime() - 86400000).toISOString().slice(0, 10);
    if (day === today) return { step: 24, flag: 'date-only' };
    // Past 24 hours a date-only posting may be dated yesterday (up to 48h) or the day before.
    const daysBack = Math.ceil(maxHours / 24) - 1;
    if (daysBack >= 1 && day >= new Date(now.getTime() - daysBack * 86400000).toISOString().slice(0, 10)) return { step: 24, flag: 'date-only' };
    if (!verified && day === yesterday) return { step: 24, flag: 'date-only-provisional' };
    return { drop: `date-only posting dated ${day}, not today` };
}

function jobYears(job) {
    const found = [...scanYears(`${job.description}\n${job.requirementsSummary || ''}`), ...(job.pageYearsFound || [])];
    // "15+ years (not including internships or co-ops) of experience in a Software
    // Engineering role" is a general requirement even though the parenthetical
    // makes the shared scanner call it skill-specific.
    const GENERAL_PHRASE = /experience (in|as) (an? )?(software|engineering|engineer|development|web)|years.{0,40}(software|engineering) (role|experience)|\bnot including internships\b/i;
    // The scanner's snippet runs on into the next sentence, so only the first
    // sentence or list item is tested.
    for (const f of found) if (f.scope === 'skill' && GENERAL_PHRASE.test(f.text.split(/[.;]\s|<\/li>/)[0])) f.scope = 'general';
    const general = found.filter((f) => f.scope === 'general').map((f) => f.n);
    let statedMin = general.length ? Math.max(...general) : null;
    let basis = 'stated';
    if (statedMin == null && job.yoeMin != null) { statedMin = job.yoeMin; basis = 'source-parsed'; }
    if (statedMin == null && /\bsenior\b/i.test(job.title) && !/\b(staff|principal|director|vp|head of|chief)\b/i.test(job.title)) { statedMin = 5; basis = 'implied by Senior'; }
    return { statedMin, basis, skillHits: found.filter((f) => f.scope === 'skill') };
}

function stateExcluded(text, state) {
    if (!state) return false;
    const name = STATES[state.toUpperCase()] || state;
    const re = /\b(do not|don't|cannot|can't|unable to|not able to|will not)\b[^.]{0,40}\bhire\b([^.]{0,300})/gi;
    let m;
    while ((m = re.exec(text))) {
        const tail = m[2];
        if (new RegExp(`\\b(${name}|${state})\\b`, 'i').test(tail)) return true;
    }
    return false;
}

function cityMatch(job, cand) {
    const places = [cand.city, ...(cand.desiredLocations || [])].filter(Boolean).map((p) => p.toLowerCase());
    const hay = job.locations.join(' | ').toLowerCase();
    return places.some((p) => hay.includes(p));
}

// Largest company size band (its lower bound) that still counts as small. 201-500 and up are dropped.
export const MAX_COMPANY_EMPLOYEES = Number(process.env.SHORTLIST_MAX_EMPLOYEES) || 200;

// One job against one candidate. Returns { drop } or { pass, step, flags }.
export function gate(job, cand, ctx) {
    const flags = [];
    if (ctx.seen.has(normalizeUrl(job.url)) || ctx.seen.has(`${job.company}|${job.title}`.toLowerCase())) return { drop: 'already seen' };
    const bl = blacklistReason({ company: job.company, url: job.url });
    if (bl) return { drop: `blacklisted company (${bl})` };

    // Small companies and startups only. Hirebase carries company_data.size_range; ATS jobs carry none,
    // so those are flagged and Pass B must confirm the employer is small before selecting.
    const sz = job.raw?.company_data?.size_range;
    if (sz && Number.isFinite(sz.min)) {
        if (sz.min > MAX_COMPANY_EMPLOYEES) return { drop: `company too large (${sz.min}+ employees)` };
    } else flags.push('company-size-unknown');

    const t = titleMatchesFamilies(job.title, cand.families);
    if (!t.ok) return { drop: t.reason };
    if (!cand.families.every((f) => f === 'Engineering Manager') && !titleSeniorityOk(job.title, cand.wholeYears, 'x')) return { drop: 'title seniority outside candidate range' };

    const hay = `${job.title}\n${job.description}`.toLowerCase();
    const deny = (cand.denylist || []).find((d) => d && hay.includes(String(d).toLowerCase()));
    if (deny) return { drop: `denylist term "${deny}"` };

    // Location. A candidate with no city has no restriction beyond US only.
    const us = job.usStatus || classifyJob(job.raw || { locations: job.locations, location_type: job.locationType });
    if (us === 'non-us') return { drop: 'non-US location' };
    if (us === 'unknown') flags.push('us-location-unconfirmed');
    if (stateExcluded(job.description, cand.state)) return { drop: `employer does not hire in ${cand.state}` };
    if (cand.remoteOnly && !isRemote(job)) return { drop: 'candidate is remote-only and the job is not remote' };
    if (cand.city && !cand.willingToRelocate && !isRemote(job) && !cityMatch(job, cand)) return { drop: 'not remote, not in candidate city or desired cities, and relocation is No' };

    // Years: ceiling is the posting's stated minimum above the candidate's years;
    // floor is the candidate's floor (years minus 1, capped at 4 from 6 years).
    const y = jobYears(job);
    if (y.statedMin != null && y.statedMin > cand.wholeYears) return { drop: `years ceiling: posting needs ${y.statedMin} (${y.basis}), candidate has ${cand.wholeYears}` };
    if (y.statedMin != null && y.statedMin < cand.floor) return { drop: `years floor: posting asks ${y.statedMin} (${y.basis}), candidate floor is ${cand.floor}` };

    // Clearance, citizenship, national-security domain.
    const text = `${job.title}\n${job.description}`;
    if (CLEARANCE_RE.test(text) && !cand.clearance) return { drop: 'requires a security clearance' };
    if (CITIZEN_RE.test(text) && !/citizen/i.test(cand.workAuth)) return { drop: 'requires US citizenship or export-control status' };
    if (NATSEC_RE.test(text) && !cand.clearance) return { drop: 'national security or defense domain' };

    // Skill-specific years, counted from paid dated Experience entries only.
    const skills = [...new Set([...cand.skills, ...cand.experience.flatMap((e) => e.skills || [])])].filter((s) => s.length >= 2);
    for (const hit of y.skillHits) {
        // A skill cannot have more years than the candidate has in total.
        if (hit.n > cand.wholeYears) return { drop: `skill years: posting needs ${hit.n}, more than the candidate's ${cand.wholeYears} total` };
        if (cand.summaryOnly) return { drop: `skill years: posting states "${hit.text}" and the profile has no role-tied evidence` };
        if (/\b(manag(e|ing|ement)|lead(ing)? teams?|led teams?)\b/i.test(hit.text)) {
            const mgr = computeYears(cand.experience.filter((e) => /manager|head of|director|lead\b/i.test(e.title)), ctx.today);
            if (mgr < hit.n) return { drop: `skill years: posting needs ${hit.n} in management, candidate has ${mgr.toFixed(1)}` };
            continue;
        }
        const matched = skills.filter((s) => new RegExp(`(^|[^a-z0-9])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i').test(hit.text));
        if (matched.length) {
            if (!matched.some((s) => skillYears(cand.experience, s, ctx.today) >= hit.n)) return { drop: `skill years: posting needs ${hit.n} in "${matched.join('/')}", paid experience is shorter` };
        } else flags.push(`skill-years-unchecked: "${hit.text}"`);
    }

    const w = windowStep(job, ctx.now, { verified: ctx.verified, maxHours: ctx.maxHours });
    if (w.drop) return { drop: w.drop };
    if (w.flag) flags.push(w.flag);
    return { pass: true, step: w.step, flags, statedMin: y.statedMin, yearsBasis: y.basis };
}

function loadSeen(seenDir, id) {
    const f = join(seenDir, `${id}.json`);
    return new Set(existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : []);
}

function trim(job, g) {
    return {
        poolId: job.poolId, company: job.company, title: job.title, locations: job.locations, locationType: job.locationType,
        url: job.url, source: job.source, postedAt: job.postedAt, postedPrecision: job.postedPrecision, dateConfidence: job.dateConfidence,
        step: g.step, flags: g.flags, statedMin: g.statedMin, yearsBasis: g.yearsBasis, skills: job.skills.slice(0, 40),
        description: job.description.slice(0, 7000), forcedAts: job.forcedAts || null,
    };
}

async function main() {
    const a = parseArgs(process.argv.slice(2));
    if (!a.plan || !a.pool) { console.error('Usage: node gate.mjs --plan <plan.json> --pool <pool.json> [--now ISO] [--skip-verify] [--force] [--only id] [--max-hours 24]'); process.exitCode = 1; return; }
    const plan = JSON.parse(readFileSync(a.plan, 'utf8'));
    const pool = JSON.parse(readFileSync(a.pool, 'utf8'));
    const runDir = dirname(a.plan);
    const seenDir = join(runDir, '..', 'seen');
    const gatedDir = join(runDir, 'gated');
    const resultsDir = join(runDir, 'results');
    mkdirSync(gatedDir, { recursive: true });
    const cands = plan.candidates.filter((c) => (!a.only || c.id === a.only) && (a.force || !existsSync(join(resultsDir, `${c.id}.json`))));
    const log = {};
    const ctxFor = (c, verified) => ({ now: a.now, today: a.now.slice(0, 10), seen: loadSeen(seenDir, c.id), verified, maxHours: a.maxHours });

    // Pass 1: lenient dates, before any page fetch.
    const pass1 = new Map();
    for (const c of cands) {
        const ctx = ctxFor(c, false);
        const drops = []; const keep = [];
        for (const j of pool) {
            const g = gate(j, c, ctx);
            if (g.drop) drops.push({ poolId: j.poolId, company: j.company, title: j.title, reason: g.drop }); else keep.push(j);
        }
        pass1.set(c.id, keep);
        log[c.id] = { pass1Drops: drops };
    }

    // Verification: only Hirebase survivors, once per job across all candidates.
    const survivors = new Map();
    for (const [id, keep] of pass1) for (const j of keep) if (j.source === 'hirebase') survivors.set(j.poolId, j);
    const verifyDropped = new Map();
    if (survivors.size && !a.skipVerify) {
        const ceiling = Math.max(...cands.map((c) => c.wholeYears));
        const rows = [...survivors.values()];
        const res = await verifyJobs(rows.map((j) => j.raw), { ceiling, windowDays: Math.ceil(a.maxHours / 24), tolerance: 1, concurrency: 5 });
        const byRaw = new Map(rows.map((j) => [j.raw, j]));
        for (const raw of res.dropped) verifyDropped.set(byRaw.get(raw).poolId, raw.dropReason);
        for (const raw of res.needsRender) verifyDropped.set(byRaw.get(raw).poolId, 'page date or text unreadable (needs a rendered fetch)');
        for (const raw of res.kept) {
            const j = byRaw.get(raw);
            j.pageYearsFound = raw.pageYearsFound || [];
            if (raw.verifiedPostedAt) { j.postedAt = raw.verifiedPostedAt; j.postedPrecision = 'date'; j.dateConfidence = 'confirmed'; }
            else j.dateConfidence = 'board-reported';
        }
        console.log(`Verify: ${rows.length} Hirebase survivors -> ${res.kept.length} kept, ${res.needsRender.length} unreadable, ${res.dropped.length} dropped.`);
    } else if (survivors.size) {
        for (const j of survivors.values()) j.dateConfidence = 'index-only';
        console.log(`Verify skipped: ${survivors.size} Hirebase survivors stay index-only and will be dropped by the strict date gate.`);
    }

    // Pass 2: strict dates and years on verified page text.
    for (const c of cands) {
        const ctx = ctxFor(c, true);
        const w12 = []; const w24 = []; const drops = [];
        for (const j of pass1.get(c.id)) {
            if (verifyDropped.has(j.poolId)) { drops.push({ poolId: j.poolId, company: j.company, title: j.title, reason: verifyDropped.get(j.poolId) }); continue; }
            const g = gate(j, c, ctx);
            if (g.drop) { drops.push({ poolId: j.poolId, company: j.company, title: j.title, reason: g.drop }); continue; }
            (g.step === 12 ? w12 : w24).push(trim(j, g));
        }
        log[c.id].pass2Drops = drops;
        const out = {
            candidate: { id: c.id, name: c.name, targetTitle: c.targetTitle, families: c.families, summaryOnly: c.summaryOnly, years: c.years, profileText: c.profileText },
            window12: w12,
            window24: [...w12, ...w24],
        };
        writeFileSync(join(gatedDir, `${c.id}.json`), JSON.stringify(out, null, 2));
        const reasons = {};
        for (const d of [...log[c.id].pass1Drops, ...drops]) { const k = d.reason.split(':')[0].replace(/ \(.*/, '').slice(0, 40); reasons[k] = (reasons[k] || 0) + 1; }
        console.log(`${c.id}: pool ${pool.length} -> ${out.window12.length} within 12h, ${out.window24.length} within 24h. Drops: ${JSON.stringify(reasons)}`);
    }
    writeFileSync(join(runDir, 'gate-log.json'), JSON.stringify(log, null, 2));
    console.log(`Wrote gated/<id>.json and gate-log.json under ${runDir}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
