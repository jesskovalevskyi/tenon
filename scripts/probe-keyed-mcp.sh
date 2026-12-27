#!/usr/bin/env bash
# Probe the keyed Workforce MCP endpoint with the same sequence an Antigravity
# remote MCP client uses: initialize (protocolVersion 2025-06-18), tools/list,
# then tools/call get_org_snapshot. Streamable HTTP, plain JSON responses.
#
# Usage: WORKFORCE_KEY=tnn_xxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy \
#          MCP_URL=https://crew.tenon.page/mcp scripts/probe-keyed-mcp.sh
set -euo pipefail

URL="${MCP_URL:-https://crew.tenon.page/mcp}"
KEY="${WORKFORCE_KEY:?set WORKFORCE_KEY to a workspace key (tnn_<8>_<32>)}"
AUTH=(
  -H "Authorization: Bearer ${KEY}"
  -H 'content-type: application/json'
  -H 'accept: application/json, text/event-stream'
  -H 'mcp-protocol-version: 2025-06-18'
)

curl -sS "$URL" "${AUTH[@]}" -d '{
  "jsonrpc":"2.0","id":1,"method":"initialize",
  "params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"antigravity-probe","version":"1"}}
}'
echo
curl -sS "$URL" "${AUTH[@]}" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
echo
curl -sS "$URL" "${AUTH[@]}" -d '{
  "jsonrpc":"2.0","id":3,"method":"tools/call",
  "params":{"name":"get_org_snapshot","arguments":{}}
}'
echo
