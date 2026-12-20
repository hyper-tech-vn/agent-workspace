import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  lstat,
  rm,
  symlink,
  realpath,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  connectFolder,
  connectGitHub,
  loadConnections,
  mergeConnections,
  connectionStatus,
  discoverRepositories,
  beginConnection,
  connectionJob,
} from "../server/connections.mjs";
import {
  repositoryCatalog,
  repositoryContext,
} from "../server/repository-context.mjs";
import { git, Projects } from "../server/projects.mjs";
import { Store } from "../server/store.mjs";

async function fixture() {
  const root = await realpath(
      await mkdtemp(join(tmpdir(), "workspace-connection-")),
    ),
    allowed = join(root, "allowed"),
    state = join(root, "state"),
    source = join(allowed, "demo"),
    bin = join(root, "bin");
  await mkdir(source, { recursive: true });
  await mkdir(state);
  await mkdir(bin);
  execFileSync("git", ["init", "-b", "main", source], { stdio: "ignore" });
  await git(source, ["config", "user.name", "Fixture"]);
  await git(source, ["config", "user.email", "fixture@localhost"]);
  await writeFile(
    join(source, "README.md"),
    "# Current architecture\nAPI calls the worker.\n",
  );
  await writeFile(
    join(source, "AGENTS.md"),
    "Preserve data and normal release gates.\n",
  );
  await git(source, ["add", "."]);
  await git(source, ["commit", "-m", "base"]);
  const origin = join(root, "origin.git");
  execFileSync("git", ["clone", "--bare", source, origin], { stdio: "ignore" });
  const data = join(root, "github.json");
  await writeFile(data, JSON.stringify({ origin }));
  const fake = `#!/usr/bin/env node
const fs=require('fs'),cp=require('child_process'),d=JSON.parse(fs.readFileSync(process.env.FIXTURE_GITHUB)),a=process.argv.slice(2);
if(a[0]==='repo'&&a[1]==='clone'){cp.execFileSync('git',['clone','--single-branch',d.origin,a[3]],{stdio:'ignore'});process.exit(0);}
let x;if(a[0]==='api'){const p=a[1];if(p==='user')x={login:'fixture-user',html_url:'https://github.com/fixture-user',token:'must-never-leave-native-fixture'};else if(p.startsWith('user/orgs?'))x=[{login:'fixture-org',private_secret:'not-returned'}];else if(p.startsWith('orgs/fixture-org/repos?'))x=[{name:'demo',full_name:'fixture-org/demo',html_url:'https://github.com/fixture-org/demo',size:0,default_branch:'main',permissions:{push:true}}];else if(p.startsWith('orgs/paged/repos?')){const page=Number(new URL('https://fixture/'+p).searchParams.get('page'));x=Array.from({length:page===1?100:1},(_,i)=>({name:'r'+page+'-'+i,full_name:'paged/r'+page+'-'+i,html_url:'https://github.com/paged/r'+page+'-'+i,size:1,default_branch:'main',permissions:{push:false}}));}else {process.stderr.write('private-error-must-not-escape');process.exit(1);}}
if(!x)process.exit(1);process.stdout.write(JSON.stringify(x));`;
  await writeFile(join(bin, "gh"), fake, { mode: 0o700 });
  const oldPath = process.env.PATH,
    oldData = process.env.FIXTURE_GITHUB;
  process.env.PATH = bin + ":" + oldPath;
  process.env.FIXTURE_GITHUB = data;
  const config = {
    legacyCwd: allowed,
    workspaces: join(state, "workspaces"),
    connectionRoots: [allowed],
    connectionsFile: join(state, "connections.json"),
    connectionDirectory: join(state, "repositories"),
    projects: [],
  };
  return {
    root,
    source,
    state,
    config,
    cleanup: async () => {
      process.env.PATH = oldPath;
      if (oldData === undefined) delete process.env.FIXTURE_GITHUB;
      else process.env.FIXTURE_GITHUB = oldData;
      await rm(root, { recursive: true, force: true });
    },
  };
}
test("folder import preserves dirty existing features, persists privately and refuses root/symlink escapes", async () => {
  const f = await fixture();
  try {
    await git(f.source, ["switch", "-c", "already-working"]);
    await writeFile(join(f.source, "keep.txt"), "uncommitted");
    const result = await connectFolder(f.config, join(f.root, "allowed"));
    assert.equal(result.projects.length, 1);
    const rows = await loadConnections(f.config);
    assert.equal(rows[0].path, f.source);
    assert.equal(rows[0].baseBranch, "main");
    assert.equal(
      await git(f.source, ["branch", "--show-current"]),
      "already-working",
    );
    assert.match(await git(f.source, ["status", "--porcelain"]), /keep.txt/);
    assert.equal((await lstat(f.config.connectionsFile)).mode & 0o777, 0o600);
    assert.equal(
      (await connectFolder(f.config, f.source)).projects[0].status,
      "existing-preserved",
    );
    await assert.rejects(connectFolder(f.config, f.root), /outside/);
    await symlink(f.root, join(f.root, "allowed", "escape"));
    await assert.rejects(
      connectFolder(f.config, join(f.root, "allowed", "escape")),
      /outside/,
    );
    await assert.rejects(
      connectFolder(f.config, join(f.source, ".git")),
      /Private/,
    );
    assert.equal(
      mergeConnections(
        [{ id: "demo", path: f.source, deploy: "trusted" }],
        rows,
      )[0].deploy,
      "trusted",
    );
    assert.throws(
      () => mergeConnections([{ id: "demo", path: "/other" }], rows),
      /conflicts/,
    );
  } finally {
    await f.cleanup();
  }
});
test("native GitHub discovery reports the actual account, paginates and never returns raw auth/error fields", async () => {
  const f = await fixture();
  try {
    const status = await connectionStatus(f.config);
    assert.equal(status.account.login, "fixture-user");
    assert.equal(status.status, "verified");
    const nativePath = process.env.PATH;
    process.env.PATH = "/nonexistent-fixture";
    try {
      const unavailable = await connectionStatus(f.config);
      assert.equal(unavailable.status, "unavailable");
      assert.equal(unavailable.account, null);
    } finally {
      process.env.PATH = nativePath;
    }
    assert.equal(status.organizations[0].login, "fixture-org");
    assert.doesNotMatch(JSON.stringify(status), /must-never|private_secret/);
    assert.equal(
      (await discoverRepositories("paged")).repositories.length,
      101,
    );
    await assert.rejects(discoverRepositories("../other"), /Invalid/);
    await assert.rejects(
      discoverRepositories("unavailable"),
      (e) =>
        !e.message.includes("private-error") &&
        e.message.includes("GitHub request failed"),
    );
    const result = await connectGitHub(f.config, "fixture-org", ["demo"]);
    assert.equal(
      result.projects[0].empty,
      false,
      "GitHub size zero does not prove an empty repository",
    );
    const rows = await loadConnections(f.config);
    assert.equal(rows[0].repository, "https://github.com/fixture-org/demo");
    assert.equal(rows[0].readOnly, false);
    const again = await connectGitHub(
      { ...f.config, projects: rows },
      "fixture-org",
      ["demo"],
    );
    assert.equal(again.projects[0].status, "existing-preserved");
    await assert.rejects(
      connectGitHub(f.config, "fixture-org", ["../private"]),
      /Choose/,
    );
  } finally {
    await f.cleanup();
  }
});

test("folder collections deduplicate linked worktrees by actual Git common directory", async () => {
  const f = await fixture();
  try {
    const linked = join(f.root, "allowed", "linked-feature");
    await git(f.source, [
      "worktree",
      "add",
      "-b",
      "feature/already-working",
      linked,
    ]);
    await writeFile(join(linked, "preserve.txt"), "Uncommitted linked feature");
    const imported = await connectFolder(f.config, join(f.root, "allowed"));
    assert.equal(imported.projects.length, 1);
    assert.equal((await loadConnections(f.config)).length, 1);
    const again = await connectFolder(
      { ...f.config, projects: await loadConnections(f.config) },
      linked,
    );
    assert.deepEqual(again.projects, [
      { id: "demo", status: "existing-preserved" },
    ]);
    assert.equal(
      await git(linked, ["branch", "--show-current"]),
      "feature/already-working",
    );
    assert.match(await git(linked, ["status", "--porcelain"]), /preserve.txt/);
    assert.equal(await git(f.source, ["branch", "--show-current"]), "main");
  } finally {
    await f.cleanup();
  }
});

test("bare repositories are never exposed as ordinary folders", async () => {
  const f = await fixture();
  try {
    const bare = join(f.root, "allowed", "bare.git");
    execFileSync("git", ["clone", "--bare", f.source, bare], {
      stdio: "ignore",
    });
    await assert.rejects(
      connectFolder(f.config, bare),
      /Bare Git repositories/,
    );
    assert.deepEqual(await loadConnections(f.config), []);
    assert.equal(
      (await readFile(join(bare, "HEAD"), "utf8")).trim(),
      "ref: refs/heads/main",
    );
  } finally {
    await f.cleanup();
  }
});
test("connection jobs are durable, idempotent and never replay a runner-interrupted clone", async () => {
  const f = await fixture(),
    store = new Store(join(f.state, "runner.sqlite"));
  try {
    const args = { kind: "folder", path: f.source, requestId: randomUUID() };
    const started = beginConnection(f.config, store, args);
    assert.equal(started.status, "running");
    assert.equal(beginConnection(f.config, store, args).id, started.id);
    for (
      let i = 0;
      i < 100 && connectionJob(store, started.id).status === "running";
      i++
    )
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(connectionJob(store, started.id).status, "completed");
    assert.throws(
      () => beginConnection(f.config, store, { ...args, path: f.root }),
      /different/,
    );
    const orphan = randomUUID();
    store.set("connection:" + orphan, { id: orphan, status: "running" });
    assert.equal(connectionJob(store, orphan).status, "uncertain");
  } finally {
    store.close();
    await f.cleanup();
  }
});
test("architecture context is revision-backed, bounded and excludes private and escaping document paths", async () => {
  const f = await fixture(),
    store = new Store(join(f.state, "runner.sqlite"));
  try {
    const revision = await git(f.source, ["rev-parse", "HEAD"]);
    f.config.projects = [
      {
        id: "demo",
        path: f.source,
        context: {
          summary: "API and worker",
          revision,
          dependencies: ["missing"],
          documents: [".env", "../outside", "README.md"],
        },
      },
    ];
    const entry = (await repositoryCatalog(f.config, store)).repositories[0];
    assert.equal(entry.summaryStale, false);
    assert.deepEqual(entry.dependencies, []);
    assert(!entry.documents.includes(".env"));
    await writeFile(join(f.source, "README.md"), "x".repeat(60000));
    await git(f.source, ["add", "README.md"]);
    await git(f.source, ["commit", "-m", "new architecture"]);
    const result = await repositoryContext(f.config, store, "demo");
    assert.equal(result.summaryStale, true);
    const doc = result.documents.find((d) => d.path === "README.md");
    assert.equal(doc.text.length, 8000);
    assert.equal(doc.truncated, true);
    assert.match(doc.hash, /^[a-f0-9]{64}$/);
    await assert.rejects(
      repositoryContext(f.config, store, "unknown"),
      /not configured/,
    );
    assert.deepEqual((await repositoryCatalog({}, store)).repositories, []);
  } finally {
    store.close();
    await f.cleanup();
  }
});

test("plain folders connect without Git initialization or copying user files; concurrent direct edits are refused", async () => {
  const f = await fixture(),
    store = new Store(join(f.state, "runner.sqlite"));
  try {
    const path = join(f.root, "allowed", "plain");
    await mkdir(path);
    await writeFile(join(path, "README.md"), "Existing original file");
    await connectFolder(f.config, path);
    const rows = await loadConnections(f.config);
    assert.equal(rows[0].kind, "folder");
    const config = { ...f.config, projects: rows },
      projects = new Projects(config, store),
      id = randomUUID();
    store.add({
      id,
      project: "plain",
      runner: "fixture",
      provider: "codex",
      mode: "workspace-write",
      prompt: "edit folder",
    });
    store.status(id, "running");
    const workspace = await projects.workspace(store.task(id));
    assert.equal(workspace.kind, "folder");
    assert.equal(workspace.cwd, path);
    assert.equal(
      (await projects.browse("plain", "folder", "README.md")).text,
      "Existing original file",
    );
    assert.equal((await projects.status("plain", "folder")).head, null);
    assert.equal(
      (await repositoryCatalog(config, store)).repositories[0].status,
      "folder",
    );
    await assert.rejects(
      projects.plan("plain", "folder", "push-feature"),
      /no Git/,
    );
    await assert.rejects(
      projects.workspace({
        id: randomUUID(),
        project: "plain",
        mode: "workspace-write",
      }),
      /Another task/,
    );
    await assert.rejects(lstat(join(path, ".git")));
    assert.equal(
      await readFile(join(path, "README.md"), "utf8"),
      "Existing original file",
    );
    store.status(id, "completed");
    execFileSync("git", ["init", "-b", "main", path], { stdio: "ignore" });
    await git(path, ["config", "user.name", "Fixture"]);
    await git(path, ["config", "user.email", "fixture@localhost"]);
    await git(path, ["add", "README.md"]);
    await git(path, ["commit", "-m", "Explicit owner initialization"]);
    await assert.rejects(projects.workspace(store.task(id)), /Reconnect/);
    await connectFolder(config, path);
    const updated = new Projects(
      { ...config, projects: await loadConnections(config) },
      store,
    );
    await assert.rejects(updated.workspace(store.task(id)), /new conversation/);
    const feature = await updated.workspace({
      id: randomUUID(),
      project: "plain",
      mode: "workspace-write",
    });
    assert.equal(feature.kind, "feature");
    assert.notEqual(feature.cwd, path);
  } finally {
    store.close();
    await f.cleanup();
  }
});
