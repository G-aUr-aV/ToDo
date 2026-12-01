#!/usr/bin/env node
// Starts the built Todo server on a temporary workspace filled with invented tasks,
// for checking the interface in a browser and for screenshots. Run `npm run build` first.
// `npm run demo` keeps it running until Ctrl+C, then deletes the workspace.
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const appRoot = path.resolve(import.meta.dirname, "..");
const day = (offset) => {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return date.toLocaleDateString("en-CA");
};
const projects = ["Website relaunch", "Home", "Reading", "Health"];
// [title, project, plan day offset, deadline day offset, status, notes, repeat]
const openTasks = [
  ["Pay electricity bill", "Home", -1, 0, "todo"],
  ["Draft the hero copy for the landing page", "Website relaunch", 0, 2, "doing", "- [x] Collect three reference sites\n- [ ] Write two headline options\n- [ ] Pick one with Sam"],
  ["Review pull request for the pricing table", "Website relaunch", 0, null, "todo"],
  ["Book dentist appointment", "Health", 0, null, "todo"],
  ["Water the plants", "Home", 0, null, "todo", null, { frequency: "weekly", interval: 1 }],
  ["Finish chapter 4 of Designing Data-Intensive Applications", "Reading", -2, null, "todo"],
  ["30 minute run", "Health", 0, null, "todo", null, { frequency: "daily", interval: 1 }],
  ["Call the landlord about the leaking tap", "Home", 1, null, "todo"],
  ["Plan the analytics events", "Website relaunch", 2, 5, "todo"],
  ["Order a standing desk mat", "Home", 4, null, "todo"],
  ["Write notes on The Pragmatic Programmer", "Reading", 6, null, "todo"],
  ["Sort the photo backlog", null, null, null, "inbox"],
  ["Try the new ramen place", null, null, null, "inbox"],
];
const completedToday = ["Set up the staging domain", "Buy groceries", "Renew library card"];

async function freePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

export async function startDemo() {
  const server = path.join(appRoot, "dist", "server", "main.cjs");
  await fs.access(server).catch(() => {
    throw new Error("Run `npm run build` before starting the demo workspace.");
  });
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "todo-demo-"));
  const state = path.join(directory, "state");
  const port = await freePort();
  const origin = `http://localhost:${port}`;
  const child = spawn(process.execPath, [server], {
    cwd: appRoot,
    env: {
      ...process.env,
      VAULT_PATH: path.join(directory, "no-legacy-vault"),
      STATE_PATH: state,
      BACKUP_PATH: path.join(directory, "backups"),
      PORT: String(port),
      HOST: "127.0.0.1",
      PUBLIC_ORIGIN: origin,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const stop = async () => {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    }
    await fs.rm(directory, { recursive: true, force: true });
  };
  try {
    for (let attempt = 0; ; attempt++) {
      if (child.exitCode !== null) throw new Error("Todo stopped while starting: " + output);
      try {
        if ((await fetch(origin + "/readyz")).ok) break;
      } catch {}
      if (attempt > 150) throw new Error("Todo did not become ready: " + output);
      await delay(100);
    }
    const loginFile = path.join(state, "initial-login.txt");
    const password = (await fs.readFile(loginFile, "utf8")).match(/^Password: (.+)$/m)[1];
    const headers = { Origin: origin, "Content-Type": "application/json" };
    const login = await fetch(origin + "/api/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ username: "owner", password }),
    });
    if (!login.ok) throw new Error("Demo sign-in failed with status " + login.status);
    headers.Cookie = login.headers.get("set-cookie").split(";")[0];
    headers["X-Todo-CSRF"] = (await login.json()).csrf;
    const request = async (route, method = "GET", body, revision) => {
      const response = await fetch(origin + route, {
        method,
        headers: { ...headers, ...(revision ? { "If-Match": revision } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      if (!response.ok) throw new Error(`${method} ${route} failed: ${response.status} ${await response.text()}`);
      return response.json();
    };
    const projectIds = {};
    for (const title of projects)
      projectIds[title] = (await request("/api/projects", "POST", { requestId: randomUUID(), title })).id;
    for (const [title, project, scheduled, due, status, notes, repeat] of openTasks)
      await request("/api/tasks", "POST", {
        requestId: randomUUID(),
        title,
        status,
        projectId: project ? projectIds[project] : null,
        scheduled: scheduled === null ? null : day(scheduled),
        due: due === null ? null : day(due),
        ...(notes ? { notes } : {}),
        ...(repeat ? { repeat } : {}),
      });
    for (const title of completedToday) {
      const task = await request("/api/tasks", "POST", { requestId: randomUUID(), title, scheduled: day(0), status: "todo" });
      await request(`/api/tasks/${task.id}`, "PATCH", { status: "done" }, task.revision);
    }
    return { origin, loginFile, cookie: headers.Cookie, request, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const demo = await startDemo();
  console.log(`Demo workspace with invented tasks: ${demo.origin}`);
  console.log(`Sign in as owner with the password in: ${demo.loginFile}`);
  console.log("Press Ctrl+C to stop it and delete the workspace.");
  const finish = () => void demo.stop().then(() => process.exit(0));
  process.once("SIGINT", finish);
  process.once("SIGTERM", finish);
}
