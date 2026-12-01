#!/usr/bin/env bash
# Build the server image for linux/amd64 and run one tool call through it
# against the stub API. Everything runs on a Docker network with no route out,
# so the call can only succeed if the server needs no host but the API.
#
#   scripts/byoc/image-test.sh [base image]
# The optional base image is passed as NODE_IMAGE (a registry mirror of node:22-slim).
set -euo pipefail
cd "$(dirname "$0")/../.."

IMAGE="captain-mcp:byoc-test"
NET="captain-mcp-byoc-test"
PORT=8787
BASE_ARGS=()
if [ -n "${1:-}" ]; then BASE_ARGS=(--build-arg "NODE_IMAGE=$1"); fi

cleanup() {
  docker rm -f mcp-under-test mcp-stub >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

docker build --platform linux/amd64 "${BASE_ARGS[@]}" --target byoc -t "$IMAGE" .
# The default target is still the hosted server, unchanged.
docker build --platform linux/amd64 "${BASE_ARGS[@]}" -t captain-mcp:hosted-test . >/dev/null

arch=$(docker image inspect "$IMAGE" --format '{{.Os}}/{{.Architecture}}')
user=$(docker image inspect "$IMAGE" --format '{{.Config.User}}')
echo "IMAGE platform=$arch user=$user"
[ "$arch" = "linux/amd64" ] || { echo "wrong platform: $arch"; exit 1; }
[ "$user" = "1000:1000" ] || { echo "image does not run as 1000:1000: '$user'"; exit 1; }
if docker history --no-trunc "$IMAGE" | grep -Ei 'secret|token|api[_-]?key|password' | grep -v CAPTAIN_MCP_ALLOW_LOCAL_FILES; then
  echo "the image history mentions a secret"; exit 1
fi

# No API address: the server must refuse to start instead of calling a default.
# The edition is in the image: no setting is needed, and none can turn it off.
for edition_env in "" "-e CAPTAIN_EDITION=hosted" "-e CAPTAIN_EDITION="; do
  # shellcheck disable=SC2086
  if timeout 20 docker run --rm $edition_env "$IMAGE" >/tmp/no-url.log 2>&1; then
    echo "started without CAPTAIN_API_URL (${edition_env:-no edition setting})"; exit 1
  fi
  grep -q "CAPTAIN_API_URL is required" /tmp/no-url.log \
    || { echo "did not say why it stopped (${edition_env:-no edition setting})"; cat /tmp/no-url.log; exit 1; }
done
echo "REFUSES without CAPTAIN_API_URL, whatever CAPTAIN_EDITION says"
# The hosted image carries no edition file.
if docker run --rm --entrypoint sh captain-mcp:hosted-test -c 'test -e /app/EDITION'; then
  echo "the hosted image carries the customer-cloud edition file"; exit 1
fi

docker network create --internal "$NET" >/dev/null
docker run -d --name mcp-stub --network "$NET" --network-alias stub \
  -v "$PWD/scripts/byoc:/t:ro" --entrypoint node "$IMAGE" /t/stub-api.mjs 9000 >/dev/null

# The way the chart runs it: read-only root, no capabilities, no privilege
# escalation, a port that is not the image default.
docker run -d --name mcp-under-test --network "$NET" --network-alias mcp \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  -e PORT="$PORT" -e CAPTAIN_EDITION=byoc -e CAPTAIN_MCP_AUTH_MODE=api-key \
  -e CAPTAIN_API_URL=http://stub:9000 "$IMAGE" >/dev/null

uid=$(docker exec mcp-under-test id -u)
echo "RUNNING uid=$uid"
[ "$uid" != "0" ] || { echo "the server runs as root"; exit 1; }

ok=0
for _ in $(seq 1 30); do
  if docker run --rm --network "$NET" --entrypoint node "$IMAGE" -e \
    "fetch('http://mcp:$PORT/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" 2>/dev/null; then ok=1; break; fi
  sleep 1
done
[ "$ok" = 1 ] || { echo "the server did not become healthy"; docker logs mcp-under-test; exit 1; }

docker run --rm --network "$NET" -v "$PWD/scripts/byoc:/t:ro" \
  -e MCP_URL="http://mcp:$PORT" -e STUB_URL=http://stub:9000 --entrypoint node "$IMAGE" /t/image-client.mjs

# A rollout stops the container with SIGTERM: it must exit promptly and cleanly.
start=$(date +%s)
docker stop -t 20 mcp-under-test >/dev/null
code=$(docker inspect mcp-under-test --format '{{.State.ExitCode}}')
took=$(( $(date +%s) - start ))
echo "STOP exit=$code seconds=$took"
[ "$code" = "0" ] && [ "$took" -lt 12 ] || { echo "the server did not stop cleanly on SIGTERM"; exit 1; }
docker logs mcp-under-test 2>&1 | tail -3
echo "IMAGE TEST PASSED"
