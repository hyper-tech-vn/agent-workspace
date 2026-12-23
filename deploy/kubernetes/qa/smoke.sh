#!/bin/sh
# Run the QA browser and a synthetic preview in separate isolated containers.
set -eu
image=${1:?QA image reference required}
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
suffix="$(date +%s)-$$"
network="workspace-qa-$suffix"
qa="workspace-qa-browser-$suffix"
fixture="workspace-qa-fixture-$suffix"
docker network create --internal "$network" >/dev/null
cleanup() {
  docker rm -f "$fixture" "$qa" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT HUP INT TERM
docker run -d --name "$qa" --network "$network" --network-alias workspace-qa.brain-qa.svc \
  --read-only --cap-drop ALL --security-opt no-new-privileges --shm-size 256m \
  --tmpfs /tmp:uid=1000,gid=1000,mode=0700,size=256m "$image" >/dev/null
docker run -d --name "$fixture" --network "$network" --entrypoint node "$image" -e '
const http = require("node:http");
let otherOriginRequests = 0;
http.createServer((_req, res) => {
  otherOriginRequests++;
  res.end("wrong origin");
}).listen(4182, "0.0.0.0");
http.createServer((req, res) => {
  if (req.url === "/counter") return res.end(String(otherOriginRequests));
  if (req.url === "/outside") {
    res.writeHead(302, { location: "http://" + req.headers.host.split(":")[0] + ":4182/" }).end();
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html" }).end(
    `<h1>Brain QA fixture</h1><input aria-label="name"><button onclick="document.querySelector(&quot;p&quot;).textContent=&quot;Hello &quot;+document.querySelector(&quot;input&quot;).value">Apply</button><p></p>`
  );
}).listen(4173, "0.0.0.0");
' >/dev/null
docker exec -i "$fixture" node - <<'JS'
const assert = require("node:assert/strict");
const { setTimeout: pause } = require("node:timers/promises");
(async () => {
  const url = "http://workspace-qa.brain-qa.svc:8080";
  for (let retry = 0; ; retry++) {
    if (await fetch(url+"/healthz").then(r=>r.ok).catch(()=>false)) break;
    if (retry >= 20) throw Error("QA service did not become ready");
    await pause(250);
  }
  const capture = (body) => fetch(url+"/screenshot", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await capture({
    port: 4173, steps: [
      { action: "visible", selector: "h1" },
      { action: "fill", selector: "input", value: "sample" },
      { action: "click", selector: "button" },
      { action: "text", selector: "p", value: "Hello sample" },
    ],
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("content-type"), "image/png");
  const png = Buffer.from(await result.arrayBuffer());
  assert.equal(png.subarray(1,4).toString(), "PNG");
  assert.equal(png.readUInt32BE(16), 1280);
  assert.equal(png.readUInt32BE(20), 720);
  assert.equal((await capture({ port: 22 })).status, 400);
  assert.equal((await capture({ port: 4173, path: "//example.com/" })).status, 400);
  assert.equal((await capture({ port: 4173, path: "/outside" })).status, 422);
  assert.equal(await (await fetch("http://127.0.0.1:4173/counter")).text(), "0");
  const fresh = await capture({
    port: 4173,
    steps: [{ action: "text", selector: "h1", value: "Brain QA fixture" }],
  });
  assert.equal(fresh.status, 200);
  await fresh.body.cancel();
  console.log("Independent QA container verified interactions, screenshot dimensions, origin isolation and cleanup");
})().catch((error) => { console.error(error); process.exitCode = 1; });
JS

docker exec "$fixture" mkdir -p /tmp/client
docker cp "$root/deploy/kubernetes/runner/with-preview.mjs" "$fixture:/tmp/client/with-preview.mjs"
docker cp "$root/deploy/kubernetes/qa/contract.mjs" "$fixture:/tmp/client/contract.mjs"
docker cp "$root/deploy/kubernetes/qa/client.mjs" "$fixture:/tmp/client/client.mjs"
address=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$fixture")
docker exec -i --env "QA_PREVIEW_HOST=$address" --env 'QA_SERVICE=workspace-qa.brain-qa.svc:8080' "$fixture" sh -s <<'SH'
set -eu
cd /tmp/client
cat > workspace-qa <<'WRAPPER'
#!/bin/sh
exec node /tmp/client/client.mjs "$@"
WRAPPER
chmod 0755 workspace-qa
printf '%s\n' '{"steps":[{"action":"text","selector":"h1","value":"Dedicated QA"}]}' > plan.json
PATH="/tmp/client:$PATH" node with-preview.mjs "http://$QA_PREVIEW_HOST:4174/" \
  node -e 'require("node:http").createServer((_req,res)=>res.end("<h1>Dedicated QA</h1>")).listen(4174,process.env.QA_PREVIEW_HOST)' \
  -- workspace-qa plan.json checked.png
node -e '
const assert = require("node:assert/strict");
const data = require("node:fs").readFileSync("checked.png");
assert.equal(data.readUInt32BE(16), 1280);
assert.equal(data.readUInt32BE(20), 720);
fetch(process.env.QA_PREVIEW_HOST && "http://" + process.env.QA_PREVIEW_HOST + ":4174/")
  .then(() => { console.error("Preview did not stop"); process.exitCode = 1; })
  .catch(() => console.log("Runner client verified screenshot delivery and app cleanup"));
'
SH
