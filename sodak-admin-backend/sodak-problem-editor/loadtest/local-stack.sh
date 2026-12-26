#!/bin/bash
# Production-SHAPED stack without Docker, for rehearsing load tests on one machine:
#   nginx (TLS, the real deploy/nginx.conf) -> 2 API replicas -> PostgreSQL + Redis <- 2 workers + 1 scheduler -> Judge0 (the MOCK)
# NOT a capacity measurement: everything shares this machine, and the Judge0 mock is not Judge0. Use it to prove correctness
# under concurrency; measure capacity on real hardware with real Judge0 (see README, "Load testing").
#   DATABASE_URL=postgres://... REDIS_URL=redis://... loadtest/local-stack.sh start|stop
set -u
cd "$(dirname "$0")/.."
D=${STACK_DIR:-/tmp/sodak-stack}; mkdir -p $D/logs $D/ngx/logs
: "${DATABASE_URL:?}"; : "${REDIS_URL:?}"
API_REPLICAS=${API_REPLICAS:-2}; WORKER_REPLICAS=${WORKER_REPLICAS:-2}
export NODE_ENV=production JWT_SECRET=${JWT_SECRET:-load-test-secret-load-test-secret-0123456789} JUDGE0_AUTH_TOKEN=test-token METRICS_TOKEN=load-metrics
export TRUST_PROXY=1 FORCE_HTTPS=true PUBLIC_ORIGIN=https://127.0.0.1:${HTTPS_PORT:-8443} LOG_LEVEL=warn SEED=false
export IP_LIMIT_PER_MIN=10000000 LOGIN_IP_LIMIT_15M=10000000 REGISTER_IP_LIMIT_HOUR=10000000   # one load generator = one IP
export EXPECTED_API_REPLICAS=$API_REPLICAS EXPECTED_WORKER_REPLICAS=$WORKER_REPLICAS EXPECTED_SCHEDULER_REPLICAS=1
case "${1:-start}" in
stop) for f in $D/*.pid; do [ -f "$f" ] && kill "$(cat $f)" 2>/dev/null; done; nginx -p $D/ngx -c $D/ngx/nginx.conf -e $D/ngx/err.log -g "pid $D/ngx/nginx.pid;" -s quit 2>/dev/null; rm -f $D/*.pid; echo stopped; exit 0;;
esac
setsid node test-support/mock-judge0.mjs 4000 test-support-token >$D/logs/judge0.log 2>&1 & echo $! > $D/judge0.pid
export JUDGE0_URL=http://127.0.0.1:4000 JUDGE0_AUTH_TOKEN=test-support-token
node scripts/migrate.js up >$D/logs/migrate.log 2>&1 || { cat $D/logs/migrate.log; exit 1; }
UPSTREAM=""
for i in $(seq 1 $API_REPLICAS); do p=$((3200+i)); ROLE=api PORT=$p setsid node src/server.js >$D/logs/api$i.log 2>&1 & echo $! > $D/api$i.pid; UPSTREAM="$UPSTREAM    server 127.0.0.1:$p max_fails=2 fail_timeout=5s;\n"; done
for i in $(seq 1 $WORKER_REPLICAS); do ROLE=worker METRICS_PORT=$((9100+i)) setsid node src/server.js >$D/logs/worker$i.log 2>&1 & echo $! > $D/worker$i.pid; done
ROLE=scheduler setsid node src/server.js >$D/logs/scheduler.log 2>&1 & echo $! > $D/scheduler.pid
[ -f deploy/certs/fullchain.pem ] || sh scripts/make-dev-cert.sh
# the real nginx.conf; only addresses/paths change. The per-IP limits are lifted because k6 is ONE address (real users are many).
sed -e "s#    server api:3000 max_fails=2 fail_timeout=5s;#$UPSTREAM#" -e "s#/etc/nginx/certs/#$PWD/deploy/certs/#g" \
    -e "s#listen 8080#listen ${HTTP_PORT:-8080}#" -e "s#listen 8443#listen ${HTTPS_PORT:-8443}#" \
    -e 's#rate=100r/s#rate=1000000r/s#' -e 's#burst=400#burst=100000#' -e 's#limit_conn conn_per_ip 400#limit_conn conn_per_ip 60000#' deploy/nginx.conf > $D/ngx/nginx.conf
nginx -t -p $D/ngx -c $D/ngx/nginx.conf -e $D/ngx/err.log 2>&1 | tail -1
nginx -p $D/ngx -c $D/ngx/nginx.conf -e $D/ngx/err.log -g "pid $D/ngx/nginx.pid;"
for i in $(seq 1 120); do curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1:${HTTPS_PORT:-8443}/api/v1/health 2>/dev/null | grep -q 200 && { echo "stack ready: https://127.0.0.1:${HTTPS_PORT:-8443}"; exit 0; }; sleep 0.5; done
echo "stack did not become healthy"; tail -5 $D/logs/*.log; exit 1
