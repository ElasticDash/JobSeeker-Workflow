---
name: shortlist-mode
description: "Shortlist mode for the job fetching tool: for each job-seeker lead on the hourly sheet list, fetch a wide shared pool (Hirebase plus the free ATS fetch), gate it per candidate in code, score only the survivors, and print a markdown report of up to 3 strong matches per candidate (company, role title, link). Never pads: 0, 1, 2 or 3. Never writes to the sheet. Window is 12 hours, widening to 24 at most. Triggers: shortlist mode, shortlist jobs for these candidates, fetch jobs for the outreach emails, run the hourly sheet list."
---

# Shortlist mode

A second mode beside mass mode (`push-wideapply-applications`, `wideapply-campaign-pipeline`), which stays exactly as is. Full design and the decisions behind it: `.temp/shortlist-mode-spec-v3.md`. Input is a sheet export (read only), output is a markdown report for a human to copy into the sheet. Used to fill a job link into outreach emails 2 and 3, so a weak match costs more than sending nothing.

Everything runs from the repo root. Files in `.claude/skills/shortlist-mode/`; run data in `.temp/shortlist/<YYYY-MM-DD>/` (gitignored); per-candidate seen history in `.temp/shortlist/seen/<id>.json`, separate from mass mode's caches.

## Candidate row shape

The candidates file is a JSON array, one object per Active sheet row. Whoever reads the sheet exports it; this tool never writes to the sheet. Only `id`, `experience` and some evidence of skills are required.

```json
{
  "id": "josue-i", "name": "Josue I.", "active": true,
  "titleFamilies": ["Backend"],
  "targetTitle": "Senior Backend Engineer",
  "city": "Seattle", "state": "WA",
  "locations": ["remote-US"],
  "willingToRelocate": true,
  "desiredLocations": [],
  "workAuth": "US citizen", "clearance": false,
  "yearsTotal": 10,
  "skills": ["Kotlin", "Go", "Kafka"],
  "denylist": ["blockchain"],
  "profileText": "full profile copy",
  "experience": [
    { "title": "Senior Software Engineer", "company": "X", "start": "2020-01", "end": "2025-05", "fullTime": true,
      "skills": ["Kotlin", "Kafka"], "text": "role description" }
  ]
}
```

- `titleFamilies` is optional: blank means derive from the three most recent roles (recency matters, older roles are ignored). A candidate with software engineer and management roles gets both families, and the jobs from all families are ranked together.
- `city` blank means able to work anywhere in the US (no remote preference, no location restriction). With a city, the pulls are `remote-US` plus that metro.
- `remoteOnly: true` pulls remote-US only (no metro pull) and drops any job that is not remote.
- `willingToRelocate` defaults to yes. An explicit `false` fails any job that is not remote, not in `city` and not in `desiredLocations`.
- Years are recomputed from dated full-time entries (never the summary or a calendar span); `yearsTotal` is only checked against them.
- A candidate with only a summary stack and no role-tied evidence is still scored, but the report carries a caveat line and any posting that states years for a specific skill fails.

An example lives in `example-candidates.json`.

## Workflow

1. **Plan** (no network): `node .claude/skills/shortlist-mode/plan.mjs --candidates <file>`. Prints families, bands, pulls, skips; writes `plan.json` with every merge made and every merge rejected. Check this before fetching.
2. **Size** (free, no credits): `node .claude/skills/shortlist-mode/fetch-pool.mjs --plan <plan.json>`. Runs the free `page: 999` sizing call per pull and prints `total_count` and the credits a real pull would cost. Report that to the user.
3. **Fetch**: ask the user before spending credits, then `... fetch-pool.mjs --plan <plan.json> --go`. Pulls Hirebase (1 day, relevance sort, up to 2 pages of 100) and the free ATS fetch (`--days 1`, about 4 minutes), dedupes into `pool.json`. `--skip-ats` and `--skip-hirebase` exist.
4. **Gate**: `node .claude/skills/shortlist-mode/gate.mjs --plan <plan.json> --pool <pool.json>`. Pass A in code, then page verification of Hirebase survivors only, then the date and years gates re-run on page text. Writes `gated/<id>.json` with `window12` and `window24` job lists and `gate-log.json` with every drop reason.
5. **Score (Pass B, the model)**: read each `gated/<id>.json`. Score the `window12` list against the candidate's target title and profile. If fewer than 2 jobs both score 75 or more and meet every essential requirement, score the rest of `window24` too. Stop there; never widen past 24 hours.
   - Weight skills most, then experience, then profile and title, then education.
   - Essential means required, must-have, minimum, or any requirement not labeled optional. Optional means preferred, nice to have, plus, bonus. Every essential must be met.
   - Company size: outreach targets small companies and startups only. The gate drops Hirebase jobs whose company size band starts above 200 employees. A `company-size-unknown` flag (ATS jobs, some Hirebase rows) must be resolved by Pass B before selecting: drop anything that is a large or well-known company (OpenAI, Stripe, CDW and the like), keep only startups and small employers.
   - Unconfirmed US location (`us-location-unconfirmed`), `skill-years-unchecked` and `date-only` flags must be resolved from the posting text before a job is selected.
   - Write `selections.json` (shape in `report.mjs`) with score, `essentialsMet`, `optionalCoverage`, `windowReached` and near misses (jobs scoring from about 60 up to the floor, or failing exactly one essential).
6. **Report**: `node .claude/skills/shortlist-mode/report.mjs --plan <plan.json> --selections <selections.json>`. The bar is enforced in code: score at least 75, all essentials met, top 3 across all of a candidate's families, ranked by score with optional coverage as the tiebreak. Prints and writes `report.md` (company, role title, link per job; "No matches." when none) and `run-log.json`. Listed links are added to the candidate's seen cache. A candidate that already has a result for the run date is read back, not rescored, unless `--force`.

Give the user the report as-is. Do not offer to write to the sheet.

## Rules that are not negotiable

- Small companies and startups only (changed 2026-12-04, user directive, replaces the earlier no-size-limit rule). Size gate in `gate.mjs` (`MAX_COMPANY_EMPLOYEES = 200`). The free ATS pool is mostly large employers, so it rarely helps; prefer `--skip-ats`.

- Never pad. Fewer than 3 is correct; 0 is correct.
- 12 hours first, 24 hours the top. Hirebase only gives whole days, so its jobs can only qualify at 24 hours and only when the verified page date is today (UTC). Greenhouse, Ashby and Lever carry real timestamps and can qualify at 12 hours; Workday is date-only.
- Mass mode, its 48-hour window and the shared title table in `candidate-job-matcher` are untouched. The shortlist families live in `title-families.mjs`; fold them into the shared table only after a replay check of a saved raw pull shows identical results for the existing families.
- The link is the employer's own posting. Built In jobs with no resolvable ATS URL are dropped; Wellfound and LinkedIn jobs need an ATS lookup first (not automated here).
- Company blacklist, US-only, state exclusions, clearance and nationality are gates, not flags.
- Hirebase `hide_seen_jobs` is never keyed to a candidate on a shared pull. Exclusions in a shared query are the intersection across members; personal denylists run client-side.
- `keywords` rank, they never filter. Required skills are enforced only after retrieval.

## Tests

`node --test .claude/skills/shortlist-mode/shortlist.test.mjs` (offline, no credits).

## Known limits of this first version

- Title families are a code mirror of the shared table plus three new families; they can drift from the prose table.
- Hirebase pages that cannot be read (JS shells) are dropped, not rescued with a rendered fetch.
- The merge cost test uses a band-width proxy at plan time; the real `total_count` is shown at sizing time.
- A Hirebase metro pull sets city and region only; the source's default radius is not changed because the parameter is not documented in this repo.
- The ATS fetch covers only companies listed in `.temp/grokbot/sources.csv`.
