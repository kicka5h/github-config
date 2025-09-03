// configure.js
// Plan/Apply org-wide GitHub settings from repos.yml
// Usage:
//   GITHUB_TOKEN=*** ORG=my-org node configure.js --plan
//   GITHUB_TOKEN=*** ORG=my-org node configure.js --apply
// (If ORG is unset, your personal account is targeted.)

import fs from "fs";
import process from "process";
import YAML from "yaml";
import { Octokit } from "@octokit/rest";
import { throttling } from "@octokit/plugin-throttling";

const TokenOctokit = Octokit.plugin(throttling);
const octokit = new TokenOctokit({
  auth: process.env.GITHUB_TOKEN,
  userAgent: "github-config/0.2.0",
  throttle: {
    onRateLimit: (retryAfter, options) => {
      console.warn(`Rate limit: ${options.method} ${options.url} → retry in ${retryAfter}s`);
      return true;
    },
    onSecondaryRateLimit: () => true
  }
});

const args = new Set(process.argv.slice(2));
const APPLY = args.has("--apply");
const PLAN  = args.has("--plan") || !APPLY;
const CONFIG_PATH = "repos.yml";
if (!process.env.GITHUB_TOKEN) {
  console.error("❌ GITHUB_TOKEN is required (fine-scoped PAT or GitHub App token).");
  process.exit(1);
}
if (!fs.existsSync(CONFIG_PATH)) {
  console.error(`❌ Missing ${CONFIG_PATH}`);
  process.exit(1);
}

const cfg = YAML.parse(fs.readFileSync(CONFIG_PATH, "utf8")) || {};
const defaults = cfg.defaults || {};
const overrides = cfg.overrides || {};
const exclusions = cfg.exclusions || {};
const topicsMode = defaults.topics_mode === "replace" ? "replace" : "merge";

const me = await octokit.users.getAuthenticated();
const myLogin = me.data.login;
const ORG = process.env.ORG || null;
const owner = ORG || myLogin;

console.log(`🔑 Acting as: ${myLogin} | Target owner: ${owner} | Mode: ${APPLY ? "APPLY" : "PLAN"}`);

function merged(a = {}, b = {}) { return { ...a, ...b }; }
function orNull(v) { return v === undefined ? null : v; }

function excluded(repo) {
  if (exclusions.skip_archived && repo.archived) return true;
  if (exclusions.skip_forks && repo.fork) return true;
  if (Array.isArray(exclusions.name_regex)) {
    for (const rx of exclusions.name_regex) {
      if (new RegExp(rx).test(repo.name)) return true;
    }
  }
  return false;
}

async function listTargetRepos() {
  if (ORG) {
    return await octokit.paginate(octokit.repos.listForOrg, {
      org: ORG, type: "all", per_page: 100
    });
  }
  // Personal account
  const all = await octokit.paginate(octokit.repos.listForAuthenticatedUser, {
    visibility: "all", affiliation: "owner", per_page: 100
  });
  return all.filter(r => r.owner?.login === myLogin);
}

async function ensureRepoSettings(owner, repo, want, current) {
  const payload = {
    owner, repo,
    has_issues: want.has_issues,
    has_projects: want.has_projects,
    has_wiki: want.has_wiki,
    delete_branch_on_merge: want.delete_branch_on_merge,
    allow_squash_merge: want.allow_squash_merge,
    allow_merge_commit: want.allow_merge_commit,
    allow_rebase_merge: want.allow_rebase_merge
  };
  if (want.default_branch) payload.default_branch = want.default_branch;
  if (want.visibility) payload.private = want.visibility !== "public";

  // Plan output
  if (PLAN) {
    console.log(`↻ repo settings (${owner}/${repo})`);
  }
  if (APPLY) {
    await octokit.repos.update(payload);
  }
}

async function ensureTopics(owner, repo, wantTopics, mode) {
  if (!Array.isArray(wantTopics)) return;
  let topics = wantTopics;
  if (mode === "merge") {
    const existing = await octokit.repos.getAllTopics({ owner, repo });
    const set = new Set([...(existing.data.names || []), ...wantTopics]);
    topics = [...set];
  }
  console.log(`↻ topics: ${owner}/${repo} ← [${topics.join(", ")}]`);
  if (APPLY) await octokit.repos.replaceAllTopics({ owner, repo, names: topics });
}

async function ensureSecurity(owner, repo, sec) {
  if (!sec) return;
  try {
    if (sec.vulnerability_alerts) {
      console.log(`↻ enable Dependabot alerts: ${owner}/${repo}`);
      if (APPLY) await octokit.request("PUT /repos/{owner}/{repo}/vulnerability-alerts", { owner, repo });
    }
  } catch (e) { console.warn(`⚠️ vuln alerts: ${e.message}`); }
  try {
    if (sec.secret_scanning || sec.secret_scanning_push_protection || sec.dependabot_security_updates) {
      console.log(`↻ enable security & analysis: ${owner}/${repo}`);
      if (APPLY) {
        await octokit.request("PATCH /repos/{owner}/{repo}", {
          owner, repo,
          security_and_analysis: {
            secret_scanning: sec.secret_scanning ? { status: "enabled" } : undefined,
            secret_scanning_push_protection: sec.secret_scanning_push_protection ? { status: "enabled" } : undefined,
            dependabot_security_updates: sec.dependabot_security_updates ? { status: "enabled" } : undefined
          }
        });
      }
    }
  } catch (e) { console.warn(`⚠️ security_and_analysis: ${e.message}`); }
}

async function ensureBranchProtection(owner, repo, repoDefaultBranch, bp) {
  if (!bp) return;
  const branch = bp.pattern || repoDefaultBranch || "main";
  const payload = {
    owner, repo, branch,
    enforce_admins: !!bp.enforce_admins,
    required_status_checks: bp.required_status_checks
      ? {
          strict: !!bp.required_status_checks.strict,
          contexts: bp.required_status_checks.contexts || []
        }
      : null,
    required_pull_request_reviews: bp.required_pull_request_reviews
      ? {
          dismiss_stale_reviews: !!bp.required_pull_request_reviews.dismiss_stale_reviews,
          require_code_owner_reviews: !!bp.required_pull_request_reviews.require_code_owner_reviews,
          required_approving_review_count: bp.required_pull_request_reviews.required_approving_review_count ?? 1,
          require_last_push_approval: !!bp.required_pull_request_reviews.require_last_push_approval
        }
      : null,
    restrictions: orNull(bp.restrictions)
  };
  console.log(`↻ branch protection: ${owner}/${repo}@${branch}`);
  if (APPLY) {
    try {
      await octokit.repos.updateBranchProtection(payload);
    } catch (e) {
      console.warn(`⚠️ branch protection (${branch}): ${e.message}`);
    }
  }
}

async function ensureTeamPerms(org, owner, repo, wantTeams = [], exact = false) {
  if (!org) return;
  const want = (wantTeams || []).filter(t => t.team && t.permission);
  // Apply / update wanted
  for (const t of want) {
    console.log(`↻ team perm: ${org}/${t.team} -> ${owner}/${repo} (${t.permission})`);
    if (APPLY) {
      try {
        await octokit.teams.addOrUpdateRepoPermissionsInOrg({
          org, team_slug: t.team, owner, repo, permission: t.permission
        });
      } catch (e) { console.warn(`⚠️ team perm: ${e.message}`); }
    }
  }
  // Optionally remove extras
  if (exact) {
    try {
      const existing = await octokit.teams.listForRepoInOrg({ org, owner, repo, per_page: 100 });
      const keep = new Set(want.map(w => w.team));
      for (const team of existing.data) {
        if (!keep.has(team.slug)) {
          console.log(`↻ remove team: ${org}/${team.slug} from ${owner}/${repo}`);
          if (APPLY) {
            await octokit.teams.removeRepoInOrg({ org, team_slug: team.slug, owner, repo });
          }
        }
      }
    } catch (e) { console.warn(`⚠️ list/remove teams: ${e.message}`); }
  }
}

(async () => {
  const repos = (await listTargetRepos()).filter(r => !excluded(r));
  console.log(`📦 Discovered ${repos.length} repos to manage.`);

  for (const r of repos) {
    const name = r.name;
    const ov = overrides[name] || {};
    const wantSettings = merged(defaults.settings, ov.settings);
    const wantSecurity = merged(defaults.security, ov.security);
    const wantTopics = ov.topics || defaults.topics || [];
    const wantBP = merged(defaults.branch_protection, ov.branch_protection);
    const wantTeams = (defaults.teams || []).concat(ov.teams || []);
    const enforceTeamsExact = ov.enforce_teams_exact ?? defaults.enforce_teams_exact ?? false;

    console.log(`\n=== ${owner}/${name} ===`);
    await ensureRepoSettings(owner, name, wantSettings, r);
    await ensureTopics(owner, name, wantTopics, topicsMode);
    await ensureSecurity(owner, name, wantSecurity);
    await ensureBranchProtection(owner, name, r.default_branch, wantBP);
    await ensureTeamPerms(ORG, owner, name, wantTeams, enforceTeamsExact);
  }

  console.log(`\n✅ Completed (${APPLY ? "applied" : "plan only"}).`);
})().catch(e => {
  console.error("❌ Fatal:", e);
  process.exit(1);
});