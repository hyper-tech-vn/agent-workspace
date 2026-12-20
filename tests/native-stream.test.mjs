import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNative } from "../server/providers.mjs";

test(
  "Antigravity sends one turn and closes input only after its terminal result",
  { timeout: 5000 },
  async () => {
    const folder = mkdtempSync(join(tmpdir(), "workspace-native-stream-"));
    const oldPath = process.env.PATH;
    let run;
    try {
      writeFileSync(
        join(folder, "agy"),
        `#!${process.execPath}
import {createInterface} from 'node:readline';
let ended=false, count=0, resultSent=false;
const result=response=>{if(resultSent)return;resultSent=true;console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response,conversation_id:'fixture-native'}}));};
const input=createInterface({input:process.stdin});
input.on('line',line=>{
 const row=JSON.parse(line);count++;
 if(row.message.content!=='fixture one-turn task')process.exit(2);
 setTimeout(()=>result(ended?'':'Response after native tools; requests='+count),60);
});
input.on('close',()=>{ended=true;if(!resultSent)result('');});
setTimeout(()=>process.exit(3),2000).unref();
`,
        { mode: 0o700 },
      );
      process.env.PATH = folder + ":" + oldPath;
      const events = [];
      run = runNative(
        {
          provider: "antigravity",
          mode: "read-only",
          prompt: "fixture one-turn task",
        },
        folder,
        (event) => events.push(event),
      );
      const outcome = await run.done;
      assert.equal(outcome.status, "completed");
      assert.equal(outcome.nativeId, "fixture-native");
      assert.deepEqual(
        events.filter((e) => e.type === "message").map((e) => e.text),
        ["Response after native tools; requests=1"],
      );
      assert.equal(
        events.some((e) => e.type === "error"),
        false,
      );
    } finally {
      run?.stop();
      process.env.PATH = oldPath;
      rmSync(folder, { recursive: true, force: true });
    }
  },
);
