#!/usr/bin/env bash
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REGIONS=("${AWS_REGION:-eu-central-1}" us-east-1)
TAG="Key=Project,Values=nodejs-pro-hw31"

export PULUMI_BACKEND_URL="${PULUMI_BACKEND_URL:-file://$ROOT/.pulumi-aws}"

if [ "${1:-}" != --checks-only ]; then
    for project in demo base; do
        bash "$ROOT/scripts/aws-pulumi.sh" "$project" destroy --yes --skip-preview || exit 1
    done
fi

STATE="$(mktemp)"
for project in demo base; do
    (cd "$ROOT/infra/$project" && pulumi stack export --stack "$project") || exit 1
done | jq -s '[.[].deployment.resources[]?]' > "$STATE" || { echo "pulumi stack export failed, the state of demo and base is unknown" >&2; rm -f "$STATE"; exit 1; }

state_count() { jq --arg prefix "$1" '[.[] | select(.type | startswith($prefix))] | length' "$STATE"; }

api_count() {
    local result
    if result=$(aws "$@" 2>/dev/null); then
        echo "$result"
    else
        echo unavailable
    fi
}

tagged=0; rds=0; alb=0; nat=0; eip=0
for region in "${REGIONS[@]}"; do
    region_tagged=$(aws resourcegroupstaggingapi get-resources --region "$region" --tag-filters "$TAG" --query 'length(ResourceTagMappingList)') || exit 1
    region_rds=$(api_count rds describe-db-instances --region "$region" --query 'length(DBInstances)')
    region_alb=$(api_count elbv2 describe-load-balancers --region "$region" --query 'length(LoadBalancers)')
    region_nat=$(aws ec2 describe-nat-gateways --region "$region" --filter Name=state,Values=available,pending --query 'length(NatGateways)') || exit 1
    region_eip=$(aws ec2 describe-addresses --region "$region" --query 'length(Addresses)') || exit 1

    if [ "$region_rds" = unavailable ]; then
        echo "region-$region-rds-source=pulumi-state, the RDS API is not available here"
        region_rds=$(state_count aws:rds/)
    fi
    if [ "$region_alb" = unavailable ]; then
        echo "region-$region-alb-source=pulumi-state, the ELBv2 API is not available here"
        region_alb=$(state_count aws:lb/)
    fi

    echo "region-$region-tagged=$region_tagged region-$region-rds=$region_rds region-$region-alb=$region_alb region-$region-nat=$region_nat region-$region-eip=$region_eip"
    tagged=$((tagged + region_tagged)); rds=$((rds + region_rds)); alb=$((alb + region_alb)); nat=$((nat + region_nat)); eip=$((eip + region_eip))
done

state_left=$(state_count aws:)
rm -f "$STATE"

echo "state-resources-left=$state_left"

DEMOS="$ROOT/evidence/demos.txt"
touch "$DEMOS"
grep -v '^state-resources-left=' "$DEMOS" > "$DEMOS.tmp" || true
echo "state-resources-left=$state_left" >> "$DEMOS.tmp"
mv "$DEMOS.tmp" "$DEMOS"
echo "tagged-resources-left=$tagged"
echo "rds-left=$rds"
echo "alb-left=$alb"
echo "nat-left=$nat"
echo "eip-left=$eip"

[ "$state_left" -eq 0 ] && [ "$tagged" -eq 0 ] && [ "$rds" -eq 0 ] && [ "$alb" -eq 0 ] && [ "$nat" -eq 0 ] && [ "$eip" -eq 0 ]
