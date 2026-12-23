# Both sync commands must inspect the same repository, index and object store
# that an ordinary Git invocation will see after the command exits.
unset CDPATH GIT_LITERAL_PATHSPECS GIT_GLOB_PATHSPECS GIT_NOGLOB_PATHSPECS GIT_ICASE_PATHSPECS
local_vars=$(git rev-parse --local-env-vars; echo GIT_NAMESPACE)
while IFS= read -r name; do
  if [[ ${!name+x} ]]; then
    echo "Unset $name before running upstream sync outside Git hooks." >&2
    exit 1
  fi
done <<< "$local_vars"
