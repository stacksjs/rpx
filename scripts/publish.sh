#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT" || exit 1

if ! command -v pantry >/dev/null 2>&1; then
  echo "Error: pantry CLI is required in PATH (https://pantry.dev)" >&2
  exit 1
fi

DRY_RUN=false
PUBLISH_PANTRY=true
PUBLISH_NPM=true
SKIP_BUILD=false
FORCE_REPUBLISH=false
NO_OIDC=false
NO_PROVENANCE=false
GITHUB_RELEASE=false
DIST_TAG=""
OTP=""
RELEASE_FILES=""

usage() {
  printf '%s\n' \
  'Usage: scripts/publish.sh [options]' \
  '' \
  'Builds and publishes all workspace packages in dependency order through Pantry:' \
  '  1. Pantry registry (https://registry.pantry.dev) via `pantry publish`' \
  '  2. npm registry (https://registry.npmjs.org) via `pantry publish --npm`' \
  '' \
  'Options:' \
  '  --dry-run           Show what would be published without uploading' \
  '  --pantry-only       Publish only to the Pantry registry' \
  '  --npm-only          Publish only to npm via Pantry client' \
  '  --skip-build        Skip running `pantry run build` before publishing' \
  '  --tag <dist-tag>    Publish with a custom dist-tag (e.g. next, canary)' \
  '  --force-republish   Re-publish even if version already exists on registry' \
  '  --no-oidc           Skip npm OIDC and use NPM_TOKEN authentication directly' \
  '  --no-provenance     Disable Sigstore provenance for npm OIDC publishing' \
  '  --otp <code>        One-time password for npm token authentication' \
  '  --github-release    Create a GitHub release via Pantry after publishing' \
  '  --files <csv>       Comma-separated file paths to attach to GitHub release' \
  '  -h, --help          Show this help message'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=true
      shift
    ;;
    --pantry-only)
      PUBLISH_PANTRY=true
      PUBLISH_NPM=false
      shift
    ;;
    --npm-only)
      PUBLISH_PANTRY=false
      PUBLISH_NPM=true
      shift
    ;;
    --skip-build)
      SKIP_BUILD=true
      shift
    ;;
    --tag)
      DIST_TAG="${2:?--tag requires a value}"
      shift 2
    ;;
    --force-republish)
      FORCE_REPUBLISH=true
      shift
    ;;
    --no-oidc)
      NO_OIDC=true
      shift
    ;;
    --no-provenance)
      NO_PROVENANCE=true
      shift
    ;;
    --otp)
      OTP="${2:?--otp requires a value}"
      shift 2
    ;;
    --github-release)
      GITHUB_RELEASE=true
      shift
    ;;
    --files)
      RELEASE_FILES="${2:?--files requires a value}"
      shift 2
    ;;
    -h|--help)
      usage
      exit 0
    ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
    ;;
  esac
done

# Discover publishable packages in dependency order (@stacksjs/rpx first).
PACKAGE_DIRS=()
if [[ -d "packages/rpx" ]]; then
  PACKAGE_DIRS+=("./packages/rpx")
fi
for dir in packages/*/; do
  dir="${dir%/}"
  if [[ -d "$dir" && "$dir" != "packages/rpx" && -f "$dir/package.json" ]]; then
    is_private=$(bun -e 'const fs = require("node:fs"); const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(pkg.private === true ? "true" : "false");' "$dir/package.json")
    if [[ "$is_private" != "true" ]]; then
      PACKAGE_DIRS+=("./$dir")
    fi
  fi
done

if [[ ${#PACKAGE_DIRS[@]} -eq 0 ]]; then
  echo "Error: no publishable packages found under packages/" >&2
  exit 1
fi

if [[ "$SKIP_BUILD" != "true" ]]; then
  echo "Building packages via Pantry..."
  pantry run build
fi

COMMON_ARGS=(--access public --ignore-scripts)
if [[ "$DRY_RUN" == "true" ]]; then
  COMMON_ARGS+=(--dry-run)
fi
if [[ -n "$DIST_TAG" ]]; then
  COMMON_ARGS+=(--tag "$DIST_TAG")
fi
if [[ "$FORCE_REPUBLISH" == "true" ]]; then
  COMMON_ARGS+=(--force-republish)
fi

if [[ "$PUBLISH_PANTRY" == "true" ]]; then
  echo "========================================"
  echo "Publishing to Pantry registry: ${PACKAGE_DIRS[*]}"
  echo "========================================"
  PANTRY_ARGS=("${COMMON_ARGS[@]}")
  if [[ "$PUBLISH_NPM" != "true" && "$GITHUB_RELEASE" == "true" && "$DRY_RUN" != "true" ]]; then
    PANTRY_ARGS+=(--github-release)
    if [[ -n "$RELEASE_FILES" ]]; then
      PANTRY_ARGS+=(--files "$RELEASE_FILES")
    fi
  fi
  pantry publish "${PANTRY_ARGS[@]}" "${PACKAGE_DIRS[@]}"
fi

if [[ "$PUBLISH_NPM" == "true" ]]; then
  echo "========================================"
  echo "Publishing to npm via Pantry: ${PACKAGE_DIRS[*]}"
  echo "========================================"
  NPM_ARGS=(--npm "${COMMON_ARGS[@]}")
  if [[ "$NO_OIDC" == "true" ]]; then
    NPM_ARGS+=(--no-oidc)
  fi
  if [[ "$NO_PROVENANCE" == "true" ]]; then
    NPM_ARGS+=(--no-provenance)
  fi
  if [[ -n "$OTP" ]]; then
    NPM_ARGS+=(--otp "$OTP")
  fi
  if [[ "$GITHUB_RELEASE" == "true" && "$DRY_RUN" != "true" ]]; then
    NPM_ARGS+=(--github-release)
    if [[ -n "$RELEASE_FILES" ]]; then
      NPM_ARGS+=(--files "$RELEASE_FILES")
    fi
  fi
  pantry publish "${NPM_ARGS[@]}" "${PACKAGE_DIRS[@]}"
fi

echo "Done."
