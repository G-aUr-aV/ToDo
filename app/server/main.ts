import path from "node:path";
import { existsSync } from "node:fs";
import { Auth } from "./auth";
import { createServer } from "./app";
import { openWorkspace, runtimeConfig } from "./runtime";
import { dailyBackup } from "../migration/storage";
async function main() {
  let storage: Awaited<ReturnType<typeof openWorkspace>> | undefined;
  try {
    const { port, host, root, state, backups, publicOrigin } = runtimeConfig();
    storage = await openWorkspace(root, state);
    const opened = storage;
    const backup = { state: opened.state, backups, check: opened.check };
    const auth = new Auth(state);
    const loginFile = await auth.initialize();
    if (loginFile)
      console.log("Owner login created. Read it locally at: " + loginFile);
    const app = await createServer({
      vault: storage.workspace,
      auth,
      backups: backup,
      publicOrigin,
      clientDir: existsSync("dist/client")
        ? path.resolve("dist/client")
        : undefined,
    });
    await app.listen({ port, host });
    console.log("Todo is ready at " + publicOrigin);
    console.log("SQLite workspace: " + state);
    // Checks hourly so a day missed while Todo was stopped is caught up soon after start.
    const daily = () =>
      dailyBackup({ ...backup, day: opened.workspace.today() }).catch((error) =>
        console.error("Todo could not save the daily backup: " + (error as Error).message),
      );
    void daily();
    const backupTimer = setInterval(daily, 60 * 60_000);
    backupTimer.unref();
    let closing = false;
    const stop = async () => {
      if (closing) return;
      closing = true;
      clearInterval(backupTimer);
      await app.close();
      await auth.flush();
      await storage?.close();
      process.exit(0);
    };
    process.on("SIGTERM", () => void stop());
    process.on("SIGINT", () => void stop());
  } catch (error) {
    console.error("Todo could not start: " + (error as Error).message);
    await storage?.close();
    process.exit(1);
  }
}
void main();
