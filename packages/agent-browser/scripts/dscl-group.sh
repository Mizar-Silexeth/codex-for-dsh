#!/bin/bash
set -uo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: dscl-group.sh read <group> <PrimaryGroupID|GroupMembership>
       dscl-group.sh search-gid </Users|/Groups> <gid>
       dscl-group.sh delete <group>

Exit 10 means dscl explicitly reported eDSRecordNotFound or Record not found. Every other failure is a directory-service error.
EOF
  exit 64
}

fail() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

validate_group() {
  [[ "${1:-}" =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]] || fail "unsafe group name: ${1:-}"
}

stdout_file=''
stderr_file=''
cleanup() {
  if [[ -n "$stdout_file" || -n "$stderr_file" ]]; then
    /bin/rm -f -- "$stdout_file" "$stderr_file"
  fi
}
trap cleanup EXIT

stdout_file="$(/usr/bin/mktemp "/var/tmp/dsh-dscl-group.stdout.XXXXXX")" || fail 'cannot create dscl stdout capture file'
stderr_file="$(/usr/bin/mktemp "/var/tmp/dsh-dscl-group.stderr.XXXXXX")" || fail 'cannot create dscl stderr capture file'

classify_failure() {
  local action="$1"
  local diagnostic
  diagnostic="$(cat "$stderr_file")"
  if [[ "$diagnostic" == *eDSRecordNotFound* || "$diagnostic" == *'Record not found'* ]]; then
    exit 10
  fi
  [[ -n "$diagnostic" ]] || diagnostic="$(cat "$stdout_file")"
  printf 'error: cannot %s: %s\n' "$action" "${diagnostic:-dscl failed without a diagnostic}" >&2
  exit 1
}

(($# >= 1)) || usage
COMMAND="$1"
shift

case "$COMMAND" in
  read)
    (($# == 2)) || usage
    validate_group "$1"
    attribute="$2"
    case "$attribute" in
      PrimaryGroupID|GroupMembership) ;;
      *) fail "unsupported group attribute: $attribute" ;;
    esac
    if dscl . -read "/Groups/$1" "$attribute" >"$stdout_file" 2>"$stderr_file"; then
      if [[ -s "$stderr_file" ]]; then
        if [[ "$attribute" == 'GroupMembership' && "$(cat "$stderr_file")" == 'No such key: GroupMembership' ]]; then
          printf 'GroupMembership: \n'
          exit 0
        fi
        fail "cannot read group $1 $attribute: $(cat "$stderr_file")"
      fi
      cat "$stdout_file"
      exit 0
    else
      status=$?
    fi
    ((status != 0)) || fail 'internal dscl classification error'
    classify_failure "read group $1 $attribute"
    ;;
  search-gid)
    (($# == 2)) || usage
    case "$1" in
      /Users|/Groups) ;;
      *) fail "unsafe dscl search path: $1" ;;
    esac
    [[ "${2:-}" =~ ^[1-9][0-9]*$ ]] || fail "invalid gid: ${2:-}"
    if dscl . -search "$1" PrimaryGroupID "$2" >"$stdout_file" 2>"$stderr_file"; then
      [[ ! -s "$stderr_file" ]] || fail "cannot search $1 for gid $2: $(cat "$stderr_file")"
      awk '/PrimaryGroupID[[:space:]]*=/ { print $1 }' "$stdout_file"
      exit $?
    else
      status=$?
    fi
    ((status != 0)) || fail 'internal dscl classification error'
    classify_failure "search $1 for gid $2"
    ;;
  delete)
    (($# == 1)) || usage
    validate_group "$1"
    if dscl . -delete "/Groups/$1" >"$stdout_file" 2>"$stderr_file"; then
      [[ ! -s "$stderr_file" ]] || fail "cannot delete group $1: $(cat "$stderr_file")"
      exit 0
    else
      status=$?
    fi
    ((status != 0)) || fail 'internal dscl classification error'
    classify_failure "delete group $1"
    ;;
  *)
    usage
    ;;
esac
