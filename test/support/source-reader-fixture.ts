/** Launch a marked process and return its PID only after procfs exposes its marker. */
export const markerProcessCommand = `
env container=reader-marker unrelated=private-value sh -c 'exec sleep 3600' </dev/null >/dev/null 2>&1 &
pid=$!
count=0
while [ "$count" -lt 100 ]; do
  if perl -e 'open(my $f, "<", $ARGV[0]) or exit 1; local $/; my $s = <$f>; exit(index($s, "container=reader-marker\\0") < 0)' "/proc/$pid/environ"; then
    echo "$pid"
    exit 0
  fi
  kill -0 "$pid" 2>/dev/null || exit 1
  count=$((count + 1))
  sleep 0.1
done
kill "$pid" 2>/dev/null
exit 1
`;
