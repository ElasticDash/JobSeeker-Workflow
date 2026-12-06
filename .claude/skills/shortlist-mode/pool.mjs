// pool.mjs
//
// Shared pool row shape for shortlist mode: normalizers for each source,
// dedupe, and the small text helpers the gates use. See
// .temp/shortlist-mode-spec-v3.md section 4.
//
// A pool row carries the source's own object in `raw` (the verifier and the
// US-location screen both read provider-specific fields) next to the normalized
// fields the gates read.

import { createHash } from 'node:crypto';

export const stripHtml = (s) => String(s || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h\d|br)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

const slug = (s) => String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, '-');

// Hirebase serializes some arrays and dicts as python-style strings in places.
function parseLoose(v) {
    if (v == null || typeof v !== 'string') return v;
    try { return JSON.parse(v); } catch { /* fall through */ }
    try { return JSON.parse(v.replace(/'/g, '"').replace(/\bNone\b/g, 'null').replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false')); } catch { return v; }
}

const asList = (v) => {
    const p = parseLoose(v);
    return Array.isArray(p) ? p.filter((x) => typeof x === 'string') : [];
};

function hirebaseLocations(j) {
    const locs = parseLoose(j.locations);
    const out = [];
    if (Array.isArray(locs)) for (const l of locs) out.push([l?.city, l?.region, l?.country].filter(Boolean).join(', '));
    if (!out.length && j.location_raw) out.push(j.location_raw);
    return out.filter(Boolean);
}

export function normalizeHirebase(j, pullId) {
    const yoe = parseLoose(j.yoe_range);
    return {
        source: 'hirebase',
        sourceId: j._id || j.md5_hash,
        pullId,
        company: j.company_name,
        title: j.job_title || j.job_title_raw,
        locations: hirebaseLocations(j),
        locationType: j.location_type || '',
        postedAt: j.date_posted || null,
        postedPrecision: 'date',
        // The API date is a search-index date until the posting page confirms it.
        dateConfidence: 'index-only',
        description: stripHtml(j.description),
        requirementsSummary: j.requirements_summary || '',
        skills: [...asList(j.technologies), ...asList(j.skills)],
        url: j.application_link || null,
        yoeMin: yoe && typeof yoe === 'object' && Number.isFinite(Number(yoe.min)) ? Number(yoe.min) : null,
        raw: j,
    };
}

export function normalizeAts(j) {
    return {
        source: `ats:${j.platform}`,
        sourceId: j.sourceId,
        pullId: 'ats',
        company: j.company,
        title: j.title,
        locations: [j.location].filter(Boolean),
        // Ashby's isRemote is a "remote allowed" flag that is true on onsite-listed
        // jobs too (an OpenAI San Francisco role carried it), so it is a hint, not
        // a location type.
        locationType: j.remoteType || '',
        remoteFlag: Boolean(j.isRemote),
        postedAt: j.postedAt || null,
        // Greenhouse, Ashby and Lever give a real timestamp; Workday gives a date.
        postedPrecision: /T\d\d:\d\d/.test(String(j.postedAt || '')) ? 'time' : 'date',
        dateConfidence: j.postedAt ? 'confirmed' : 'index-only',
        description: stripHtml(j.descriptionHtml),
        requirementsSummary: '',
        skills: [],
        url: j.url,
        yoeMin: null,
        usStatus: j.usStatus,
        forcedAts: j.forcedAts || null,
        raw: j,
    };
}

const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

// Same role on several boards: company slug + normalized title + location.
export function dedupeKey(job) {
    return `${slug(job.company)}|${normTitle(job.title)}|${normTitle(job.locations[0] || '')}`;
}

export function poolId(job) {
    return createHash('sha1').update(dedupeKey(job)).digest('hex').slice(0, 10);
}

const CONFIDENCE_RANK = { confirmed: 3, 'board-reported': 2, 'index-only': 1 };

// Keeps the copy whose posting date is best evidenced; ties prefer the ATS copy
// (the employer's own page) over an aggregator.
export function dedupe(jobs) {
    const best = new Map();
    const dropped = [];
    for (const j of jobs) {
        const k = dedupeKey(j);
        const cur = best.get(k);
        if (!cur) { best.set(k, j); continue; }
        const a = CONFIDENCE_RANK[j.dateConfidence] * 10 + (j.source.startsWith('ats:') ? 1 : 0);
        const b = CONFIDENCE_RANK[cur.dateConfidence] * 10 + (cur.source.startsWith('ats:') ? 1 : 0);
        if (a > b) { dropped.push(cur); best.set(k, j); } else dropped.push(j);
    }
    const kept = [...best.values()];
    for (const j of kept) j.poolId = poolId(j);
    return { kept, dropped };
}

export function normalizeUrl(u) {
    try {
        const x = new URL(u);
        return `${x.hostname.toLowerCase()}${x.pathname.replace(/\/+$/, '')}`.toLowerCase();
    } catch { return String(u || '').toLowerCase(); }
}
