'use strict';
// Task Center content rules (steps T2 to T5), pure functions only: validating the configuration an administrator saves, building what a member may SEE (never the answers), and grading what a member sends back.
// Nothing here touches money. The server decides pass or fail from its own seed and its own clock; the browser only displays the questions and sends answers.
// Honest limit: a game or ad that runs in a browser cannot be made impossible to automate. The protections are server-side grading, a minimum play time measured by the server clock, attempt limits, the member's daily Task Points limit and the
// activity budget; they reduce abuse, they do not remove it.
const LANGS = ['am', 'en', 'fr', 'es', 'ar'];
const GAMES = ['MATH', 'WORD', 'MEMORY', 'external'];
// 'external' is an HTML5 game in an iframe. Its score comes from the browser: the server can check timing, limits and the pass score, NOT that the game was really played.
const safeGameUrl = v => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > 500 || /[\s\\"'<>]/.test(s)) return null;
  if (s.startsWith('/')) return s.startsWith('//') ? null : s;
  try { const u = new URL(s); return u.protocol === 'https:' && !u.username && !u.password ? u.href : null; } catch (e) { return null; }
};
const SYMBOLS = ['🌳', '💧', '📚', '🌍', '🤝', '🍎', '☀️', '🐝', '🌱', '🎒', '🧠', '⭐'];
const PERIODS = ['ONCE', 'DAILY', 'WEEKLY'];
const rng = seed => { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const shuffle = (arr, r) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const loc = (v, lang) => v && typeof v === 'object' ? (v[lang] || v.en || Object.values(v)[0] || '') : String(v == null ? '' : v);
function validateConfig(verification, config, err) {
  const bad = m => { throw err('BAD_REQUEST', m); }, c = config && typeof config === 'object' && !Array.isArray(config) ? config : {}, out = {};
  const int = (v, lo, hi, d, what) => { const x = v === undefined || v === null ? d : v; if (!Number.isSafeInteger(x) || x < lo || x > hi) bad(`${what} must be a whole number from ${lo} to ${hi}`); return x; };
  const str = (v, lo, hi, what) => { if (typeof v !== 'string' || v.trim().length < lo || v.trim().length > hi) bad(`${what} must be ${lo} to ${hi} characters`); return v.trim(); };
  const i18nText = (v, lo, hi, what) => { if (typeof v === 'string') return str(v, lo, hi, what); if (!v || typeof v !== 'object' || Array.isArray(v)) bad(what + ' must be text or a text per language'); const o = {}; for (const [l, t] of Object.entries(v)) { if (!LANGS.includes(l)) bad('unsupported language ' + l); o[l] = str(t, lo, hi, what); } if (!Object.keys(o).length) bad(what + ' is empty'); return o; };
  out.period = c.period === undefined ? 'ONCE' : (PERIODS.includes(c.period) ? c.period : bad('period must be ONCE, DAILY or WEEKLY'));
  if (verification === 'EVIDENCE_REVIEW') return out;
  if (verification === 'SERVER_QUIZ') {
    if (!Array.isArray(c.questions) || c.questions.length < 3 || c.questions.length > 50) bad('a quiz needs 3 to 50 questions');
    out.questions = c.questions.map((q, i) => { const opts = Array.isArray(q && q.options) ? q.options : bad(`question ${i + 1} needs options`); if (opts.length < 2 || opts.length > 6) bad(`question ${i + 1} needs 2 to 6 options`);
      if (!Number.isSafeInteger(q.correct) || q.correct < 0 || q.correct >= opts.length) bad(`question ${i + 1} needs one correct option`); return { q: i18nText(q.q, 3, 500, `question ${i + 1}`), options: opts.map((o, k) => i18nText(o, 1, 200, `option ${k + 1} of question ${i + 1}`)), correct: q.correct }; });
    out.passScore = int(c.passScore, 1, 100, 70, 'passScore'); out.timeLimitS = c.timeLimitS == null ? null : int(c.timeLimitS, 30, 3600, null, 'timeLimitS'); out.maxAttemptsPerDay = int(c.maxAttemptsPerDay, 1, 20, 3, 'maxAttemptsPerDay');
    out.minSeconds = int(c.minSeconds, 0, 3600, Math.min(out.questions.length * 2, 120), 'minSeconds');
    if (c.lessons !== undefined) { if (!Array.isArray(c.lessons) || c.lessons.length > 20) bad('lessons must be a list of at most 20'); out.lessons = c.lessons.map((l, i) => ({ title: i18nText(l && l.title, 1, 150, `lesson ${i + 1} title`), body: i18nText(l && l.body, 1, 4000, `lesson ${i + 1} text`) })); }
    return out;
  }
  if (verification === 'SERVER_GAME') {
    if (!GAMES.includes(c.game)) bad('game must be one of ' + GAMES.join(', ')); out.game = c.game; out.passScore = int(c.passScore, 1, 100, 80, 'passScore'); out.maxAttemptsPerDay = int(c.maxAttemptsPerDay, 1, 20, 5, 'maxAttemptsPerDay');
    if (c.game === 'external') { out.gameUrl = safeGameUrl(c.gameUrl); if (!out.gameUrl) bad('gameUrl must be a path like /game.html or an https:// address'); out.minSeconds = int(c.minSeconds, 1, 3600, 10, 'minSeconds'); out.maxSeconds = int(c.maxSeconds, out.minSeconds + 5, 3600, Math.max(out.minSeconds + 60, 600), 'maxSeconds'); }
    if (c.game === 'MATH') out.rounds = int(c.rounds, 3, 30, 8, 'rounds'); if (c.game === 'MEMORY') out.pairs = int(c.pairs, 3, 12, 6, 'pairs');
    if (c.game === 'WORD') { out.rounds = int(c.rounds, 3, 20, 5, 'rounds'); if (!Array.isArray(c.words) || c.words.length < out.rounds || c.words.length > 200) bad('a word game needs at least as many words as rounds'); out.words = c.words.map((w, i) => { const s = str(w, 4, 20, `word ${i + 1}`); if (/\s/.test(s)) bad(`word ${i + 1} must be one word`); return s; }); }
    const n = out.rounds || out.pairs; if (n) out.minSeconds = int(c.minSeconds, 1, 3600, Math.ceil(n * (c.game === 'MEMORY' ? 3 : 2)), 'minSeconds'); if (n) out.maxSeconds = int(c.maxSeconds, out.minSeconds + 5, 3600, Math.max(out.minSeconds + 60, n * 30), 'maxSeconds'); return out;
  }
  if (verification === 'SPONSOR_AD') { out.title = str(c.title, 3, 120, 'ad title'); out.body = c.body ? str(c.body, 1, 1000, 'ad text') : ''; if (c.url) { const u = str(c.url, 8, 500, 'ad link'); if (!/^https:\/\/[^\s]+$/.test(u)) bad('the ad link must start with https://'); out.url = u; }
    out.minViewSeconds = int(c.minViewSeconds, 5, 120, 15, 'minViewSeconds'); out.maxAttemptsPerDay = int(c.maxAttemptsPerDay, 1, 10, 1, 'maxAttemptsPerDay'); return out; }
  if (verification === 'COMMUNITY_TARGET') { out.targetUnits = int(c.targetUnits, 2, 100000, undefined, 'targetUnits'); out.unitLabel = c.unitLabel ? str(c.unitLabel, 1, 60, 'unitLabel') : ''; return out; }
  throw err('BAD_REQUEST', 'unknown verification type');
}
// ---- what the member may see (the seed and the grader live on the server) ----
function quizBuild(cfg, seed) { const r = rng(seed), qs = shuffle(cfg.questions.map((q, i) => i), r); return qs.map(i => { const q = cfg.questions[i], op = shuffle(q.options.map((o, k) => k), r); return { orig: i, options: op }; }); }
function quizPublic(cfg, seed, lang) { return { lessons: (cfg.lessons || []).map(l => ({ title: loc(l.title, lang), body: loc(l.body, lang) })), passScore: cfg.passScore, timeLimitS: cfg.timeLimitS,
  questions: quizBuild(cfg, seed).map((b, j) => ({ id: j, q: loc(cfg.questions[b.orig].q, lang), options: b.options.map((k, p) => ({ id: p, text: loc(cfg.questions[b.orig].options[k], lang) })) })) }; }
function quizGrade(cfg, seed, answers) { const b = quizBuild(cfg, seed); if (!Array.isArray(answers) || answers.length !== b.length) return { passed: false, score: 0, reason: 'BAD_ANSWERS' };
  let ok = 0; b.forEach((x, j) => { const p = answers[j]; if (Number.isSafeInteger(p) && p >= 0 && p < x.options.length && x.options[p] === cfg.questions[x.orig].correct) ok++; });
  const score = Math.round(ok * 100 / b.length); return { passed: score >= cfg.passScore, score, reason: score >= cfg.passScore ? null : 'LOW_SCORE' }; }
function mathProblems(cfg, seed, difficulty) { const r = rng(seed), hi = difficulty === 'HARD' ? 99 : difficulty === 'MEDIUM' ? 30 : 12, ops = difficulty === 'EASY' ? ['+', '-'] : ['+', '-', '×'], out = [];
  for (let i = 0; i < cfg.rounds; i++) { const op = ops[Math.floor(r() * ops.length)]; let a = 1 + Math.floor(r() * hi), b = 1 + Math.floor(r() * (op === '×' ? Math.min(hi, 12) : hi)); if (op === '-' && b > a) [a, b] = [b, a]; out.push({ a, b, op, answer: op === '+' ? a + b : op === '-' ? a - b : a * b }); } return out; }
function scramble(word, r) { let s = word; for (let k = 0; k < 8 && s === word; k++) s = shuffle([...word], r).join(''); return s; }
function wordRounds(cfg, seed) { const r = rng(seed), picks = shuffle(cfg.words, r).slice(0, cfg.rounds); return picks.map(w => ({ word: w, scrambled: scramble(w, r) })); }
function memoryLayout(cfg, seed) { const r = rng(seed); return shuffle([...Array(cfg.pairs).keys()].flatMap(i => [i, i]), r).map(i => SYMBOLS[i % SYMBOLS.length]); }
function gamePublic(cfg, seed, difficulty) {
  if (cfg.game === 'external') return { game: 'external', gameUrl: cfg.gameUrl };
  if (cfg.game === 'MATH') return { game: 'MATH', problems: mathProblems(cfg, seed, difficulty).map((p, i) => ({ id: i, text: `${p.a} ${p.op} ${p.b}` })) };
  if (cfg.game === 'WORD') return { game: 'WORD', rounds: wordRounds(cfg, seed).map((w, i) => ({ id: i, scrambled: w.scrambled, length: w.word.length })) };
  return { game: 'MEMORY', cards: memoryLayout(cfg, seed).length, layout: memoryLayout(cfg, seed), maxMoves: cfg.pairs * 4 };
}
function gameGrade(cfg, seed, difficulty, body, elapsedS) {
  if (elapsedS < cfg.minSeconds) return { passed: false, score: 0, reason: 'TOO_FAST' };
  if (cfg.game === 'external') {
    const score = Math.max(0, Math.min(1e9, Math.floor(Number(body.score) || 0))), passed = body.passed !== false && score >= cfg.passScore;
    return { passed, score, reason: passed ? null : 'LOW_SCORE' };
  }
  if (cfg.game === 'MEMORY') { const lay = memoryLayout(cfg, seed), moves = Array.isArray(body.moves) ? body.moves : null; if (!moves || moves.length > cfg.pairs * 4) return { passed: false, score: 0, reason: 'BAD_ANSWERS' };
    const done = new Set(); for (const m of moves) { if (!Array.isArray(m) || m.length !== 2 || !m.every(x => Number.isSafeInteger(x) && x >= 0 && x < lay.length) || m[0] === m[1] || done.has(m[0]) || done.has(m[1])) return { passed: false, score: 0, reason: 'BAD_ANSWERS' }; if (lay[m[0]] === lay[m[1]]) { done.add(m[0]); done.add(m[1]); } }
    const score = Math.round(done.size / 2 * 100 / cfg.pairs); return { passed: done.size === lay.length, score, reason: done.size === lay.length ? null : 'LOW_SCORE' }; }
  const ans = body.answers; const key = cfg.game === 'MATH' ? mathProblems(cfg, seed, difficulty).map(p => String(p.answer)) : wordRounds(cfg, seed).map(w => w.word.toLowerCase());
  if (!Array.isArray(ans) || ans.length !== key.length) return { passed: false, score: 0, reason: 'BAD_ANSWERS' };
  const ok = key.filter((k, i) => String(ans[i] == null ? '' : ans[i]).trim().toLowerCase() === k).length, score = Math.round(ok * 100 / key.length); return { passed: score >= cfg.passScore, score, reason: score >= cfg.passScore ? null : 'LOW_SCORE' };
}
// the part of a configuration a member may see in the activity list (no questions, answers or words)
function publicConfig(verification, cfg, lang) {
  const o = { period: cfg.period };
  if (verification === 'SERVER_QUIZ') Object.assign(o, { questions: cfg.questions.length, passScore: cfg.passScore, timeLimitS: cfg.timeLimitS, maxAttemptsPerDay: cfg.maxAttemptsPerDay, hasLessons: !!(cfg.lessons && cfg.lessons.length) });
  if (verification === 'SERVER_GAME') Object.assign(o, { game: cfg.game, gameUrl: cfg.gameUrl, rounds: cfg.rounds || cfg.pairs, passScore: cfg.passScore, maxAttemptsPerDay: cfg.maxAttemptsPerDay });
  if (verification === 'SPONSOR_AD') Object.assign(o, { minViewSeconds: cfg.minViewSeconds, maxAttemptsPerDay: cfg.maxAttemptsPerDay });
  if (verification === 'COMMUNITY_TARGET') Object.assign(o, { targetUnits: cfg.targetUnits, unitLabel: cfg.unitLabel });
  return o;
}
module.exports = { LANGS, GAMES, PERIODS, validateConfig, quizPublic, quizGrade, gamePublic, gameGrade, publicConfig, rng, loc };
