// title-families.mjs
//
// Fixed title-family rules for shortlist mode (see .temp/shortlist-mode-spec-v3.md,
// section 2). This is a code mirror of the Software Engineer family table in
// candidate-job-matcher's SKILL.md Step 2 (Full Stack reaches outward to
// Frontend/Backend/generic; Frontend, Backend and Mobile are isolated), extended
// with the three families that table does not have yet: AI, Systems/Firmware and
// Engineering Manager. It is deliberately a separate module so the shared prose
// table that mass mode uses is not touched; fold these rules into that table
// only after the mass-mode replay check described in the spec.

export const FAMILIES = ['Frontend', 'Backend', 'Full-stack', 'Mobile', 'AI', 'Systems/Firmware', 'Engineering Manager', 'Data Engineering'];

// Which job tags each candidate family accepts.
const ACCEPTS = {
    Frontend: ['frontend', 'generic'],
    Backend: ['backend', 'generic'],
    'Full-stack': ['fullstack', 'frontend', 'backend', 'generic'],
    Mobile: ['mobile', 'generic'],
    AI: ['ai'],
    'Systems/Firmware': ['systems'],
    'Engineering Manager': ['em'],
    'Data Engineering': ['dataeng'],
};

const TAGS = {
    frontend: /\b(front[ -]?end|ui engineer|ui developer|web ui)\b/i,
    backend: /\b(back[ -]?end|server[ -]?side|api engineer)\b/i,
    fullstack: /\bfull[ -]?stack\b/i,
    mobile: /\b(mobile|ios|android|react native)\b/i,
    ai: /(\bai\b|\ba\.i\.|artificial intelligence|\bllm\b|generative|\bgen ?ai\b|applied ai|\bagentic\b)/i,
    systems: /\b(firmware|embedded|device driver|kernel|bsp|low[- ]level|systems? software|systems? programmer)\b/i,
    dataeng: /\b(data (engineer|platform engineer|infrastructure engineer)|analytics engineer|etl (developer|engineer))\b/i,
    em: /\b(engineering manager|manager,? (software )?engineering|software (development|engineering) manager|head of engineering|director,? (of )?(software )?engineering|vp,? (of )?engineering)\b/i,
};

// A bare "Developer" or "Engineer" only counts as a software title when it leads
// the title (optionally after a seniority word); "Developer Marketing Manager" and
// "Developer Relations" are not software roles.
const BASE_NOUN = /\b(software (engineer|developer)|web developer|application developer|programmer|swe|sde)\b|^((senior|sr\.?|staff|lead|principal|junior|jr\.?|mid-level)[ ,]+)*(engineer|developer)\b/i;

// Different fields, not specializations: the disambiguation list applies to the
// whole title, including compound titles ("Platform Software Engineer").
const DISAMBIGUATION = [
    [/\bdata (engineer|scientist|analyst|platform)\b|\banalytics engineer\b/i, 'data'],
    [/\b(machine learning|ml|mlops|deep learning|research|applied) (engineer|scientist)\b|\b(ml|machine learning|model training|computer vision|nlp)\b/i, 'ml-or-research'],
    [/\b(qa|quality|sdet|test(ing)? (engineer|automation)|test automation)\b/i, 'qa'],
    [/\b(security|appsec|cyber|penetration)\b/i, 'security'],
    [/\b(network|telecom|wireless)\b/i, 'network'],
    [/\b(devops|sre|site reliability|platform engineer|infrastructure|cloud engineer|release engineer|production engineer)\b|\bplatform software engineer\b/i, 'devops-platform'],
    [/\b(mechanical|electrical|civil|chemical|hardware|manufacturing|process|industrial|structural)\b/i, 'other-engineering'],
    [/\b(sales|solutions?|support|customer|field|forward deployed|technical account|implementation|professional services)\b/i, 'sales-support'],
    [/\b(game|graphics|gameplay|unity|unreal)\b/i, 'game-graphics'],
    [/\b(product|program|project|technical program) manager\b/i, 'other-manager'],
    [/\b(marketing|advocate|advocacy|relations|evangelist|recruit(er|ing)|designer|writer|account (executive|manager)|partnerships?|community)\b/i, 'non-engineering'],
];

// Classifies one job title. Returns { tags, excluded } where `excluded` is the
// disambiguation reason (or null). An Engineering Manager title is isolated from
// every individual-contributor family, so it skips the IC exclusions that would
// otherwise catch words like "platform" or "data".
export function classifyTitle(title) {
    const t = String(title || '');
    if (TAGS.em.test(t)) return { tags: ['em'], excluded: null };
    const tags = [];
    for (const tag of ['frontend', 'backend', 'fullstack', 'mobile', 'ai', 'systems', 'dataeng']) if (TAGS[tag].test(t)) tags.push(tag);
    let excluded = null;
    for (const [re, reason] of DISAMBIGUATION) {
        if (!re.test(t)) continue;
        // "AI Engineer" must survive its own name; "ml-or-research" still excludes it.
        excluded = reason;
        break;
    }
    if (!tags.length && BASE_NOUN.test(t)) tags.push('generic');
    return { tags, excluded };
}

export function titleMatchesFamilies(title, families) {
    const { tags, excluded } = classifyTitle(title);
    // Data Engineer titles are a field of their own: excluded for everyone except a Data Engineering candidate.
    if (excluded === 'data' && tags.includes('dataeng') && families.includes('Data Engineering')) return { ok: true, reason: null, tags };
    if (excluded) return { ok: false, reason: `title excluded (${excluded})`, tags };
    const ok = families.some((f) => (ACCEPTS[f] || []).some((tag) => tags.includes(tag)));
    return { ok, reason: ok ? null : 'title outside candidate families', tags };
}

// Maps a role title (from a candidate's own experience) to families. A generic
// title with no specialization maps to whichever specializations the role's own
// text and skills mostly show; if the evidence does not clearly point one way
// the caller gets `unclear: true` and must report it, not guess.
export function familiesForRole(title, evidenceText = '') {
    const { tags, excluded } = classifyTitle(title);
    if (tags.includes('em')) return { families: ['Engineering Manager'], unclear: false };
    const out = new Set();
    if (tags.includes('fullstack')) out.add('Full-stack');
    if (tags.includes('frontend')) out.add('Frontend');
    if (tags.includes('backend')) out.add('Backend');
    if (tags.includes('mobile')) out.add('Mobile');
    if (tags.includes('systems')) out.add('Systems/Firmware');
    // "AI full-stack" keeps the candidate in Full-stack, not AI.
    if (tags.includes('ai') && !tags.includes('fullstack') && !excluded) out.add('AI');
    if (out.size) return { families: [...out], unclear: false };
    if (excluded) return { families: [], unclear: false };
    if (!tags.includes('generic')) return { families: [], unclear: false };
    const text = String(evidenceText);
    const score = (re) => (text.match(re) || []).length;
    const front = score(/\b(react|vue|angular|css|html|frontend|front[- ]end|ui)\b/gi);
    const back = score(/\b(backend|back[- ]end|api|apis|microservices?|kafka|postgres|sql|java|go|golang|python|kotlin|distributed|grpc|aws|search)\b/gi);
    const total = front + back;
    if (total < 3) return { families: [], unclear: true };
    if (front && back && Math.min(front, back) / Math.max(front, back) >= 0.5) return { families: ['Full-stack'], unclear: false };
    if (back >= front * 2) return { families: ['Backend', 'Full-stack'], unclear: false };
    if (front >= back * 2) return { families: ['Frontend', 'Full-stack'], unclear: false };
    return { families: [], unclear: true };
}

// Hirebase job_titles entries per family: full role-level phrases (narrow
// fragments such as "backend" under-return). Exclusions are single words with a
// "-" prefix; only words every member of a shared pull rejects go in the pull.
const QUERY_TITLES = {
    Frontend: ['Frontend Engineer', 'Front End Engineer', 'Frontend Developer', 'Software Engineer', 'UI Engineer'],
    Backend: ['Backend Engineer', 'Back End Engineer', 'Backend Software Engineer', 'Backend Developer', 'Software Engineer', 'Software Developer'],
    'Full-stack': ['Full Stack Engineer', 'Fullstack Engineer', 'Full Stack Developer', 'Full Stack Software Engineer', 'Software Engineer'],
    Mobile: ['Mobile Engineer', 'iOS Engineer', 'Android Engineer', 'Mobile Developer', 'React Native Engineer'],
    AI: ['AI Engineer', 'Applied AI Engineer', 'Generative AI Engineer', 'LLM Engineer', 'AI Software Engineer'],
    'Systems/Firmware': ['Firmware Engineer', 'Embedded Software Engineer', 'Systems Software Engineer', 'Device Driver Engineer', 'Kernel Engineer'],
    'Data Engineering': ['Data Engineer', 'Senior Data Engineer', 'Analytics Engineer', 'Data Platform Engineer', 'ETL Developer'],
    'Engineering Manager': ['Engineering Manager', 'Software Engineering Manager', 'Manager, Software Engineering', 'Director of Engineering', 'Head of Engineering'],
};

const IC_EXCLUDES = ['-data', '-qa', '-security', '-network', '-devops', '-sre', '-mechanical', '-electrical', '-sales', '-support', '-solutions'];
const AI_EXTRA_EXCLUDES = ['-machine learning', '-research'];

export function queryTitles(family) {
    const titles = QUERY_TITLES[family] || [];
    const excludes = family === 'Engineering Manager' ? [] : [...(family === 'Data Engineering' ? IC_EXCLUDES.filter((x) => x !== '-data') : IC_EXCLUDES), ...(family === 'AI' ? AI_EXTRA_EXCLUDES : [])];
    return { include: titles, exclude: excludes };
}

// Seniority words that rule a title out for a given candidate, by total years.
export function seniorityExcludes(years, family) {
    if (family === 'Engineering Manager') return [];
    const out = [];
    if (years >= 3) out.push('-intern', '-junior', '-associate');
    if (years < 8) out.push('-principal', '-distinguished');
    if (years < 6) out.push('-staff');
    return out;
}

export function titleSeniorityOk(title, years, family) {
    if (family === 'Engineering Manager') return true;
    const t = String(title || '');
    if (years >= 3 && /\b(intern|internship|junior|jr\.?|associate|entry[- ]level|new grad)\b/i.test(t)) return false;
    if (years < 8 && /\b(principal|distinguished|fellow)\b/i.test(t)) return false;
    if (years < 6 && /\bstaff\b/i.test(t)) return false;
    return true;
}
