#!/usr/bin/env bash
# Stage and test a release before stopping the running copy.
set -euo pipefail
umask 077

script=$(realpath -- "${BASH_SOURCE[0]}")
source_dir=$(dirname -- "$(dirname -- "$(dirname -- "$script")")")
if (( $# > 1 )); then
    printf 'Usage: %s [target-directory]\n' "${0##*/}" >&2
    exit 2
fi
target=$(realpath -m -- "${1:-${WA_BOX_INSTALL_DIR:-$HOME/.local/opt/wa-agent-listener}}")
if [[ $target == / || $target == "$source_dir" ]]; then
    printf 'Choose a separate installation directory.\n' >&2
    exit 2
fi

mkdir -p -- "$(dirname -- "$target")"
exec 9>>"$target.install.lock"
if ! flock -n 9; then
    printf 'Another installation holds the target lock.\n' >&2
    exit 1
fi
stage=$(mktemp -d -- "$target.stage.XXXXXX")
backup=
trap 'rm -rf -- "$stage"' EXIT

# Only ship application files and the example configuration. Ignore everything else.
shopt -s nullglob
caller_dir=$PWD
cd -- "$source_dir"
release_files=(package.json README.md .env.example src/*.js test/*.js
    deploy/wa-agent-listener.service deploy/box/{install.sh,supervisor.sh,README.md})
manifest=.wa-box-release-files
make_tree() { mkdir -p -- "$1/src" "$1/test" "$1/deploy/box"; }

make_tree "$stage"
for file in "${release_files[@]}"; do
    if [[ ! -f $file || -L $file ]]; then
        printf 'Invalid application file in source tree.\n' >&2
        exit 1
    fi
    cp -p -- "$file" "$stage/$file"
done
cd -- "$caller_dir"
printf '%s\n' "${release_files[@]}" > "$stage/$manifest"

if ! (
    cd -- "$stage" || exit 1
    mkdir -- test-tmp || exit 1
    tests=(test/*.test.js)
    if (( ${#tests[@]} == 0 )); then
        printf 'The staged release contains no tests.\n' >&2
        exit 1
    fi
    env -i PATH="$PATH" HOME="$stage" TMPDIR="$stage/test-tmp" node --test "${tests[@]}" 9>&-
); then
    printf 'Installation tests failed. The current version was left in place.\n' >&2
    exit 1
fi

# Back up and replace only managed release files, including obsolete paths from
# the previous install. Reject symlinks where they could redirect file operations.
previous_files=()
for dir in "$target" "$target/src" "$target/test" "$target/deploy" "$target/deploy/box"; do
    if [[ -L $dir || ( -e $dir && ! -d $dir ) ]]; then
        printf 'Invalid application directory in installation target.\n' >&2
        exit 1
    fi
done
if [[ -f $target/$manifest && ! -L $target/$manifest ]]; then
    while IFS= read -r file; do
        if [[ $file =~ ^(src|test)/[a-zA-Z0-9._-]+[.]js$ ]]; then
            previous_files+=("$file")
        fi
    done < "$target/$manifest"
fi
declare -A new_files=()
for file in "${release_files[@]}" "$manifest"; do new_files["$file"]=1; done
for file in "${previous_files[@]}" "${!new_files[@]}"; do
    if [[ -L $target/$file || ( -e $target/$file && ! -f $target/$file ) ]]; then
        printf 'Invalid application file in installation target.\n' >&2
        exit 1
    fi
done
if [[ -d $target ]]; then
    backup=$(mktemp -d -- "$target.backup.$(date -u +%Y%m%dT%H%M%SZ).XXXXXX")
    make_tree "$backup"
    for file in "${previous_files[@]}" "${!new_files[@]}"; do
        if [[ -f $target/$file ]]; then cp -p -- "$target/$file" "$backup/$file"; fi
    done
    printf 'Previous version backed up at %s\n' "$backup"
fi

if [[ ${WA_BOX_SKIP_RESTART:-0} != 1 ]]; then
    bash "$stage/deploy/box/supervisor.sh" stop 9>&-
fi
make_tree "$target"
for file in "${release_files[@]}"; do mv -fT -- "$stage/$file" "$target/$file"; done
for file in "${previous_files[@]}"; do
    if [[ ! ${new_files[$file]+present} ]]; then rm -f -- "$target/$file"; fi
done
mv -fT -- "$stage/$manifest" "$target/$manifest"
if [[ ${WA_BOX_SKIP_RESTART:-0} != 1 ]]; then
    bash "$target/deploy/box/supervisor.sh" start 9>&-
fi
printf 'Installed at %s\n' "$target"
