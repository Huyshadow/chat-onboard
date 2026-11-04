#!/usr/bin/env bash
# backend on a local kind cluster (ZL-M8 A17, handbook ch14). Uses its own kubeconfig in .run/,
# so your ~/.kube/config and current context are never touched.
#
#   scripts/k8s.sh up      build the image, create cluster "zalo", load images, apply deploy/k8s/zalo.yaml
#   scripts/k8s.sh drill   `zalo load` for 90s while every core, then every CS, is rolling-restarted;
#                          passes only if nothing ACKed is lost (the load tool's after-run check)
#   scripts/k8s.sh status  pods, and who owns which partition
#   scripts/k8s.sh down    delete the cluster
#
# kind comes from `go run sigs.k8s.io/kind@v0.27.0` unless $KIND points at a binary.
set -euo pipefail
cd "$(dirname "$0")/.."
RUN=.run
mkdir -p "$RUN"
export KUBECONFIG=${ZALO_KUBECONFIG:-$PWD/$RUN/kubeconfig}
KIND=${KIND:-go run sigs.k8s.io/kind@v0.27.0}
CLUSTER=zalo
k() { kubectl -n zalo "$@"; }

case "${1:-}" in
  up)
    docker build -q -t backend:dev . >/dev/null
    if ! $KIND get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
      $KIND create cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG" --config deploy/k8s/kind.yaml ${KIND_IMAGE:+--image "$KIND_IMAGE"}
    fi
    # Only our image is loaded; the node pulls postgres/redis itself (kind can't load the official
    # multi-platform images: ctr reports a missing digest for the other platforms).
    $KIND load docker-image backend:dev --name "$CLUSTER"
    kubectl apply -f deploy/k8s/zalo.yaml
    k wait --for=condition=complete job/migrate --timeout=240s
    k rollout status statefulset/core --timeout=240s
    k rollout status deployment/cs --timeout=240s
    echo "Ready. zcli: bin/zalo cli --user alice --device phone --cs 127.0.0.1:17801"
    ;;
  drill)
    export ZALO_PG=postgres://zalo:zalo@127.0.0.1:55532/zalo
    bin/zalo load --cs 127.0.0.1:17801 --steps 40 --step 90s --users 8 --conv-size 2 --machine=false \
      --drain 60s --out "$RUN/load-k8s-drill.json" >"$RUN/load-k8s-drill.out" 2>&1 &
    load=$!
    sleep 10
    echo "· rolling restart of the cores (StatefulSet, one pod at a time)"
    k rollout restart statefulset/core && k rollout status statefulset/core --timeout=240s
    echo "· rolling restart of the connection servers (maxUnavailable 0, maxSurge 1)"
    k rollout restart deployment/cs && k rollout status deployment/cs --timeout=240s
    wait "$load" || true
    grep -E 'step|correctness|unacked|LOST' "$RUN/load-k8s-drill.out" | tail -5
    grep -q 'LOST 0 ' "$RUN/load-k8s-drill.out" && grep -q 'nothing lost' "$RUN/load-k8s-drill.out"
    ;;
  status)
    k get pods -o wide
    k exec deploy/redis -- sh -c 'for p in $(seq 0 15); do printf "%s " $p; redis-cli get seq:owner:$p; done'
    ;;
  down)
    $KIND delete cluster --name "$CLUSTER" --kubeconfig "$KUBECONFIG"
    ;;
  *)
    echo "usage: scripts/k8s.sh up | drill | status | down"; exit 1 ;;
esac
