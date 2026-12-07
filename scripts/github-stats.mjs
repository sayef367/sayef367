#!/usr/bin/env node
// Generates assets/github-stats.svg: a frosted-glass GitHub stats card that
// matches the hero / about / tech-stack / footer cards in this repo.
//
// Runs daily in .github/workflows/github-stats.yml. To run locally:
//   GITHUB_TOKEN=<token> GITHUB_USER=sayef367 node scripts/github-stats.mjs

import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const OUT = new URL("../assets/github-stats.svg", import.meta.url);
const LANG_COUNT = 5;

// ---------------------------------------------------------------- data

async function gql(token, query, variables = {}) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": "github-stats-card",
    },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors) {
    throw new Error(`GitHub GraphQL ${res.status}: ${JSON.stringify(body.errors ?? body)}`);
  }
  return body.data;
}

const PROFILE_QUERY = `
query ($login: String!) {
  user(login: $login) {
    name
    login
    createdAt
    followers { totalCount }
    pullRequests { totalCount }
    openIssues: issues(states: OPEN) { totalCount }
    closedIssues: issues(states: CLOSED) { totalCount }
    repositoriesContributedTo(first: 1, contributionTypes: [COMMIT, ISSUE, PULL_REQUEST, REPOSITORY]) { totalCount }
    contributionsCollection {
      totalCommitContributions
      restrictedContributionsCount
      totalPullRequestReviewContributions
    }
  }
}`;

const REPOS_QUERY = `
query ($login: String!, $after: String) {
  user(login: $login) {
    repositories(first: 100, after: $after, ownerAffiliations: OWNER) {
      pageInfo { hasNextPage endCursor }
      nodes {
        isFork
        stargazerCount
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges { size node { name color } }
        }
      }
    }
  }
}`;

async function fetchRepos(token, login) {
  const repos = [];
  let after = null;
  do {
    const { user } = await gql(token, REPOS_QUERY, { login, after });
    repos.push(...user.repositories.nodes);
    after = user.repositories.pageInfo.hasNextPage ? user.repositories.pageInfo.endCursor : null;
  } while (after);
  return repos;
}

// One contributionsCollection per calendar year (the API caps a range at one year).
async function fetchCalendar(token, login, createdAt, now) {
  const fields = [];
  for (let y = new Date(createdAt).getUTCFullYear(); y <= now.getUTCFullYear(); y++) {
    const from = y === new Date(createdAt).getUTCFullYear() ? createdAt : `${y}-01-01T00:00:00Z`;
    const to = y === now.getUTCFullYear() ? now.toISOString() : `${y}-12-31T23:59:59Z`;
    fields.push(`y${y}: contributionsCollection(from: "${from}", to: "${to}") {
      contributionCalendar { weeks { contributionDays { date contributionCount } } }
    }`);
  }
  const { user } = await gql(token, `query ($login: String!) { user(login: $login) { ${fields.join("\n")} } }`, { login });
  const byDate = new Map();
  for (const year of Object.values(user)) {
    for (const week of year.contributionCalendar.weeks) {
      for (const day of week.contributionDays) byDate.set(day.date, day.contributionCount);
    }
  }
  return [...byDate].map(([date, count]) => ({ date, count })).sort((a, b) => a.date.localeCompare(b.date));
}

export function computeStreaks(days, today) {
  let total = 0;
  let first = null;
  let current = { len: 0, start: null, end: null };
  let longest = { ...current };
  for (const { date, count } of days) {
    if (date > today) break;
    total += count;
    if (count > 0) {
      first ??= date;
      if (current.len === 0) current.start = date;
      current.len++;
      current.end = date;
      if (current.len > longest.len) longest = { ...current };
    } else if (date !== today) {
      // A quiet *today* doesn't break the streak yet.
      current = { len: 0, start: null, end: null };
    }
  }
  return { total, first, current, longest };
}

// Same formula as github-readme-stats so the grade stays familiar.
export function calculateRank({ commits, prs, issues, reviews, stars, followers }) {
  const expCdf = (x) => 1 - 2 ** -x;
  const logNormCdf = (x) => x / (1 + x);
  const weighted = [
    [2, expCdf(commits / 250)],
    [3, expCdf(prs / 50)],
    [1, expCdf(issues / 25)],
    [1, expCdf(reviews / 2)],
    [4, logNormCdf(stars / 50)],
    [1, logNormCdf(followers / 10)],
  ];
  const totalWeight = weighted.reduce((s, [w]) => s + w, 0);
  const rank = 1 - weighted.reduce((s, [w, v]) => s + w * v, 0) / totalWeight;
  const thresholds = [1, 12.5, 25, 37.5, 50, 62.5, 75, 87.5, 100];
  const levels = ["S", "A+", "A", "A-", "B+", "B", "B-", "C+", "C"];
  return { level: levels[thresholds.findIndex((t) => rank * 100 <= t)], percentile: rank * 100 };
}

export function topLanguages(repos, count = LANG_COUNT) {
  const sizes = new Map();
  for (const repo of repos) {
    if (repo.isFork) continue;
    for (const { size, node } of repo.languages.edges) {
      const prev = sizes.get(node.name) ?? { name: node.name, color: node.color, size: 0 };
      prev.size += size;
      sizes.set(node.name, prev);
    }
  }
  const top = [...sizes.values()].sort((a, b) => b.size - a.size).slice(0, count);
  const sum = top.reduce((s, l) => s + l.size, 0) || 1;
  return top.map((l) => ({ name: l.name, color: l.color ?? "#94A3B8", percent: (l.size / sum) * 100 }));
}

async function fetchStats(token, login) {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const { user } = await gql(token, PROFILE_QUERY, { login });
  const [repos, days] = await Promise.all([
    fetchRepos(token, login),
    fetchCalendar(token, login, user.createdAt, now),
  ]);
  const cc = user.contributionsCollection;
  const stats = {
    stars: repos.reduce((s, r) => s + r.stargazerCount, 0),
    commits: cc.totalCommitContributions + cc.restrictedContributionsCount,
    prs: user.pullRequests.totalCount,
    issues: user.openIssues.totalCount + user.closedIssues.totalCount,
    reviews: cc.totalPullRequestReviewContributions,
    followers: user.followers.totalCount,
    contributedTo: user.repositoriesContributedTo.totalCount,
  };
  const streaks = computeStreaks(days, today);
  return {
    name: user.name || user.login,
    today,
    ...stats,
    rank: calculateRank(stats),
    languages: topLanguages(repos),
    totalContributions: streaks.total,
    firstContribution: streaks.first ?? user.createdAt.slice(0, 10),
    currentStreak: streaks.current,
    longestStreak: streaks.longest,
  };
}

// ---------------------------------------------------------------- render

const W = 840;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const num = (n) => n.toLocaleString("en-US");
const r1 = (n) => Math.round(n * 10) / 10;

function fmtDate(iso, today) {
  const sameYear = iso.slice(0, 4) === today.slice(0, 4);
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

function fmtRange(streak, today) {
  if (!streak.len) return "No streak yet";
  const start = fmtDate(streak.start, today);
  return streak.start === streak.end ? start : `${start} – ${fmtDate(streak.end, today)}`;
}

// Shared look: identical <style>/<defs> to the other cards in assets/.
function head(H, title, extraDefs) {
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<style>
    text { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif; }
    .mono { font-family: ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, 'Liberation Mono', monospace; }
    .shine { animation: shine 9s ease-in-out infinite; }
    @keyframes shine { 0% { transform: translateX(0); } 45%, 100% { transform: translateX(1300px); } }
    .pulse { transform-box: fill-box; transform-origin: center; animation: pulse 2s ease-out infinite; }
    @keyframes pulse { 0% { transform: scale(1); opacity: .7; } 100% { transform: scale(3.2); opacity: 0; } }
    .grow { transform-box: fill-box; transform-origin: 0 50%; animation: grow .7s cubic-bezier(.2,.8,.2,1) both; }
    @keyframes grow { from { transform: scaleX(0); } to { transform: scaleX(1); } }
    .rise { animation: rise .8s cubic-bezier(.2,.8,.2,1) both; }
    @keyframes rise { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
    .ring { animation: ring 1.4s cubic-bezier(.2,.8,.2,1) .3s both; }
    @keyframes ring { from { stroke-dasharray: 0 100; } }
    @media (prefers-reduced-motion: reduce) {
        .shine, .pulse, .grow, .rise, .ring { animation: none; }
    }
</style>
<defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#0B0821"/>
        <stop offset="0.55" stop-color="#120E33"/>
        <stop offset="1" stop-color="#071A2E"/>
    </linearGradient>
    <linearGradient id="glassFill" x1="0" y1="0" x2="0.35" y2="1">
        <stop offset="0" stop-color="#FFFFFF" stop-opacity="0.17"/>
        <stop offset="1" stop-color="#FFFFFF" stop-opacity="0.05"/>
    </linearGradient>
    <linearGradient id="glassStroke" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#FFFFFF" stop-opacity="0.6"/>
        <stop offset="0.3" stop-color="#FFFFFF" stop-opacity="0.14"/>
        <stop offset="0.7" stop-color="#FFFFFF" stop-opacity="0.06"/>
        <stop offset="1" stop-color="#FFFFFF" stop-opacity="0.32"/>
    </linearGradient>
    <linearGradient id="shineGrad" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#FFFFFF" stop-opacity="0"/>
        <stop offset="0.5" stop-color="#FFFFFF" stop-opacity="0.09"/>
        <stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
        <stop offset="0" stop-color="#61DAFB"/>
        <stop offset="0.5" stop-color="#A78BFA"/>
        <stop offset="1" stop-color="#F472B6"/>
    </linearGradient>
    <linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#61DAFB"/>
        <stop offset="0.55" stop-color="#A78BFA"/>
        <stop offset="1" stop-color="#F472B6"/>
    </linearGradient>
    <pattern id="dots" width="22" height="22" patternUnits="userSpaceOnUse">
        <circle cx="2" cy="2" r="1" fill="#FFFFFF" fill-opacity="0.07"/>
    </pattern>
    <filter id="orbBlur" x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="40"/></filter>
    <filter id="frost" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="26"/>
        <feColorMatrix type="saturate" values="1.35"/>
    </filter>
    <filter id="grain" x="0" y="0" width="100%" height="100%">
        <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="3" stitchTiles="stitch"/>
        <feColorMatrix type="saturate" values="0"/>
    </filter>
    <filter id="softShadow" x="-20%" y="-20%" width="140%" height="160%"><feGaussianBlur stdDeviation="16"/></filter>
    <filter id="glow" x="-100%" y="-100%" width="300%" height="300%"><feGaussianBlur stdDeviation="3.5"/></filter>
    ${extraDefs}
    <clipPath id="outer"><rect width="${W}" height="${H}" rx="28"/></clipPath>
</defs>`;
}

function glassPanel(id, x, y, w, h, H, shine = false) {
  return `
    <clipPath id="${id}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="22"/></clipPath>
    <rect x="${x + 6}" y="${y + 16}" width="${w - 12}" height="${h}" rx="22" fill="#000000" opacity="0.45" filter="url(#softShadow)"/>
    <g clip-path="url(#${id})">
        <rect width="${W}" height="100%" fill="url(#bg)"/>
        <use xlink:href="#orbs" filter="url(#frost)"/>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#glassFill)"/>
        <rect x="${x}" y="${y}" width="${w}" height="${h}" filter="url(#grain)" opacity="0.07"/>
        <ellipse cx="${r1(x + w * 0.3)}" cy="${y}" rx="${r1(w * 0.45)}" ry="${r1(Math.min(60, h * 0.35))}" fill="#FFFFFF" opacity="0.07" filter="url(#glow)"/>
        ${shine ? `<g class="shine"><rect x="-260" y="-16" width="170" height="${H + 32}" fill="url(#shineGrad)" transform="skewX(-20)"/></g>` : ""}
    </g>
    <rect x="${x + 0.6}" y="${y + 0.6}" width="${w - 1.2}" height="${h - 1.2}" rx="22" fill="none" stroke="url(#glassStroke)" stroke-width="1.2"/>`;
}

function panelHeader(x, y, w, icon, title, tag) {
  const right = x + w - 28;
  return `
    <rect x="${x + 28}" y="${y + 26}" width="34" height="34" rx="10.2" fill="#FFFFFF" fill-opacity="0.09" stroke="#FFFFFF" stroke-opacity="0.18"/>
    <text x="${x + 45}" y="${y + 49.84}" font-size="19" text-anchor="middle">${icon}</text>
    <text x="${x + 76}" y="${y + 49}" font-size="20" font-weight="700" fill="#F8FAFC">${title}</text>
    ${tag ? `<text class="mono" x="${right}" y="${y + 48}" font-size="11.5" fill="#94A3B8" text-anchor="end">${tag}</text>` : ""}
    <line x1="${x + 28}" y1="${y + 72}" x2="${right}" y2="${y + 72}" stroke="#FFFFFF" stroke-opacity="0.09"/>`;
}

function statsPanel(d, x, y, w, h) {
  const rows = [
    ["⭐", "Total Stars Earned", d.stars],
    ["📝", "Commits (last year)", d.commits],
    ["🔀", "Pull Requests", d.prs],
    ["🐞", "Issues Opened", d.issues],
    ["📦", "Contributed To (last year)", d.contributedTo],
  ];
  const bodyTop = y + 72;
  const pitch = 36;
  const startY = bodyTop + (h - 72 - (pitch * (rows.length - 1) + 26)) / 2;
  const valueX = x + 300;
  const rowSvg = rows
    .map(([icon, label, value], i) => {
      const ry = r1(startY + i * pitch);
      return `
    <g class="rise" style="animation-delay:${(0.1 + i * 0.08).toFixed(2)}s">
        <rect x="${x + 28}" y="${ry}" width="26" height="26" rx="8" fill="#FFFFFF" fill-opacity="0.09" stroke="#FFFFFF" stroke-opacity="0.18"/>
        <text x="${x + 41}" y="${r1(ry + 18)}" font-size="13.5" text-anchor="middle">${icon}</text>
        <text x="${x + 66}" y="${r1(ry + 18)}" font-size="14.5" fill="#CBD5E1">${label}</text>
        <text class="mono" x="${valueX}" y="${r1(ry + 18.5)}" font-size="15" font-weight="700" fill="#F8FAFC" text-anchor="end">${num(value)}</text>
    </g>`;
    })
    .join("");

  // Rank ring
  const cx = x + 384;
  const cy = r1(bodyTop + (h - 72) / 2 - 10);
  const r = 48;
  const progress = Math.max(0, Math.min(100, 100 - d.rank.percentile));
  const ring = `
    <line x1="${x + 326}" y1="${bodyTop + 20}" x2="${x + 326}" y2="${y + h - 24}" stroke="#FFFFFF" stroke-opacity="0.09"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="#FFFFFF" fill-opacity="0.04" stroke="#FFFFFF" stroke-opacity="0.09" stroke-width="9"/>
    ${progress > 0 ? `
    <circle class="ring" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="url(#ringGrad)" stroke-width="9" stroke-linecap="round" pathLength="100" stroke-dasharray="${r1(progress)} 100" transform="rotate(-90 ${cx} ${cy})" opacity="0.6" filter="url(#glow)"/>
    <circle class="ring" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="url(#ringGrad)" stroke-width="9" stroke-linecap="round" pathLength="100" stroke-dasharray="${r1(progress)} 100" transform="rotate(-90 ${cx} ${cy})"/>` : ""}
    <text x="${cx}" y="${cy + 11}" font-size="30" font-weight="800" fill="#F8FAFC" text-anchor="middle">${esc(d.rank.level)}</text>
    <text class="mono" x="${cx}" y="${cy + r + 28}" font-size="11" letter-spacing="1.5" fill="#94A3B8" text-anchor="middle">RANK</text>`;

  return panelHeader(x, y, w, "📊", "GitHub Stats", "~/stats") + rowSvg + ring;
}

function languagesPanel(d, x, y, w, h) {
  const langs = d.languages;
  const left = x + 28;
  const barW = w - 56;
  const bodyTop = y + 72;
  const pitch = 38;
  const block = pitch * (langs.length - 1) + 29;
  const first = bodyTop + (h - 72 - block) / 2 + 11;
  const rows = langs
    .map((l, i) => {
      const by = r1(first + i * pitch);
      const fill = Math.max(8, (barW * l.percent) / 100);
      const delay = (0.25 + i * 0.12).toFixed(2);
      return `
    <circle cx="${left + 5}" cy="${r1(by - 4.5)}" r="6.5" fill="${esc(l.color)}" opacity="0.55" filter="url(#glow)"/>
    <circle cx="${left + 5}" cy="${r1(by - 4.5)}" r="4.5" fill="${esc(l.color)}"/>
    <text x="${left + 18}" y="${by}" font-size="14" font-weight="600" fill="#F8FAFC">${esc(l.name)}</text>
    <text class="mono" x="${x + w - 28}" y="${by}" font-size="12" fill="#94A3B8" text-anchor="end">${l.percent.toFixed(2)}%</text>
    <rect x="${left}" y="${r1(by + 10)}" width="${barW}" height="8" rx="4" fill="#FFFFFF" fill-opacity="0.07" stroke="#FFFFFF" stroke-opacity="0.1"/>
    <rect class="grow" style="animation-delay:${delay}s" x="${left}" y="${r1(by + 10)}" width="${r1(fill)}" height="8" rx="4" fill="url(#seg)" opacity="0.65" filter="url(#glow)"/>
    <rect class="grow" style="animation-delay:${delay}s" x="${left}" y="${r1(by + 10)}" width="${r1(fill)}" height="8" rx="4" fill="url(#seg)"/>`;
    })
    .join("");
  const empty = langs.length
    ? ""
    : `<text x="${x + w / 2}" y="${bodyTop + (h - 72) / 2}" font-size="14" fill="#94A3B8" text-anchor="middle">No public code yet</text>`;
  return panelHeader(x, y, w, "🧬", "Top Languages") + rows + empty;
}

function streakPanel(d, x, y, w, h) {
  const colW = w / 3;
  const centers = [x + colW / 2, x + colW * 1.5, x + colW * 2.5].map(r1);
  const bodyTop = y + 72;
  const r = 34;
  const cy = bodyTop + 52;
  const labelY = cy + r + 30;
  const dateY = labelY + 20;
  const numY = cy + 11;

  const side = (cxPos, value, label, date, delay) => `
    <g class="rise" style="animation-delay:${delay}s">
        <text x="${cxPos}" y="${numY}" font-size="34" font-weight="800" fill="#F8FAFC" text-anchor="middle">${num(value)}</text>
        <text x="${cxPos}" y="${labelY}" font-size="14.5" fill="#CBD5E1" text-anchor="middle">${label}</text>
        <text class="mono" x="${cxPos}" y="${dateY}" font-size="11.5" fill="#94A3B8" text-anchor="middle">${esc(date)}</text>
    </g>`;

  const c = centers[1];
  const center = `
    <g mask="url(#fireCut)">
        <circle cx="${c}" cy="${cy}" r="${r}" fill="#FFFFFF" fill-opacity="0.04" stroke="url(#ringGrad)" stroke-width="6" opacity="0.6" filter="url(#glow)"/>
        <circle cx="${c}" cy="${cy}" r="${r}" fill="none" stroke="url(#ringGrad)" stroke-width="6"/>
    </g>
    <text x="${c}" y="${cy - r + 7}" font-size="20" text-anchor="middle">🔥</text>
    <text class="rise" style="animation-delay:.1s" x="${c}" y="${numY}" font-size="30" font-weight="800" fill="#F8FAFC" text-anchor="middle">${num(d.currentStreak.len)}</text>
    <text x="${c}" y="${labelY}" font-size="14.5" font-weight="700" fill="#61DAFB" text-anchor="middle">Current Streak</text>
    <text class="mono" x="${c}" y="${dateY}" font-size="11.5" fill="#94A3B8" text-anchor="middle">${esc(fmtRange(d.currentStreak, d.today))}</text>`;

  const seps = [x + colW, x + colW * 2]
    .map((sx) => `<line x1="${r1(sx)}" y1="${bodyTop + 20}" x2="${r1(sx)}" y2="${y + h - 22}" stroke="#FFFFFF" stroke-opacity="0.09"/>`)
    .join("\n    ");

  return (
    panelHeader(x, y, w, "🔥", "Contribution Streak", "~/streak") +
    `\n    ${seps}` +
    side(centers[0], d.totalContributions, "Total Contributions", `${fmtDate(d.firstContribution, "0000")} – Present`, "0.15") +
    center +
    side(centers[2], d.longestStreak.len, "Longest Streak", fmtRange(d.longestStreak, d.today), "0.2")
  );
}

export function renderSvg(d) {
  const P1 = { x: 24, y: 24, w: 480, h: 280 };
  const P2 = { x: 524, y: 24, w: 292, h: 280 };
  const P3 = { x: 24, y: 24 + 280 + 20, w: 792, h: 230 };
  const H = P3.y + P3.h + 24;

  const ringCy = P3.y + 72 + 52;
  const extraDefs = `
    <linearGradient id="seg" gradientUnits="userSpaceOnUse" x1="${P2.x + 28}" y1="0" x2="${P2.x + P2.w - 28}" y2="0">
        <stop offset="0" stop-color="#61DAFB"/>
        <stop offset="0.6" stop-color="#A78BFA"/>
        <stop offset="1" stop-color="#F472B6"/>
    </linearGradient>
    <mask id="fireCut" maskUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}">
        <rect width="${W}" height="${H}" fill="#FFFFFF"/>
        <circle cx="${P3.x + P3.w / 2}" cy="${ringCy - 34}" r="15" fill="#000000"/>
    </mask>`;

  const langText = d.languages.map((l) => `${l.name} ${l.percent.toFixed(1)}%`).join(", ");
  const title =
    `${d.name}'s GitHub stats: ${num(d.stars)} stars, ${num(d.commits)} commits in the last year, ` +
    `${num(d.prs)} pull requests, ${num(d.issues)} issues, contributed to ${num(d.contributedTo)} repositories, rank ${d.rank.level}. ` +
    `Top languages: ${langText || "none"}. ` +
    `${num(d.totalContributions)} total contributions, current streak ${d.currentStreak.len} days, longest streak ${d.longestStreak.len} days.`;

  const orbs = [
    `<circle cx="70" cy="90" r="150" fill="#61DAFB" fill-opacity="0.42"/>`,
    `<circle cx="470" cy="20" r="130" fill="#A78BFA" fill-opacity="0.45"/>`,
    `<circle cx="820" cy="150" r="150" fill="#3B82F6" fill-opacity="0.5"/>`,
    `<circle cx="230" cy="${H - 30}" r="150" fill="#A78BFA" fill-opacity="0.5"/>`,
    `<circle cx="700" cy="${H - 10}" r="160" fill="#F472B6" fill-opacity="0.42"/>`,
  ].join("");

  return `${head(H, title, extraDefs)}
<g clip-path="url(#outer)">
    <rect width="${W}" height="${H}" fill="url(#bg)"/>
    <rect width="${W}" height="${H}" fill="url(#dots)"/>
    <g id="orbs" filter="url(#orbBlur)">${orbs}</g>
    ${glassPanel("statsGlass", P1.x, P1.y, P1.w, P1.h, H, true)}
    ${glassPanel("langGlass", P2.x, P2.y, P2.w, P2.h, H)}
    ${glassPanel("streakGlass", P3.x, P3.y, P3.w, P3.h, H, true)}
    ${statsPanel(d, P1.x, P1.y, P1.w, P1.h)}
    ${languagesPanel(d, P2.x, P2.y, P2.w, P2.h)}
    ${streakPanel(d, P3.x, P3.y, P3.w, P3.h)}
</g>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="28" fill="none" stroke="#FFFFFF" stroke-opacity="0.08"/>
</svg>
`;
}

// ---------------------------------------------------------------- main

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const login = process.env.GITHUB_USER || process.env.GITHUB_REPOSITORY_OWNER;
  if (!token || !login) throw new Error("Set GITHUB_TOKEN and GITHUB_USER.");
  const data = await fetchStats(token, login);
  await writeFile(OUT, renderSvg(data));
  console.log(`Wrote ${OUT.pathname} for ${login}:`, JSON.stringify({ ...data, languages: data.languages.length }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
