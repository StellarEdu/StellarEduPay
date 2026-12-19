#!/usr/bin/env bash
# Apply branch protection to `main` with the required CI status checks (#2179).
#
# Branch protection lives in repository settings, not in the tree, so a
# repository admin has to run this once (and again whenever the list of
# required checks changes):
#
#   gh auth login            # as a repository admin
#   scripts/apply-branch-protection.sh [owner/repo] [branch]
#
# The check names below are the `name:` of each job in
# .github/workflows/ci.yml (GitHub matches required checks by job name).
# Keep them in step with CONTRIBUTING.md → "Required CI checks".
set -euo pipefail

REPO="${1:-StellarEdu/StellarEduPay}"
BRANCH="${2:-main}"

REQUIRED_CHECKS=(
  "Smoke (boots + parses)"
  "Syntax check (node --check)"
  "Lockfile sync"
  "Build frontend"
  "Lint frontend"
  "test"
  "coverage"
  "Dependency security audit"
  "Validate migration numbering"
  "Route manifest and frontend API contract"
)

contexts=$(printf '%s\n' "${REQUIRED_CHECKS[@]}" | jq -R . | jq -s .)

payload=$(jq -n --argjson contexts "$contexts" '{
  required_status_checks: { strict: true, contexts: $contexts },
  enforce_admins: true,
  required_pull_request_reviews: { required_approving_review_count: 1, dismiss_stale_reviews: true },
  restrictions: null,
  required_linear_history: false,
  allow_force_pushes: false,
  allow_deletions: false
}')

echo "Applying branch protection to $REPO@$BRANCH with required checks:"
printf '  - %s\n' "${REQUIRED_CHECKS[@]}"

printf '%s' "$payload" | gh api --method PUT \
  -H "Accept: application/vnd.github+json" \
  "repos/$REPO/branches/$BRANCH/protection" \
  --input - >/dev/null

echo "Done. Verify under Settings → Branches → $BRANCH."
