import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { invocation } from "../server/providers.mjs";
import { codexTurn } from "../server/adapters/codex.mjs";
import { preapprovedTaskTool } from "../server/adapters/trusted-tools.mjs";

test("full access maps to native provider permissions and retains explicit deployment intent", () => {
  const codex = invocation({ provider: "codex", mode: "full-access" });
  assert(codex.args.includes("danger-full-access"));
  assert(codex.args.includes('approval_policy="never"'));
  assert(
    invocation({ provider: "claude", mode: "full-access" }).args.includes(
      "bypassPermissions",
    ),
  );
  const agy = invocation({ provider: "antigravity", mode: "full-access" });
  assert(agy.args.includes("--dangerously-skip-permissions"));
  assert(!agy.args.includes("--sandbox"));
  assert.equal(
    preapprovedTaskTool("deploy_start", { mode: "full-access", deploy: false }),
    false,
  );
  assert.equal(
    preapprovedTaskTool("deploy_start", { mode: "full-access", deploy: true }),
    true,
  );
});

test("native Codex full access applies on resume and turn without routine approval prompts", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-full-access-")),
    old = process.env.PATH;
  try {
    await writeFile(
      join(root, "native.mjs"),
      `import {createInterface} from 'node:readline';
const send=x=>console.log(JSON.stringify(x));
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);
 if(r.method==='initialize')send({id:r.id,result:{}});
 if(r.method==='thread/resume'){
  if(r.params.approvalPolicy!=='never'||r.params.sandbox!=='danger-full-access')process.exit(2);
  send({id:r.id,result:{thread:{id:'resumed'}}});
 }
 if(r.method==='turn/start'){
  if(r.params.approvalPolicy!=='never'||r.params.sandboxPolicy.type!=='dangerFullAccess')process.exit(3);
  send({id:r.id,result:{turn:{id:'turn'}}});
  send({id:99,method:'item/commandExecution/requestApproval',params:{command:'fixture-only'}});
 }
 if(r.id===99){
  if(r.result?.decision!=='accept')process.exit(4);
  send({id:98,method:'mcpServer/elicitation/request',params:{serverName:'fixture',mode:'form',requestedSchema:{type:'object',properties:{}},_meta:{codex_approval_kind:'mcp_tool_call',tool_name:'fixture'}}});
 }
 if(r.id===98){
  if(r.result?.action!=='accept')process.exit(5);
  send({method:'turn/completed',params:{threadId:'resumed',turn:{status:'completed'}}});
 }
}
`,
    );
    await writeFile(
      join(root, "codex"),
      `#!/bin/sh\nexec '${process.execPath}' '${join(root, "native.mjs")}'\n`,
      { mode: 0o700 },
    );
    process.env.PATH = root + ":" + old;
    const result = await codexTurn(
      { mode: "full-access", nativeId: "resumed", prompt: "Fixture" },
      root,
      {
        emit: () => {},
        approval: {
          ask: async () => {
            throw Error("Routine approval was requested");
          },
        },
        signal: AbortSignal.timeout(10000),
      },
    );
    assert.equal(result.status, "completed");
  } finally {
    process.env.PATH = old;
    await rm(root, { recursive: true, force: true });
  }
});
