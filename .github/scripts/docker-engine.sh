#!/usr/bin/env bash
# Only the disposable hosted VM may replace its daemon. Use fresh roots so the
# runner's existing images cannot select a storage backend or trigger migration.
# https://docs.docker.com/engine/storage/containerd/
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$RUNNER_ENVIRONMENT" == github-hosted && "$RUNNER_OS" == Linux ]]
case "$IMAGE_STORE" in
  containerd) snapshotter=true; driver=overlayfs ;;
  classic) snapshotter=false; driver=overlay2 ;;
  *) exit 1 ;;
esac

# Verify the running server too. The package digest pins the bundled runc build,
# while /version lets us detect a different runtime selected via PATH.
verify_engine() {
  local version="$RUNNER_TEMP/version.json" info="$RUNNER_TEMP/info.json"
  curl -qfsS --max-time 10 --noproxy '*' --unix-socket "$DOCKER_TEST_SOCKET" http://localhost/version -o "$version"
  curl -qfsS --max-time 10 --noproxy '*' --unix-socket "$DOCKER_TEST_SOCKET" http://localhost/v1.47/info -o "$info"
  local runtime
  runtime=$("$bin/runc" --version | awk 'NR == 1 { print $3 }')
  jq -e --arg runtime "$runtime" '
    .Version == "29.10.1" and
    any(.Components[]; .Name == "containerd" and (.Version | ltrimstr("v")) == "2.3.6") and
    any(.Components[]; .Name == "runc" and .Version != "" and
      (.Version | ltrimstr("v")) == ($runtime | ltrimstr("v")))
  ' "$version"
  jq -e --arg driver "$driver" --argjson expected "$snapshotter" '
    .Driver == $driver and .DefaultRuntime == "runc" and .CgroupVersion == "2" and
    (any(.DriverStatus[]; . == ["driver-type","io.containerd.snapshotter.v1"]) == $expected)
  ' "$info"
  jq -er '.ID | select(test("^[A-Za-z0-9:-]+$")) | "DOCKER_TEST_ID="+.' "$info" >> "$GITHUB_ENV"
  jq '.Components[] | {Name,Version}' "$version"
  jq '{Driver,DefaultRuntime,CgroupVersion}' "$info"
}

# Docker's Noble amd64 Packages index pins Engine and the complete containerd
# package (daemon, shim and runc). Extract without installing or starting units.
# https://download.docker.com/linux/ubuntu/dists/noble/stable/binary-amd64/Packages
cd "$RUNNER_TEMP"
pool=https://download.docker.com/linux/ubuntu/dists/noble/pool/stable/amd64
curl -qfsS "$pool/docker-ce_29.10.1-1~ubuntu.24.04~noble_amd64.deb" -o engine.deb
curl -qfsS "$pool/containerd.io_2.3.6-1~ubuntu.24.04~noble_amd64.deb" -o runtime.deb
echo '79d7738aaf80901e4f7670d6307aaf140602838190d95c401e3d81de2e2e3b49  engine.deb' | sha256sum --check
echo '2eb8c6e244fe6886f2fa2eee9ec418c4b9bb44eb44fca748504f57c23341aed2  runtime.deb' | sha256sum --check
prefix=/opt/pod-engine
bin="$prefix/usr/bin"
sudo mkdir "$prefix"
sudo dpkg-deb -x engine.deb "$prefix"
sudo dpkg-deb -x runtime.deb "$prefix"
for program in dockerd containerd containerd-shim-runc-v2 runc; do
  test -x "$bin/$program"
done

# Both services resolve the shim and runtime from the verified distribution.
# Type=notify waits for readiness before the read-only checks run.
sudo systemctl stop docker.socket docker.service containerd.service
service=(sudo systemd-run --property=Type=notify --property=Delegate=yes --property=TimeoutStartSec=60
  --setenv="PATH=$bin:/usr/sbin:/usr/bin:/sbin:/bin")
echo 'version = 3' | sudo tee "$prefix/containerd.toml"
"${service[@]}" --unit=pod-containerd "$bin/containerd" --config "$prefix/containerd.toml" \
  --address /run/pod-containerd.sock --root /var/lib/pod-containerd --state /run/pod-containerd
printf '{"features":{"containerd-snapshotter":%s}}\n' "$snapshotter" | sudo tee "$prefix/daemon.json"
sudo install -d -m 700 /run/pod-private/state
"${service[@]}" --unit=pod-engine "$bin/dockerd" --config-file "$prefix/daemon.json" \
  --host "unix://$DOCKER_TEST_SOCKET" --group docker --containerd /run/pod-containerd.sock \
  --default-runtime runc --data-root /var/lib/pod-engine --exec-root /run/pod-engine --pidfile /run/pod-engine.pid
verify_engine

# Build a local scratch filesystem and pass the immutable imported image ID.
# The fixture uses local binaries from the hosted runner without a registry or mutable tag.
gcc -static -O2 "$GITHUB_WORKSPACE/.github/scripts/docker-fixture.c" -o fixture
# Keep the static init independent of the real guest utilities used by conformance.
mkdir -p guest/bin guest/data
ln -s data guest/alias
cp fixture guest/
cp /bin/dash guest/bin/sh
cp /usr/bin/cat /usr/bin/id /usr/bin/sleep guest/bin/
for program in guest/bin/*; do
  ldd "$program" | awk '/=> \// {print $3} $1 ~ /^\// {print $1}' | xargs -r cp -L --parents -t guest/
done
tar -C guest -cf fixture.tar .
image=$(docker --host "unix://$DOCKER_TEST_SOCKET" import --change 'CMD ["/fixture","ignore"]' --change 'STOPSIGNAL SIGKILL' fixture.tar)
[[ "$image" =~ ^sha256:[a-f0-9]{64}$ ]]
echo "DOCKER_TEST_IMAGE=$image" >> "$GITHUB_ENV"
# A separate image keeps the CLI's guest utilities out of the minimal fixture.
mkdir -p guest/etc guest/usr/bin guest/root guest/home/dev guest/tmp
chmod 1777 guest/tmp
printf 'root:x:0:0::/root:/bin/sh\ndev:x:1000:1000::/home/dev:/bin/sh\n' >guest/etc/passwd
printf 'root:x:0:\ndev:x:1000:\nextra:x:1001:dev\n' >guest/etc/group
# Bash reads the global rc file for interactive non-login shells.
printf '%s\n' 'export PROBE_UID=$UID' 'case $- in *i*) export INTERACTIVE=yes;; esac' 'example() { echo fixture; }' 'export -f example' >guest/etc/bash.bashrc
printf '%s\n' '. /etc/bash.bashrc' 'export LOGIN=yes PATH=/bin:/shell:/usr/bin PWD=/probed' >guest/etc/profile
gcc -static -O2 "$GITHUB_WORKSPACE/.github/scripts/docker-hook.c" -o guest/observe
for tool in bash grep mkdir date uname getent touch printenv sed tr head cut cat ls rm dd basename dirname sort tail wc; do
  cp "/usr/bin/$tool" guest/usr/bin/
  ldd "/usr/bin/$tool" | awk '/=> \// {print $3} $1 ~ /^\// {print $1}' | xargs -r cp -L --parents -t guest/
done
# Record guest ownership in the archive independently of the runner account.
tar --owner=0 --group=0 --exclude=./home/dev -C guest -cf hooks.tar .
tar --owner=1000 --group=1000 -C guest -rf hooks.tar ./home/dev
hooks=$(docker --host "unix://$DOCKER_TEST_SOCKET" import hooks.tar)
echo "DOCKER_HOOK_IMAGE=$hooks" >> "$GITHUB_ENV"
# An inherited executable dependency must never be resolved without build consent.
docker --host "unix://$DOCKER_TEST_SOCKET" import --change 'ONBUILD RUN /bin/sh -c "exit 9"' fixture.tar local/parent-with-onbuild:test
