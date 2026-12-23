import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexTurn } from "../server/adapters/codex.mjs";
import { antigravityTurn } from "../server/adapters/antigravity.mjs";
const fake = `import {createInterface} from 'node:readline';
const kind=process.argv[2],send=x=>console.log(JSON.stringify(x));
let turn, queued, rejected;
for await(const line of createInterface({input:process.stdin})){
 const r=JSON.parse(line);
 if(r.method==='initialize')send({id:r.id,result:{agentCapabilities:{loadSession:true,promptCapabilities:{image:true}}}});
 else if(r.method==='thread/start')send({id:r.id,result:{thread:{id:'codex-fixture'}}});
 else if(r.method==='thread/queue/list')send({id:r.id,result:{data:queued?[queued]:[],nextCursor:null}});
 else if(r.method==='turn/start' && r.params.input?.[0]?.text.startsWith('STEER_')){
   turn='active-turn';
   rejected=r.params.input[0].text==='STEER_REJECT';
   queued={id:'steer-item',clientUserMessageId:'original-client-id',input:[{type:'text',text:'Redirect this turn'}]};
   send({id:r.id,result:{turn:{id:turn}}});
 }
 else if(r.method==='thread/queue/delete'){
   if(!queued||r.params.queuedSubmissionId!==queued.id)process.exit(6);
   queued=null;
   send({id:r.id,result:{deleted:true}});
 }
 else if(r.method==='turn/steer'){
   if(r.params.expectedTurnId!==turn||r.params.input[0].text!=='Redirect this turn'||queued)process.exit(7);
   if(rejected) send({id:r.id,error:{code:-32602,message:'Turn changed'}});
   else {
     send({id:r.id,result:{turnId:turn}});
     send({method:'turn/completed',params:{threadId:'codex-fixture',turn:{id:turn,status:'completed'}}});
   }
 }
 else if(r.method==='thread/queue/add' && rejected){
   if(r.params.clientUserMessageId!=='original-client-id'||queued)process.exit(8);
   send({id:r.id,result:{queuedSubmission:{id:'restored',clientUserMessageId:r.params.clientUserMessageId}}});
   send({method:'item/completed',params:{threadId:'codex-fixture',item:{type:'userMessage',clientId:r.params.clientUserMessageId}}});
   send({method:'turn/completed',params:{threadId:'codex-fixture',turn:{id:turn,status:'completed'}}});
 }
 else if(r.method==='turn/start' && r.params.input?.[0]?.text==='QUEUE_FIXTURE'){
   if(turn) process.exit(4);
   turn='initial';
   send({method:'item/agentMessage/delta',params:{threadId:'codex-fixture',itemId:'initial-answer',delta:'First'}});
   send({method:'item/agentMessage/delta',params:{threadId:'codex-fixture',itemId:'initial-answer',delta:' message'}});
   send({id:r.id,result:{turn:{id:turn}}});
 }
 else if(r.method==='thread/queue/add'){
   if(turn!=='initial'||r.params.threadId!=='codex-fixture'||r.params.input?.[0]?.text!=='follow up')process.exit(5);
   const clientId=r.params.clientUserMessageId;
   send({id:r.id,result:{queuedSubmission:{id:'native-submission',clientUserMessageId:clientId}}});
   send({method:'turn/completed',params:{threadId:'codex-fixture',turn:{id:turn,status:'completed'}}});
   turn='follow-up';
   send({method:'turn/started',params:{threadId:'codex-fixture',turn:{id:turn}}});
   send({method:'item/completed',params:{threadId:'codex-fixture',item:{id:'follow-up-input',type:'userMessage',clientId}}});
   send({method:'item/agentMessage/delta',params:{threadId:'codex-fixture',itemId:'follow-up-answer',delta:'FOLLOW_UP'}});
   send({method:'item/agentMessage/delta',params:{threadId:'codex-fixture',itemId:'follow-up-answer',delta:'_RAN'}});
   send({method:'item/completed',params:{threadId:'codex-fixture',item:{id:'follow-up-answer',type:'agentMessage',text:'FOLLOW_UP_RAN'}}});
   send({method:'turn/completed',params:{threadId:'codex-fixture',turn:{id:turn,status:'completed'}}});
 }
 else if(r.method==='turn/start' && r.params.input?.[0]?.text==='QUOTA_FIXTURE'){send({id:r.id,result:{turn:{id:'turn'}}});send({method:'turn/completed',params:{threadId:'codex-fixture',turn:{status:'failed',error:{message:'Native quota exhausted',codexErrorInfo:'usageLimitExceeded'}}}});}
 else if(r.method==='turn/start'){send({id:r.id,result:{turn:{id:'turn'}}});send({id:99,method:'mcpServer/elicitation/request',params:{threadId:'codex-fixture',serverName:'brain',mode:'form',message:'Allow task_context?',requestedSchema:{type:'object',properties:{}}}});}
 else if(r.id===99){if(r.result?.action!=='accept')process.exit(2);send({method:'item/completed',params:{threadId:'codex-fixture',item:{id:'answer',type:'agentMessage',text:'MCP_ALLOWED'}}});send({method:'thread/tokenUsage/updated',params:{threadId:'codex-fixture',tokenUsage:{last:{totalTokens:123},total:{totalTokens:9999},modelContextWindow:400000}}});send({method:'turn/completed',params:{threadId:'codex-fixture',turn:{status:'completed'}}});}
 else if(r.method==='session/new')send({id:r.id,result:{sessionId:'agy-fixture',modes:{availableModes:[{id:'plan'},{id:'accept-edits'}]}}});
 else if(r.method==='session/set_mode'){if(!['plan','accept-edits'].includes(r.params.modeId))send({id:r.id,error:{message:'Auto mode is not available'}});else send({id:r.id,result:{}});}
 else if(r.method==='session/prompt'){turn=r.id;send({id:88,method:'session/request_permission',params:{sessionId:'agy-fixture',toolCall:{title:'fixture'},options:[{kind:'allow_always',optionId:'always'},{kind:'allow_once',optionId:'once'},{kind:'reject_once',optionId:'deny'}]}});}
 else if(r.id===88){if(r.result?.outcome?.optionId!=='once')process.exit(3);send({method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ONCE_ONLY'}}}});send({method:'session/update',params:{update:{sessionUpdate:'usage_update',used:0,size:1048576}}});send({id:turn,result:{stopReason:'end_turn'}});}
}
`;
test("native MCP approval is forwarded and final Codex messages survive without deltas; ACP never chooses permanent approval", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-interactive-")),
    oldPath = process.env.PATH;
  try {
    await writeFile(join(root, "fake.mjs"), fake);
    for (const name of ["codex", "agy"])
      await writeFile(
        join(root, name),
        `#!/bin/sh\nexec '${process.execPath}' '${join(root, "fake.mjs")}' '${name}'\n`,
        { mode: 0o700 },
      );
    process.env.PATH = root + ":" + oldPath;
    const events = [],
      requests = [];
    const context = {
      emit: (e) => events.push(e),
      approval: {
        ask: async (r) => {
          requests.push(r);
          return { allow: true };
        },
      },
      signal: AbortSignal.timeout(10000),
    };
    assert.equal(
      (
        await codexTurn(
          { mode: "workspace-write", prompt: "fixture" },
          root,
          context,
        )
      ).status,
      "completed",
    );
    const exhausted = await codexTurn(
      { mode: "read-only", prompt: "QUOTA_FIXTURE" },
      root,
      context,
    );
    assert.equal(exhausted.status, "failed");
    assert.equal(exhausted.quotaConfirmed, true);
    assert.equal(exhausted.reason, "quota-exhausted");
    assert.equal(requests[0].kind, "form");
    const codexContext = events.find(
      (e) => e.type === "provider-usage" && e.provider === "codex",
    ).context;
    assert.equal(codexContext.usedTokens, 123);
    assert.equal(codexContext.limitTokens, 400000);
    assert.ok(
      events.some((e) => e.type === "message" && e.text === "MCP_ALLOWED"),
    );
    assert.equal(
      (
        await antigravityTurn(
          { mode: "workspace-write", prompt: "fixture" },
          root,
          context,
        )
      ).status,
      "completed",
    );
    const beforeFullAccess = requests.length;
    assert.equal(
      (
        await antigravityTurn(
          { mode: "full-access", prompt: "fixture" },
          root,
          context,
        )
      ).status,
      "completed",
    );
    assert.equal(
      requests.length,
      beforeFullAccess,
      "full access grants once without an interactive request",
    );
    assert.ok(events.some((e) => e.text === "ONCE_ONLY"));
    const agyContext = events.find(
      (e) => e.type === "provider-usage" && e.provider === "antigravity",
    ).context;
    assert.equal(agyContext.usedTokens, 0);
    assert.equal(agyContext.limitTokens, 1048576);
  } finally {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("trusted task tools are scoped, delivery intent does not approve external MCP or native commands", async () => {
  const { preapprovedTaskTool } =
    await import("../server/adapters/trusted-tools.mjs");
  assert.equal(
    preapprovedTaskTool("task_context", { mode: "read-only" }),
    true,
  );
  assert.equal(
    preapprovedTaskTool("attachment_read", { mode: "read-only" }),
    true,
  );
  assert.equal(
    preapprovedTaskTool("git_apply", { mode: "read-only", deploy: true }),
    false,
  );
  assert.equal(
    preapprovedTaskTool("deploy_start", {
      mode: "workspace-write",
      deploy: false,
    }),
    false,
  );
  assert.equal(
    preapprovedTaskTool("deploy_start", {
      mode: "workspace-write",
      deploy: true,
    }),
    true,
  );
  assert.equal(
    preapprovedTaskTool("browser_run_code_unsafe", {
      mode: "workspace-write",
      deploy: true,
    }),
    false,
  );
});

test("native Codex queues a follow-up on the active thread and streams its turn without another turn/start", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-native-queue-"));
  const oldPath = process.env.PATH;
  const signal = AbortSignal.timeout(5000);
  try {
    await writeFile(join(root, "fake.mjs"), fake);
    await writeFile(
      join(root, "codex"),
      `#!/bin/sh\nexec '${process.execPath}' '${join(root, "fake.mjs")}' codex "$@"\n`,
      { mode: 0o700 },
    );
    process.env.PATH = root + ":" + oldPath;
    const events = [];
    let request, acknowledgement;
    const result = await codexTurn(
      {
        prompt: "QUEUE_FIXTURE",
        mode: "read-only",
      },
      root,
      {
        signal,
        emit(event) {
          events.push(event);
          if (event.type === "native-queue-ready")
            request = {
              requestId: "follow-up-fixture",
              prompt: "follow up",
              acknowledge: (receipt) => {
                acknowledgement = receipt;
              },
            };
        },
        receiveFollowUp() {
          const received = request;
          request = null;
          return received;
        },
      },
    );
    assert.equal(result.status, "completed");
    assert.deepEqual(acknowledgement, {
      queuedSubmissionId: "native-submission",
    });
    assert.equal(
      events
        .filter((event) => event.type === "delta")
        .map((event) => event.text)
        .join(""),
      "First messageFOLLOW_UP_RAN",
    );
    assert(events.some((event) => event.type === "queued-user-message" && event.text === "follow up"));
    assert.equal(
      events.some((event) => event.type === "message"),
      false,
    );
  } finally {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex steers queued text once and restores it after an explicit native rejection", async () => {
  const root = await mkdtemp(join(tmpdir(), "brain-native-steer-"));
  const oldPath = process.env.PATH;
  try {
    await writeFile(join(root, "fake.mjs"), fake);
    await writeFile(
      join(root, "codex"),
      `#!/bin/sh\nexec '${process.execPath}' '${join(root, "fake.mjs")}' codex "$@"\n`,
      { mode: 0o700 },
    );
    process.env.PATH = root + ":" + oldPath;
    for (const [prompt, steered] of [["STEER_ACCEPT", true], ["STEER_REJECT", false]]) {
      const events = [];
      let request, acknowledgement;
      const result = await codexTurn({ prompt, mode: "read-only" }, root, {
        signal: AbortSignal.timeout(5000),
        emit(event) {
          events.push(event);
          if (event.type === "native-queue-ready")
            request = {
              action: "steer",
              requestId: "steer-request",
              queuedSubmissionId: "steer-item",
              acknowledge: (receipt) => {
                acknowledgement = receipt;
              },
            };
        },
        receiveFollowUp() {
          const received = request;
          request = null;
          return received;
        },
      });
      assert.equal(result.status, "completed");
      assert.deepEqual(acknowledgement, { queuedSubmissionId: steered ? "steer-item" : "restored", steered });
      assert(events.some((e) => e.text === "Steer requested: Redirect this turn"));
      assert.equal(events.some((e) => e.type === "queued-user-message"), steered || events.some((e) => e.text === "Codex started the queued follow-up"));
    }
  } finally {
    process.env.PATH = oldPath;
    await rm(root, { recursive: true, force: true });
  }
});
