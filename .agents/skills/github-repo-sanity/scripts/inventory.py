#!/usr/bin/env python3
"""Read-only GitHub repository inventory. Requires an authenticated gh CLI."""
import argparse
import json
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote


def read(endpoint, projection=".", *, pages=False):
    # Project on each page so raw secret alerts and private file contents never
    # enter the report. gh prints one JSON value per line, across all pages.
    cmd = ["gh", "api", "--method", "GET", endpoint]
    if pages:
        cmd += ["--paginate", "-f", "per_page=100"]
    cmd += ["--jq", "(" + projection + ") | @json"]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode:
        lines = result.stderr.strip().splitlines()
        return {"unavailable": lines[0] if lines else "GitHub API request failed"}
    rows = [json.loads(line) for line in result.stdout.splitlines() if line]
    return rows if pages else (rows[0] if rows else True)


def inspect(repo):
    root = "repos/" + repo["full_name"]
    branch = quote(repo["default_branch"], safe="")
    sha = read(root + "/commits/" + branch, ".sha")
    data = dict(repo, sha=sha)
    singles = {
        "security_and_analysis": ("", ".security_and_analysis"),
        "classic_protection": ("/branches/" + branch + "/protection",
                               "{allow_force_pushes,allow_deletions,required_status_checks,enforce_admins}"),
        "community": ("/community/profile", ".files | with_entries(.value |= (. != null))"),
        "private_reporting": ("/private-vulnerability-reporting", ".enabled"),
        "codeql_default_setup": ("/code-scanning/default-setup", "{state,languages}"),
        "dependabot_alerts_enabled": ("/vulnerability-alerts", "."),
        "security_updates": ("/automated-security-fixes", "{enabled,paused}"),
    }
    for key, (path, projection) in singles.items():
        data[key] = read(root + path, projection)
    lists = {
        "effective_rules": ("/rules/branches/" + branch, ".[] | {type,ruleset_id,parameters}"),
        "dependabot": ("/dependabot/alerts?state=open",
                       ".[] | {number,ghsa:.security_advisory.ghsa_id,severity:.security_advisory.severity,package:.dependency.package.name,manifest:.dependency.manifest_path}"),
        "code_scanning": ("/code-scanning/alerts?state=open",
                          ".[] | {number,tool:.tool.name,rule:.rule.id,ref:.most_recent_instance.ref,commit:.most_recent_instance.commit_sha}"),
        "secret_scanning": ("/secret-scanning/alerts?state=open",
                            ".[] | {number,secret_type}"),
        "open_prs": ("/pulls?state=open", ".[] | {number,head:.head.ref,base:.base.ref}"),
        "workflows": ("/actions/workflows", ".workflows[] | {path,state}"),
    }
    if isinstance(sha, str):
        lists["head_checks"] = ("/commits/" + sha + "/check-runs",
                                ".check_runs[] | {name,app:.app.slug,status,conclusion,html_url}")
    else:
        data["head_checks"] = {"unavailable": "Default-branch commit unavailable"}
    for key, (path, projection) in lists.items():
        data[key] = read(root + path, projection, pages=True)
    return data


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("owner", help="authenticated personal account or accessible organization")
    parser.add_argument("--repo", action="append", help="limit inventory to this owned repository (repeatable)")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9-]+", args.owner):
        parser.error("invalid GitHub owner")
    viewer = read("user", ".login")
    if not isinstance(viewer, str):
        parser.exit(1, "GitHub authentication failed: " + str(viewer) + "\n")
    if viewer.casefold() == args.owner.casefold():
        source = "user/repos?affiliation=owner"
    else:
        source = "orgs/" + args.owner + "/repos?type=all"
    repos = read(source, ".[] | {full_name,owner:.owner.login,visibility,archived,fork,default_branch,description,topics,homepage,license:.license.spdx_id}", pages=True)
    if not isinstance(repos, list):
        parser.exit(1, "Unable to enumerate owned repositories: " + str(repos) + "\n")
    repos = [r for r in repos if r["owner"].casefold() == args.owner.casefold()]
    if args.repo:
        names = {r.casefold() for r in args.repo}
        repos = [r for r in repos if r["full_name"].split("/")[1].casefold() in names]
        if len(repos) != len(names):
            parser.error("at least one requested repository is missing from the authenticated inventory")
    with ThreadPoolExecutor(max_workers=3) as pool:
        json.dump(list(pool.map(inspect, repos)), sys.stdout, indent=2)
    print()


if __name__ == "__main__":
    main()
