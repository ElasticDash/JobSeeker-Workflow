// shortlist.test.mjs
//
// Run with: node --test .claude/skills/shortlist-mode/shortlist.test.mjs
//
// Offline tests for the pure parts of shortlist mode: title families, the
// planner, the gates and the bar. No network, no credits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyTitle, titleMatchesFamilies, familiesForRole } from './title-families.mjs';
import { computeYears, wholeYears, buildCandidate, planPulls } from './plan.mjs';
import { gate, windowStep } from './gate.mjs';
import { applyBar } from './report.mjs';
import { dedupe, normalizeAts } from './pool.mjs';

const TODAY = '2026-12-03';
const NOW = '2026-12-03T15:00:00Z';

const exp = (title, start, end, skills = [], text = '') => ({ title, company: 'X', start, end, fullTime: true, skills, text });

const josue = () => buildCandidate({
    id: 'josue', name: 'Josue', city: 'Seattle', state: 'WA', skills: ['Kotlin', 'Python', 'Go', 'Kafka'], targetTitle: 'Senior Backend Engineer',
    experience: [exp('Senior Software Engineer', '2020-01', '2025-05', ['Kotlin', 'Kafka', 'Go'], 'backend microservices api grpc kafka'), exp('Backend Engineer', '2016-03', '2019-12', ['Python'], 'backend api')],
}, TODAY);

const job = (over) => ({
    poolId: 'p1', source: 'ats:greenhouse', company: 'Acme', title: 'Senior Backend Engineer', locations: ['Seattle, WA'], locationType: 'Hybrid',
    postedAt: '2026-12-03T10:00:00Z', postedPrecision: 'time', dateConfidence: 'confirmed', description: 'Build services in Kotlin. 5+ years of experience in software development.',
    requirementsSummary: '', skills: [], url: 'https://acme.example/jobs/1', yoeMin: null, usStatus: 'us', raw: {}, ...over,
});
const ctx = (over) => ({ now: NOW, today: TODAY, seen: new Set(), verified: true, ...over });

test('title families: Full-stack reaches outward, Frontend does not reach Backend', () => {
    assert.equal(titleMatchesFamilies('Backend Engineer', ['Full-stack']).ok, true);
    assert.equal(titleMatchesFamilies('Frontend Engineer', ['Backend']).ok, false);
    assert.equal(titleMatchesFamilies('Software Engineer', ['Backend']).ok, true);
    assert.equal(titleMatchesFamilies('Full Stack Engineer', ['Backend']).ok, false);
});

test('title families: disambiguation catches compound titles', () => {
    assert.equal(titleMatchesFamilies('Senior Platform Software Engineer', ['Backend']).ok, false);
    assert.equal(titleMatchesFamilies('Data Engineer', ['Backend']).ok, false);
    assert.equal(titleMatchesFamilies('Machine Learning Engineer', ['AI']).ok, false);
    assert.equal(titleMatchesFamilies('Applied AI Engineer', ['AI']).ok, true);
    assert.equal(titleMatchesFamilies('Engineering Manager', ['Backend']).ok, false);
    assert.equal(titleMatchesFamilies('Engineering Manager, Search', ['Engineering Manager']).ok, true);
});

test('title families: an AI full-stack role keeps the candidate in Full-stack', () => {
    assert.deepEqual(familiesForRole('Senior Full Stack AI Engineer').families, ['Full-stack']);
    assert.deepEqual(familiesForRole('Applied AI Engineer').families, ['AI']);
});

test('title families: a generic title follows the role evidence, or is reported unclear', () => {
    const backend = familiesForRole('Senior Software Engineer', 'backend api kafka grpc microservices');
    assert.deepEqual(backend.families, ['Backend', 'Full-stack']);
    assert.equal(familiesForRole('Senior Software Engineer', '').unclear, true);
});

test('years: overlapping roles are not double counted, x.5 rounds up', () => {
    const y = computeYears([exp('A', '2020-01', '2022-01'), exp('B', '2021-01', '2023-01')], TODAY);
    assert.equal(y, 3);
    assert.equal(wholeYears(3.5), 4);
    assert.equal(wholeYears(3.4), 3);
});

test('planner: floor is years minus 1, capped at 4 from 6 years', () => {
    const c = josue();
    assert.equal(c.floor, 4);
    assert.ok(c.wholeYears >= 9);
});

test('planner: a candidate with no city gets one us-wide element, a city gets remote plus metro', () => {
    const noCity = buildCandidate({ id: 'a', skills: ['Go'], experience: [exp('Full Stack Engineer', '2018-01', '2025-01', ['Go'])] }, TODAY);
    assert.deepEqual(noCity.locationElements.map((l) => l.key), ['us-wide']);
    assert.deepEqual(josue().locationElements.map((l) => l.key), ['remote-US', 'seattle-wa']);
});

test('planner: never merges across families, merges overlapping bands in one family', () => {
    const a = buildCandidate({ id: 'a', skills: ['Go'], experience: [exp('Backend Engineer', '2018-01', '2025-01', ['Go'], 'backend api')] }, TODAY);
    const b = buildCandidate({ id: 'b', skills: ['Go'], experience: [exp('Backend Engineer', '2017-06', '2025-01', ['Go'], 'backend api')] }, TODAY);
    const f = buildCandidate({ id: 'f', skills: ['React'], experience: [exp('Frontend Engineer', '2018-01', '2025-01', ['React'], 'react')] }, TODAY);
    const { pulls, mergeLog } = planPulls([a, b, f]);
    const backend = pulls.filter((p) => p.family === 'Backend');
    assert.equal(backend.length, 1);
    assert.deepEqual(backend[0].members.sort(), ['a', 'b']);
    assert.ok(mergeLog.some((m) => m.decision === 'merged'));
    assert.ok(pulls.filter((p) => p.members.includes('f')).every((p) => p.family === 'Frontend'));
});

test('thin profiles: no dated roles is skipped, summary-only is scored with a flag', () => {
    assert.equal(buildCandidate({ id: 'x', skills: ['Go'], experience: [] }, TODAY).skip, 'no dated roles in profile');
    const kato = buildCandidate({ id: 'k', skills: ['Python', 'React'], titleFamilies: ['Full-stack'], experience: [{ title: 'Senior Full Stack AI Engineer', start: '2022-11', end: null, fullTime: true }] }, TODAY);
    assert.equal(kato.skip, undefined);
    assert.equal(kato.summaryOnly, true);
});

test('gate: passes a good job and returns the window step', () => {
    const g = gate(job({}), josue(), ctx());
    assert.equal(g.pass, true);
    assert.equal(g.step, 12);
});

test('gate: years ceiling and floor, and the Senior default of 5', () => {
    const c = josue();
    assert.match(gate(job({ description: '15+ years of experience in software engineering.' }), c, ctx()).drop, /years ceiling/);
    assert.match(gate(job({ description: '1+ years of experience in software development.' }), c, ctx()).drop, /years floor/);
    const impliedOk = gate(job({ description: 'Build services.' }), c, ctx());
    assert.equal(impliedOk.pass, true);
    assert.equal(impliedOk.yearsBasis, 'implied by Senior');
});

test('gate: relocation No fails a non-remote job outside the candidate city', () => {
    const c = { ...josue(), willingToRelocate: false };
    assert.match(gate(job({ locations: ['Austin, TX'], locationType: 'In-Person' }), c, ctx()).drop, /relocation is No/);
    assert.equal(gate(job({ locations: ['Austin, TX'], locationType: 'Remote' }), c, ctx()).pass, true);
    assert.equal(gate(job({}), c, ctx()).pass, true);
});

test('gate: a candidate with no city has no location restriction beyond US', () => {
    const c = buildCandidate({ id: 'a', skills: ['Go'], willingToRelocate: false, experience: [exp('Backend Engineer', '2016-01', '2025-01', ['Go'], 'backend api')] }, TODAY);
    assert.equal(gate(job({ locations: ['Austin, TX'], locationType: 'In-Person' }), c, ctx()).pass, true);
    assert.match(gate(job({ usStatus: 'non-us' }), c, ctx()).drop, /non-US/);
});

test('gate: employer state exclusion, clearance, citizenship, blacklist, denylist, seen', () => {
    const c = josue();
    assert.match(gate(job({ description: 'We do not hire remote employees in WA, MT or LA. 5+ years of experience in software.' }), c, ctx()).drop, /does not hire in WA/);
    assert.match(gate(job({ description: 'Active TS/SCI clearance required. 5+ years of experience in software.' }), c, ctx()).drop, /clearance/);
    assert.match(gate(job({ description: 'Must be a U.S. citizen. 5+ years of experience in software.' }), c, ctx()).drop, /citizenship/);
    assert.match(gate(job({ company: 'Amazon' }), c, ctx()).drop, /blacklisted/);
    assert.match(gate(job({}), { ...c, denylist: ['kotlin'] }, ctx()).drop, /denylist/);
    assert.equal(gate(job({}), c, ctx({ seen: new Set(['acme.example/jobs/1']) })).drop, 'already seen');
});

test('gate: skill years come from paid dated experience only', () => {
    const c = josue();
    assert.match(gate(job({ description: '8+ years of experience with Kotlin. 5+ years of experience in software.' }), c, ctx()).drop, /skill years/);
    assert.equal(gate(job({ description: '3+ years of experience with Kotlin. 5+ years of experience in software.' }), c, ctx()).pass, true);
    const kato = buildCandidate({ id: 'k', skills: ['Python'], titleFamilies: ['Backend'], experience: [{ title: 'Backend Engineer', start: '2016-05', end: null, fullTime: true }] }, TODAY);
    assert.match(gate(job({ description: '3+ years of experience with Python.' }), kato, ctx()).drop, /no role-tied evidence/);
});

test('window: time-stamped jobs get 12 or 24, date-only qualifies at 24 only when dated today', () => {
    assert.equal(windowStep(job({ postedAt: '2026-12-03T10:00:00Z' }), NOW, { verified: true }).step, 12);
    assert.equal(windowStep(job({ postedAt: '2026-12-02T20:00:00Z' }), NOW, { verified: true }).step, 24);
    assert.ok(windowStep(job({ postedAt: '2026-12-02T10:00:00Z' }), NOW, { verified: true }).drop);
    assert.equal(windowStep(job({ postedAt: '2026-12-03', postedPrecision: 'date' }), NOW, { verified: true }).step, 24);
    assert.ok(windowStep(job({ postedAt: '2026-12-02', postedPrecision: 'date' }), NOW, { verified: true }).drop);
    assert.ok(windowStep(job({ postedAt: '2026-12-03', postedPrecision: 'date', dateConfidence: 'index-only' }), NOW, { verified: true }).drop);
});

test('bar: score floor, essentials, cap 3, never padded', () => {
    const gated = { window24: ['a', 'b', 'c', 'd', 'e'].map((p) => ({ poolId: p, company: p, title: p, url: p })) };
    const sel = { jobs: [
        { poolId: 'a', score: 90, essentialsMet: true },
        { poolId: 'b', score: 88, essentialsMet: false },
        { poolId: 'c', score: 74, essentialsMet: true },
        { poolId: 'd', score: 80, essentialsMet: true, optionalCoverage: 0.5 },
        { poolId: 'e', score: 80, essentialsMet: true, optionalCoverage: 0.9 },
        { poolId: 'zz', score: 99, essentialsMet: true },
    ] };
    const { listed, rejected } = applyBar(sel, gated, 75);
    assert.deepEqual(listed.map((l) => l.poolId), ['a', 'e', 'd']);
    assert.equal(rejected.length, 3);
    assert.equal(applyBar({ jobs: [{ poolId: 'c', score: 74, essentialsMet: true }] }, gated, 75).listed.length, 0);
});

test('title: non-engineering titles that contain "Developer" are not software roles', () => {
    assert.equal(titleMatchesFamilies('Developer Marketing Manager, Campaigns', ['Backend']).ok, false);
    assert.equal(titleMatchesFamilies('Developer Advocate', ['Full-stack']).ok, false);
    assert.equal(titleMatchesFamilies('Senior Developer', ['Backend']).ok, true);
    assert.equal(titleMatchesFamilies('Web Developer', ['Frontend']).ok, true);
});

test('gate: a parenthetical does not hide a general years requirement', () => {
    const c = josue();
    const d = '15+ years (not including internships or co-ops) of experience in a Software Engineering role.';
    assert.match(gate(job({ description: d }), c, ctx()).drop, /years ceiling/);
});

test('gate: a skill requirement above the candidate total years is dropped', () => {
    const c = josue();
    assert.match(gate(job({ description: '30+ years of experience with Kotlin. 5+ years of experience in software.' }), c, ctx()).drop, /years/);
});

test('gate: an Ashby isRemote flag alone does not make a job remote for a no-relocation candidate', () => {
    const c = { ...josue(), willingToRelocate: false };
    const ats = normalizeAts({ platform: 'ashby', sourceId: '9', company: 'Acme', title: 'Backend Engineer', location: 'San Francisco', isRemote: true, postedAt: '2026-12-03T10:00:00Z', url: 'https://acme.example/9', descriptionHtml: '<p>5+ years of experience in software.</p>', usStatus: 'us' });
    assert.match(gate(ats, c, ctx()).drop, /relocation is No/);
});

test('pool: same role on two boards keeps the better-evidenced copy', () => {
    const ats = normalizeAts({ platform: 'greenhouse', sourceId: '1', company: 'Acme', title: 'Backend Engineer', location: 'Seattle, WA', postedAt: '2026-12-03T10:00:00Z', url: 'https://acme.example/1', descriptionHtml: '<p>x</p>' });
    const hb = { ...ats, source: 'hirebase', dateConfidence: 'index-only', url: 'https://board.example/1' };
    const { kept, dropped } = dedupe([hb, ats]);
    assert.equal(kept.length, 1);
    assert.equal(kept[0].source, 'ats:greenhouse');
    assert.equal(dropped.length, 1);
});
