#!/usr/bin/env bash
# Refuses a commit that carries a credential.
#
# Pattern-based rather than a list of this project's actual keys, so the script
# itself is safe to commit and keeps working when a key is rotated. Install it:
#
#   ln -sf ../../scripts/scan-secrets.sh .git/hooks/pre-commit
#
# Git hooks are not versioned, so each clone installs it once. CI runs the same
# script over the whole history.

set -euo pipefail

# What a credential looks like, not what ours are.
PATTERNS=(
  'sk-proj-[A-Za-z0-9_-]{16,}'          # OpenAI project keys
  'sk-[A-Za-z0-9]{32,}'                 # OpenAI legacy keys
  'sk_[a-z0-9]{6,}_[A-Za-z0-9]{16,}'    # Sarvam subscription keys
  'api-subscription-key:[[:space:]]*[A-Za-z0-9]'
  'Authorization:[[:space:]]*Bearer[[:space:]]+[A-Za-z0-9_-]{20,}'
  '(BOLNET_TOOL_TOKEN|DATAGOV_API_KEY|OPENAI_API_KEY|SARVAM_API_KEY)=[^[:space:]"'"'"']+'
  'AKIA[0-9A-Z]{16}'                    # AWS access key ids
  '-----BEGIN[A-Z ]*PRIVATE KEY-----'
)

# Staged content only, and only what is being added.
staged=$(git diff --cached --diff-filter=ACM -U0 | grep '^+' || true)

if [ -z "$staged" ]; then
  exit 0
fi

found=0
for pattern in "${PATTERNS[@]}"; do
  if match=$(printf '%s\n' "$staged" | grep -nEo -e "$pattern" | head -3); then
    if [ -n "$match" ]; then
      # Report that something matched and where, never the value itself.
      echo "refusing the commit: staged content matches a credential pattern" >&2
      echo "  pattern: $pattern" >&2
      echo "  matches: $(printf '%s\n' "$match" | wc -l | tr -d ' ') (values withheld)" >&2
      found=1
    fi
  fi
done

if [ "$found" -ne 0 ]; then
  echo >&2
  echo "Put the value in .env (gitignored) or the platform's secret store." >&2
  echo "If this is a false positive, commit with --no-verify and say why." >&2
  exit 1
fi

exit 0
