#!/bin/bash

set -euo pipefail

printf 'Publishing all packages in dependency order...\n'

# Core package must be published before plugins that depend on @stacksjs/rpx.
PACKAGE_DIRS=()
if [[ -d "packages/rpx" ]]; then
  PACKAGE_DIRS+=("packages/rpx")
fi
for dir in packages/*/; do
  dir="${dir%/}"
  if [[ -d "$dir" && "$dir" != "packages/rpx" ]]; then
    PACKAGE_DIRS+=("$dir")
  fi
done

for dir in "${PACKAGE_DIRS[@]}"; do
  package_name=$(basename "$dir")
  package_json="$dir/package.json"

  if [[ ! -f "$package_json" ]]; then
    echo "Skipping $package_name (no package.json)"
    continue
  fi

  echo "----------------------------------------"
  echo "Processing $package_name..."

  # Check if package is private (fail closed on parse errors; pass path via argv)
  if command -v bun >/dev/null 2>&1; then
    is_private=$(bun -e 'const fs = require("node:fs"); const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(pkg.private === true ? "true" : "false");' "$package_json")
  elif command -v jq >/dev/null 2>&1; then
    is_private=$(jq -e -r 'if .private == true then "true" else "false" end' "$package_json")
  else
    echo "Error: bun or jq is required to safely inspect $package_json" >&2
    exit 1
  fi

  echo "Package $package_name private status: $is_private"

  if [[ "$is_private" = "true" ]]; then
    echo "Skipping $package_name (private package)"
  else
    echo "Publishing $package_name..."
    (cd "$dir" && bun publish --access public)
  fi

  echo "----------------------------------------"
done

echo "All packages published successfully!"
