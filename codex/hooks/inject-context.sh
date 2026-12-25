#!/bin/bash
# The prompt hook of the copy of the plugin that Claude Code has installed (see forward.mjs). With builtins only: every prompt waits for it.
LIST="${HOME-}/.claude/plugins/installed_plugins.json"
ROOT= HERE=
while IFS= read -r line || [[ -n $line ]]; do
  [[ $line != *'"memory-bank@memory-bank-dev"'* ]] || { HERE=1; line=${line#*'"memory-bank@memory-bank-dev"'}; }
  if [[ -n $HERE && $line == *'"installPath"'* ]]; then
    ROOT=${line#*'"installPath"'}; ROOT=${ROOT#*\"}; ROOT=${ROOT%%\"*}
    break
  fi
done 2>/dev/null < "$LIST"
if [[ ! -f "$ROOT/hooks/inject-context.sh" ]]; then
  echo "memory-bank: the plugin of Claude Code was not found through $LIST" >&2
  exit 1 # said by Codex, and the prompt goes on
fi
export CLAUDE_PLUGIN_ROOT="$ROOT" MEMORY_BANK_CLIENT=codex MEMORY_BANK_INJECT_HOOK_BUDGET_MS=8000
. "$ROOT/hooks/inject-context.sh"
