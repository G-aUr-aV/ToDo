import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { AppError } from "../core/model";
import { addDays } from "../core/recurrence";
import { initializeSchema } from "../core/sqlite-schema";
import type { SqliteWorkspace } from "../core/sqlite-workspace";
import { hash } from "../core/notes";
import {
  acquire, databaseFile, digest, exists, inventory, legacyLock, newPath, ordinaryDirectory, ordinaryFile,
  privateStateFile, readJson, restorePending, separate, storageLock, syncDirectory, writeJson, type Entry,
} from "./files";
import { importLegacy, readResolutions, scanLegacy } from "./legacy";

const manifestFile = "manifest.json";
const stateName = "state";
type MigrationReport = Awaited<ReturnType<typeof scanLegacy>>["report"] & {
  dryRun: boolean;
  published: boolean;
  key: string;
  name: string;
  archive?: string;
  database?: string;
};

function validateDatabase(db: DatabaseSync) {
  const integrity = db.prepare("PRAGMA integrity_check").all();
  if (integrity.length !== 1 || integrity[0].integrity_check !== "ok" || db.prepare("PRAGMA foreign_key_check").all().length)
    throw new Error("The database failed SQLite integrity or foreign-key checks.");
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 1)
    throw new Error("This is not a supported Todo database.");
  for (const table of ["notes", "versions", "settings"])
    db.prepare(`SELECT * FROM ${table} LIMIT 0`).all();
  if (!db.prepare("SELECT value FROM settings WHERE key = 'vaultKey'").get()?.value)
    throw new Error("The database is missing its Todo workspace identity.");
}

async function validateFile(file: string) {
  const db = new DatabaseSync(await ordinaryFile(file), { readOnly: true });
  try {
    validateDatabase(db);
  } finally {
    db.close();
  }
}

async function copyDatabase(source: string, destination: string) {
  const db = new DatabaseSync(await ordinaryFile(source), { readOnly: true });
  try {
    validateDatabase(db);
    await backup(db, destination);
  } finally {
    db.close();
  }
  const copy = new DatabaseSync(destination);
  try {
    // A standalone file can be placed on a fresh volume without WAL sidecars.
    copy.exec("PRAGMA journal_mode = DELETE");
    validateDatabase(copy);
  } finally {
    copy.close();
  }
  await fs.chmod(destination, 0o600);
}

async function createArchive(directory: string, populate: () => Promise<void>) {
  await fs.mkdir(directory, { mode: 0o700 });
  try {
    await populate();
    await syncDirectory(directory);
    await syncDirectory(path.dirname(directory));
  } catch (error) {
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function fileContents(entries: Entry[]) {
  return entries.map(({ mtime: _mtime, ...content }) => content);
}

function verifyInventory(recorded: unknown, actual: Entry[]) {
  if (!Array.isArray(recorded) || !isDeepStrictEqual(fileContents(recorded), fileContents(actual))) {
    throw new Error("Archive contents do not match the manifest.");
  }
}

async function expectNoDatabase(state: string) {
  for (const file of [databaseFile, ...["wal", "shm", "journal"].map((suffix) => databaseFile + "-" + suffix), restorePending]) {
    if (await exists(path.join(state, file))) throw new Error(`Existing database or incomplete restore in ${state}. Keep it and use a fresh state directory.`);
  }
}

export async function migrate(options: {
  vault: string; state: string; archive?: string; dryRun: boolean;
  resolutions?: string; vaultKey?: string; vaultName?: string;
}): Promise<MigrationReport> {
  const vault = await ordinaryDirectory(options.vault);
  const state = await ordinaryDirectory(options.state);
  separate(vault, state);
  const identity = {
    key: options.vaultKey ?? hash(vault).slice(0, 16),
    name: options.vaultName ?? path.basename(vault),
  };
  const resolutions = await readResolutions(options.resolutions);
  const filterVault = (name: string) => name !== legacyLock;
  if (options.dryRun) {
    const result = await scanLegacy(vault, state,
      await inventory(vault, { filter: filterVault, allowLinks: true }),
      await inventory(state, { filter: privateStateFile }), resolutions);
    if (!result.report.unresolved.length) {
      const db = new DatabaseSync(":memory:");
      try {
        initializeSchema(db);
        importLegacy(db, result, identity.key, identity.name);
        validateDatabase(db);
      } finally {
        db.close();
      }
    }
    return { ...result.report, dryRun: true, published: false, ...identity };
  }

  if (!options.archive) throw new Error("Choose a new backup directory with --backup for a cutover.");
  const archive = await newPath(options.archive);
  separate(vault, archive);
  separate(state, archive);
  const vaultWriter = await acquire(vault, legacyLock);
  try {
    const stateWriter = await acquire(state, storageLock);
    try {
      await expectNoDatabase(state);
      const vaultSnapshot = path.join(archive, "vault");
      const stateSnapshot = path.join(archive, stateName);
      let result: Awaited<ReturnType<typeof scanLegacy>>;
      await createArchive(archive, async () => {
        await fs.mkdir(vaultSnapshot, { mode: 0o700 });
        await fs.mkdir(stateSnapshot, { mode: 0o700 });
        const vaultEntries = await inventory(vault, { filter: filterVault, allowLinks: true, copyTo: vaultSnapshot });
        const stateEntries = await inventory(state, { filter: privateStateFile, copyTo: stateSnapshot });

        // Verify the frozen sources still match the copies. Parsing uses the copies,
        // with the original mtimes for absent note timestamps and history dates.
        if (!isDeepStrictEqual(vaultEntries, await inventory(vault, { filter: filterVault, allowLinks: true })) ||
            !isDeepStrictEqual(stateEntries, await inventory(state, { filter: privateStateFile }))) {
          throw new Error("A source changed during backup. Pause all writers and retry.");
        }
        result = await scanLegacy(vaultSnapshot, stateSnapshot, vaultEntries, stateEntries, resolutions);
        await writeJson(path.join(archive, "migration-report.json"), result.report);
        await writeJson(path.join(archive, manifestFile), {
          version: 1, kind: "todo-legacy", workspace: identity, vault: vaultEntries, state: stateEntries,
        });
      });
      const report = { ...result!.report, dryRun: false, published: false, ...identity, archive };
      if (result!.report.unresolved.length) return report;

      const staging = await fs.mkdtemp(path.join(state, ".todo-import-"));
      try {
        const candidate = path.join(staging, databaseFile);
        const db = new DatabaseSync(candidate);
        try {
          initializeSchema(db);
          importLegacy(db, result!, identity.key, identity.name);
          validateDatabase(db);
        } finally {
          db.close();
        }
        await fs.chmod(candidate, 0o600);
        vaultWriter.check();
        stateWriter.check();
        if (!isDeepStrictEqual(fileContents(await inventory(vault, { filter: filterVault, allowLinks: true })),
          fileContents(await inventory(vaultSnapshot, { allowLinks: true }))) ||
            !isDeepStrictEqual(fileContents(await inventory(state, { filter: privateStateFile })),
              fileContents(await inventory(stateSnapshot)))) {
          throw new Error("A source changed after backup. Pause all writers and retry with a fresh archive.");
        }
        await expectNoDatabase(state);
        await fs.rename(candidate, path.join(state, databaseFile));
        await syncDirectory(state);
      } finally {
        await fs.rm(staging, { recursive: true, force: true });
      }
      return { ...report, published: true, database: path.join(state, databaseFile) };
    } finally {
      await stateWriter.release();
    }
  } finally {
    await vaultWriter.release();
  }
}

async function writeBackup(state: string, archive: string, check: () => void) {
  await createArchive(archive, async () => {
    const targetDb = path.join(archive, databaseFile);
    const targetState = path.join(archive, stateName);
    await fs.mkdir(targetState, { mode: 0o700 });
    await copyDatabase(path.join(state, databaseFile), targetDb);
    const entries = await inventory(state, { filter: privateStateFile, copyTo: targetState });
    if (!isDeepStrictEqual(entries, await inventory(state, { filter: privateStateFile })))
      throw new Error("Sign-in files changed during the backup. Try again.");
    check();
    await writeJson(path.join(archive, manifestFile), {
      version: 1, kind: "todo-sqlite", database: await digest(targetDb), state: entries,
    });
  });
}

export async function backupStorage(options: { state: string; archive: string }) {
  const state = await ordinaryDirectory(options.state);
  const archive = await newPath(options.archive);
  separate(state, archive);
  const writer = await acquire(state, storageLock);
  try {
    if (await exists(path.join(state, restorePending))) throw new Error("This state has an incomplete restore.");
    await writeBackup(state, archive, writer.check);
    return { archive };
  } finally {
    await writer.release();
  }
}

// Automatic backups live in their own folder as todo-<day>, plus todo-<day>-before-restore-<time>.
const backupName = /^todo-(\d{4}-\d{2}-\d{2})(-before-restore-\d{6})?$/;
const keepDaily = 7;
export type BackupInfo = { name: string; day: string; beforeRestore: boolean; createdAt: string; size: number };

export async function listBackups(directory: string): Promise<BackupInfo[]> {
  let names: string[];
  try {
    names = await fs.readdir(await ordinaryDirectory(directory));
  } catch {
    throw new AppError(503, "BACKUPS_UNAVAILABLE", "Todo cannot open its backup folder. Check BACKUP_PATH and its permissions.");
  }
  const found: BackupInfo[] = [];
  for (const name of names) {
    const match = backupName.exec(name);
    if (!match) continue;
    const manifest = await readJson(path.join(directory, name, manifestFile)).catch(() => null) as Record<string, unknown> | null;
    if (manifest?.version !== 1 || manifest.kind !== "todo-sqlite") continue;
    const { size, mtime } = await fs.stat(path.join(directory, name, databaseFile));
    found.push({ name, day: match[1], beforeRestore: !!match[2], createdAt: mtime.toISOString(), size });
  }
  return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Keeps the 7 newest daily backups, so a long downtime never leaves only one.
export async function pruneBackups(directory: string, today: string) {
  const backups = await listBackups(directory);
  const cutoff = addDays(today, -7);
  const expired = [
    ...backups.filter((backup) => !backup.beforeRestore).sort((a, b) => b.day.localeCompare(a.day)).slice(keepDaily),
    ...backups.filter((backup) => backup.beforeRestore && backup.day < cutoff),
  ];
  for (const { name } of expired) await fs.rm(path.join(directory, name), { recursive: true });
  return expired.map(({ name }) => name);
}

// The running server holds the storage lock, so it passes its lease check instead.
export async function dailyBackup(options: { state: string; backups: string; day: string; check: () => void }) {
  await fs.mkdir(options.backups, { recursive: true, mode: 0o700 });
  const archive = path.join(await ordinaryDirectory(options.backups), `todo-${options.day}`);
  const created = !(await exists(archive));
  if (created) await writeBackup(options.state, archive, options.check);
  return { created: created ? path.basename(archive) : null, removed: await pruneBackups(options.backups, options.day) };
}

export async function restoreBackup(options: {
  workspace: SqliteWorkspace; state: string; backups: string; name: string; day: string; check: () => void;
}) {
  const missingBackup = new AppError(404, "BACKUP_MISSING", "This backup is no longer available.");
  if (!backupName.test(options.name)) throw missingBackup;
  const archive = path.join(await ordinaryDirectory(options.backups), options.name);
  const manifest = await readJson(path.join(archive, manifestFile)).catch(() => null) as Record<string, unknown> | null;
  if (manifest?.version !== 1 || manifest.kind !== "todo-sqlite") throw missingBackup;
  const file = await ordinaryFile(path.join(archive, databaseFile));
  if (manifest.database !== await digest(file))
    throw new AppError(422, "BACKUP_INVALID", "This backup does not match its manifest. Nothing was restored.");
  await validateFile(file);
  const time = new Date().toISOString().slice(11, 19).replaceAll(":", "");
  const safety = path.join(path.dirname(archive), `todo-${options.day}-before-restore-${time}`);
  await writeBackup(options.state, safety, options.check);
  options.workspace.restoreFrom(file);
  return { restored: options.name, safety: path.basename(safety) };
}

export async function restoreStorage(options: { state: string; archive?: string; database?: string; authState?: string }) {
  let sourceDb: string;
  let sourceState: string | undefined;
  let expectedState: unknown;
  const target = await newPath(options.state);
  if (options.archive) {
    const archive = await ordinaryDirectory(options.archive);
    separate(archive, target);
    const manifest = await readJson(path.join(archive, manifestFile)) as Record<string, unknown> | null;
    if (manifest?.version !== 1 || manifest.kind !== "todo-sqlite")
      throw new Error("Choose a complete SQLite backup directory for --backup.");
    sourceDb = await ordinaryFile(path.join(archive, databaseFile));
    if (manifest.database !== await digest(sourceDb)) throw new Error("Archive database does not match the manifest.");
    expectedState = manifest.state;
    sourceState = await ordinaryDirectory(path.join(archive, stateName));
  } else if (options.database) {
    sourceDb = await ordinaryFile(options.database);
    separate(sourceDb, target);
    if (options.authState) {
      sourceState = await ordinaryDirectory(options.authState);
      separate(sourceState, target);
    }
  } else {
    throw new Error("Choose a backup directory or a database download.");
  }
  await validateFile(sourceDb);
  if (!(await exists(target))) await fs.mkdir(target, { mode: 0o700 });
  const state = await ordinaryDirectory(target);
  const sourceWriter = !options.archive && sourceState ? await acquire(sourceState, storageLock) : undefined;
  try {
    if (sourceState && await exists(path.join(sourceState, restorePending))) throw new Error("The authentication source has an incomplete restore.");
    const writer = await acquire(state, storageLock);
    try {
      if ((await fs.readdir(state)).some((name) => name !== storageLock))
        throw new Error("Restore needs a new or empty state directory. Existing data was kept.");
      const staged = path.join(state, restorePending);
      await fs.mkdir(staged, { mode: 0o700 });
      const moved: string[] = [];
      try {
        const candidate = path.join(staged, databaseFile);
        await copyDatabase(sourceDb, candidate);
        if (sourceState) {
          const entries = await inventory(sourceState, { filter: options.archive ? undefined : privateStateFile, copyTo: staged });
          if (options.archive) {
            verifyInventory(expectedState, entries);
            if (entries.some(({ path: name }) => !privateStateFile(name.split("/")[0])))
              throw new Error("The archive contains reserved state paths.");
          } else if (!isDeepStrictEqual(entries, await inventory(sourceState, { filter: privateStateFile }))) {
            throw new Error("Private state changed during restore.");
          }
        }
        sourceWriter?.check();
        writer.check();
        // Publish credentials before the validated database. The server refuses
        // to start with a pending restore marker if the process is interrupted.
        for (const name of (await fs.readdir(staged)).filter((name) => name !== databaseFile).concat(databaseFile)) {
          await fs.rename(path.join(staged, name), path.join(state, name));
          moved.push(name);
        }
      } catch (error) {
        for (const name of moved.reverse()) await fs.rename(path.join(state, name), path.join(staged, name));
        await fs.rm(staged, { recursive: true, force: true });
        throw error;
      }
      await syncDirectory(state);
      await fs.rmdir(staged);
      await syncDirectory(state);
      return { database: path.join(state, databaseFile), restoredOwner: await exists(path.join(state, "owner.json")) };
    } finally {
      await writer.release();
    }
  } finally {
    await sourceWriter?.release();
  }
}
