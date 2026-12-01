import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { SqliteWorkspace } from "../core/sqlite-workspace";
import { Auth } from "../server/auth";
import { createServer } from "../server/app";
import { dailyBackup } from "../migration/storage";
async function fixture(t: test.TestContext, withClient = false, withBackups = false) {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "todo-http-test-"));
  const backups = withBackups ? { state: dir, backups: dir + "-backups", check: () => {} } : undefined;
  const vault = new SqliteWorkspace(path.join(dir, "todo.sqlite")).start();
  const auth = new Auth(path.join(dir, "state"));
  const loginFile = (await auth.initialize())!;
  const password = (await fs.readFile(loginFile, "utf8"))
    .split("Password: ")[1]
    .split("\n")[0];
  const origin = "http://localhost:4310";
  const clientDir = withClient ? path.join(dir, "client") : undefined;
  if (clientDir) {
    await fs.mkdir(clientDir);
    await fs.writeFile(
      path.join(clientDir, "index.html"),
      "<title>Full app</title>",
    );
  }
  const app = await createServer({
    vault,
    auth,
    publicOrigin: origin,
    clientDir,
    backups,
  });
  t.after(async () => {
    await app.close();
    await auth.flush();
    await vault.close();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(dir + "-backups", { recursive: true, force: true });
  });
  const headers = {
    host: "localhost:4310",
    origin,
    "content-type": "application/json",
  };
  const login = await app.inject({
    method: "POST",
    url: "/api/login",
    headers,
    payload: { username: "owner", password },
  });
  assert.equal(login.statusCode, 200);
  const session = login.json();
  const cookie = login.cookies[0].name + "=" + login.cookies[0].value;
  return {
    app,
    vault,
    auth,
    password,
    headers: { ...headers, cookie, "x-todo-csrf": session.csrf },
    cookie,
    dir,
    backups,
  };
}
test("authentication protects workspace data and uses HttpOnly SameSite session cookies", async (t) => {
  const f = await fixture(t);
  const unauth = await f.app.inject({
    url: "/api/workspace",
    headers: { host: "localhost:4310" },
  });
  assert.equal(unauth.statusCode, 401);
  const info = await f.app.inject({
    url: "/api/session",
    headers: { host: "localhost:4310", cookie: f.cookie },
  });
  assert.equal(info.json().authenticated, true);
  const login = await f.app.inject({
    method: "POST",
    url: "/api/login",
    headers: {
      host: "localhost:4310",
      origin: "http://localhost:4310",
      "content-type": "application/json",
    },
    payload: { username: "owner", password: f.password },
  });
  assert.match(login.headers["set-cookie"] as string, /HttpOnly/);
  assert.match(login.headers["set-cookie"] as string, /SameSite=Strict/i);
});
test("wrong hosts, cross-origin writes and missing CSRF tokens are denied", async (t) => {
  const f = await fixture(t);
  const payload = { requestId: randomUUID(), title: "Blocked" };
  assert.equal(
    (
      await f.app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { ...f.headers, host: "evil.example" },
        payload,
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await f.app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { ...f.headers, origin: "https://evil.example" },
        payload,
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await f.app.inject({
        method: "POST",
        url: "/api/tasks",
        headers: { ...f.headers, "x-todo-csrf": "" },
        payload,
      })
    ).statusCode,
    403,
  );
  assert.equal((await f.vault.snapshot()).tasks.length, 0);
});
test("workspace operations send JSON when a browser asks for HTML", async (t) => {
  const f = await fixture(t);
  const title = "Draft <review> & notes";
  const response = await f.app.inject({
    method: "POST",
    url: "/api/tasks",
    headers: { ...f.headers, accept: "text/html" },
    payload: { title, requestId: randomUUID() },
  });
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers["content-type"]), /^application\/json\b/);
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  assert.equal(response.json().title, title);
});
test("HTTP mutations require revisions and reject stale updates", async (t) => {
  const f = await fixture(t);
  const create = await f.app.inject({
    method: "POST",
    url: "/api/tasks",
    headers: f.headers,
    payload: { requestId: randomUUID(), title: "HTTP task" },
  });
  assert.equal(create.statusCode, 200);
  const task = create.json();
  const missing = await f.app.inject({
    method: "PATCH",
    url: "/api/tasks/" + task.id,
    headers: f.headers,
    payload: { title: "Updated task" },
  });
  assert.equal(missing.statusCode, 428);
  const updated = await f.app.inject({
    method: "PATCH",
    url: "/api/tasks/" + task.id,
    headers: { ...f.headers, "if-match": task.revision },
    payload: { title: "Updated task" },
  });
  assert.equal(updated.statusCode, 200);
  const stale = await f.app.inject({
    method: "PATCH",
    url: "/api/tasks/" + task.id,
    headers: { ...f.headers, "if-match": task.revision },
    payload: { title: "Old write" },
  });
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.json().error.current.title, "Updated task");
});
test("project creation and renaming reserve the same names across HTTP and MCP", async (t) => {
  const f = await fixture(t);
  const { token } = await f.auth.createToken("project test");
  const create = (title: string, requestId = randomUUID()) => f.app.inject({
    method: "POST",
    url: "/api/projects",
    headers: f.headers,
    payload: { requestId, title },
  });
  const edit = (project: { id: string; revision: string }, patch: object) => f.app.inject({
    method: "PATCH",
    url: `/api/projects/${project.id}`,
    headers: { ...f.headers, "if-match": project.revision },
    payload: patch,
  });
  const mcpCreate = (title: string) => f.app.inject({
    method: "POST",
    url: "/mcp",
    headers: {
      host: f.headers.host,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    payload: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "add_project", arguments: { title, description: "" } },
    },
  });

  const requestId = randomUUID();
  const original = await create("Café  Ops", requestId);
  assert.equal(original.statusCode, 200);
  const project = original.json();
  const retry = await create("Café  Ops", requestId);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().id, project.id);
  assert.equal((await edit(project, { archived: true })).statusCode, 200);

  const other = await create("Planning");
  assert.equal(other.statusCode, 200);
  const proposedName = "  CAFE\u0301\tOPS  ";
  const rename = await edit(other.json(), { title: proposedName });
  assert.equal(rename.statusCode, 409);
  const expected = { status: 409, code: "PROJECT_EXISTS", message: "A project with this name already exists." };
  assert.deepEqual(rename.json().error, expected);
  const duplicate = await create(proposedName);
  assert.equal(duplicate.statusCode, 409);
  assert.deepEqual(duplicate.json().error, expected);
  const mcpDuplicate = await mcpCreate(proposedName);
  assert.equal(mcpDuplicate.statusCode, 200);
  assert.equal(mcpDuplicate.json().result.isError, true);
  assert.equal(mcpDuplicate.json().result.content[0].text, expected.message);
  assert.equal((await edit(other.json(), { title: "PLANNING" })).statusCode, 200);

  const [httpRace, mcpRace] = await Promise.all([
    create("Shared project"),
    mcpCreate("shared   project"),
  ]);
  assert.ok([200, 409].includes(httpRace.statusCode));
  assert.equal(mcpRace.statusCode, 200);
  assert.equal(httpRace.statusCode === 200, Boolean(mcpRace.json().result.isError));
  assert.equal((await f.vault.snapshot()).projects.length, 3);
});
test("request validation rejects unknown fields, traversal identities and invalid dates", async (t) => {
  const f = await fixture(t);
  for (const payload of [
    { requestId: randomUUID(), title: "Bad", path: "../outside.md" },
    { requestId: randomUUID(), title: "Bad date", due: "2026-02-31" },
    { requestId: "../../outside", title: "Traversal" },
  ])
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: "/api/tasks",
          headers: f.headers,
          payload,
        })
      ).statusCode,
      400,
    );
  assert.equal((await f.vault.snapshot()).tasks.length, 0);
});
test("logout invalidates the server session", async (t) => {
  const f = await fixture(t);
  assert.equal(
    (
      await f.app.inject({
        method: "POST",
        url: "/api/logout",
        headers: f.headers,
        payload: {},
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (await f.app.inject({ url: "/api/workspace", headers: f.headers }))
      .statusCode,
    401,
  );
});
test("changing a password invalidates other sessions and removes the initial cleartext login file", async (t) => {
  const f = await fixture(t);
  const other = await f.auth.login("owner", f.password);
  const changed = await f.app.inject({
    method: "POST",
    url: "/api/account/password",
    headers: f.headers,
    payload: {
      currentPassword: f.password,
      newPassword: "A temporary test password 123",
    },
  });
  assert.equal(changed.statusCode, 200);
  assert.equal(f.auth.session(other.id), null);
  await assert.rejects(fs.access(path.join(f.dir, "state/initial-login.txt")));
  await assert.rejects(f.auth.login("owner", f.password), {
    code: "LOGIN_FAILED",
  });
  const fresh = await f.auth.login("owner", "A temporary test password 123");
  assert.ok(fresh.csrf);
});
test("health and readiness report process and workspace state", async (t) => {
  const f = await fixture(t);
  const h = await f.app.inject({
    url: "/healthz",
    headers: { host: "localhost:4310" },
  });
  assert.equal(h.json().status, "ok");
  const r = await f.app.inject({
    url: "/readyz",
    headers: { host: "localhost:4310" },
  });
  assert.equal(r.json().ready, true);
});
test("The web root serves Todo and unknown paths return 404", async (t) => {
  const f = await fixture(t, true);
  const root = await f.app.inject({ url: "/", headers: f.headers });
  assert.equal(root.statusCode, 200);
  assert.match(root.body, /Full app/);
  assert.equal(root.headers["cache-control"], "no-cache");
  for (const url of ["/missing", "/missing.html", "/api/missing"]) {
    const response = await f.app.inject({ url, headers: f.headers });
    assert.equal(response.statusCode, 404);
    assert.equal(response.json().error.code, "NOT_FOUND");
  }
});

test("malformed/oversized JSON receives a bounded client error", async (t) => {
  const f = await fixture(t);
  const malformed = await f.app.inject({ method: "POST", url: "/api/tasks", headers: f.headers, payload: "{bad json" });
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.json().error.code, "REQUEST_INVALID");
  const tooLarge = await f.app.inject({ method: "POST", url: "/api/tasks", headers: f.headers, payload: JSON.stringify({ notes: "x".repeat(2_100_001) }) });
  assert.equal(tooLarge.statusCode, 413);
  assert.equal((await f.vault.snapshot()).tasks.length, 0);
});

test("repeated failed logins are throttled", async (t) => {
  const f = await fixture(t);
  let throttled = false;
  for (let i = 0; i < 11; i++) {
    const result = await f.app.inject({ method: "POST", url: "/api/login", headers: f.headers, payload: { username: "owner", password: "incorrect password" } });
    if (result.statusCode === 429) {
      throttled = true;
      assert.equal(result.json().error.code, "RATE_LIMIT");
    } else assert.equal(result.statusCode, 401);
  }
  assert.ok(throttled);
});

test("readiness becomes unavailable when task storage loses write access", async (t) => {
  const f = await fixture(t);
  const database = path.join(f.dir, "todo.sqlite");
  await fs.chmod(database, 0o400);
  t.after(() => fs.chmod(database, 0o600).catch(() => {}));
  const result = await f.app.inject({ url: "/readyz", headers: f.headers });
  assert.equal(result.statusCode, 503);
  assert.equal(result.json().ready, false);
  assert.equal((await f.app.inject({ url: "/healthz", headers: f.headers })).statusCode, 200);
  await fs.chmod(database, 0o600);
});
test("sign-in lasts a week and agent tokens are managed by the signed-in owner", async (t) => {
  const f = await fixture(t);
  const session = await f.app.inject({
    url: "/api/session",
    headers: { host: "localhost:4310", cookie: f.cookie },
  });
  assert.equal(session.cookies[0].maxAge, 604800);
  const { "x-todo-csrf": _, ...noCsrf } = f.headers;
  const denied = await f.app.inject({
    method: "POST",
    url: "/api/tokens",
    headers: noCsrf,
    payload: { name: "Claude Code" },
  });
  assert.equal(denied.statusCode, 403);
  const created = await f.app.inject({
    method: "POST",
    url: "/api/tokens",
    headers: f.headers,
    payload: { name: "Claude Code" },
  });
  assert.equal(created.statusCode, 200);
  assert.match(created.json().token, /^todo_pat_/);
  assert.equal(created.json().endpoint, "http://localhost:4310/mcp");
  const list = await f.app.inject({ url: "/api/tokens", headers: f.headers });
  assert.deepEqual(
    list.json().map((t: { name: string }) => t.name),
    ["Claude Code"],
  );
  assert.doesNotMatch(list.body, /todo_pat_|sha256/);
  const revoked = await f.app.inject({
    method: "POST",
    url: "/api/tokens/" + created.json().info.id + "/revoke",
    headers: f.headers,
    payload: {},
  });
  assert.equal(revoked.statusCode, 200);
});
test("percent-encoded paths cannot skip sign-in or token checks", async (t) => {
  const f = await fixture(t);
  const api = await f.app.inject({
    url: "/%61pi/workspace",
    headers: { host: "localhost:4310" },
  });
  assert.equal(api.statusCode, 401);
  const mcp = await f.app.inject({
    method: "POST",
    url: "/%6dcp",
    headers: {
      host: "localhost:4310",
      origin: "http://localhost:4310",
      "content-type": "application/json",
    },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  });
  assert.equal(mcp.statusCode, 401);
});
test("every signed-in API response renews the week-long cookie", async (t) => {
  const f = await fixture(t);
  const res = await f.app.inject({ url: "/api/workspace", headers: f.headers });
  assert.equal(res.statusCode, 200);
  assert.equal(res.cookies.find((c) => c.name === "todo_session")?.maxAge, 604800);
});

test("daily backups are listed and restored in place through the signed-in API", async (t) => {
  const f = await fixture(t, false, true);
  await f.vault.createTask({ requestId: randomUUID(), title: "Saved in backup" });
  await dailyBackup({ ...f.backups!, day: f.vault.today() });
  await f.vault.createTask({ requestId: randomUUID(), title: "Added later" });
  const list = await f.app.inject({ url: "/api/backups", headers: f.headers });
  assert.equal(list.statusCode, 200);
  const [daily] = list.json();
  assert.equal(daily.name, "todo-" + f.vault.today());
  const outside = await f.app.inject({ method: "POST", url: "/api/backups/..%2Fstate/restore", headers: f.headers, payload: {} });
  assert.equal(outside.statusCode, 404);
  const restored = await f.app.inject({ method: "POST", url: `/api/backups/${daily.name}/restore`, headers: f.headers, payload: {} });
  assert.equal(restored.statusCode, 200);
  assert.deepEqual((await f.vault.snapshot()).tasks.map((task) => task.title), ["Saved in backup"]);
});
