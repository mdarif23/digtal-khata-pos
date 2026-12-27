import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, rename } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkBytes } from "./d04-transfer.mjs";

// A dedicated, disposable lab directory. Never open the register database here.
export function revisionStore(directory) {
  const db = new DatabaseSync(join(directory, "d05-revisions.sqlite"));
  try {
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS observed(
        platform TEXT PRIMARY KEY, revision INTEGER NOT NULL, build INTEGER NOT NULL,
        digest TEXT NOT NULL, bytes INTEGER NOT NULL, body TEXT NOT NULL
      ) STRICT`);
    const record = db.prepare(`INSERT INTO observed VALUES(?,?,?,?,?,?)
      ON CONFLICT(platform) DO UPDATE SET revision=excluded.revision, build=excluded.build,
        digest=excluded.digest, bytes=excluded.bytes, body=excluded.body
      WHERE observed.revision < excluded.revision AND (
        observed.build < excluded.build OR (observed.build = excluded.build AND
        observed.digest = excluded.digest AND observed.bytes = excluded.bytes))`);
    const read = db.prepare("SELECT body FROM observed WHERE platform=?");
    function requireLatest(platform, body) {
      if (read.get(platform)?.body !== body) throw Error("Stale or conflicting stored revision");
    }
    return {
      accept(platform, { revision, target, sha256, bytes, body }) {
        record.run(platform, revision, target, sha256, bytes, body);
        requireLatest(platform, body);
      },
      requireLatest,
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Incomplete attempts stay separate for inspection. Never execute the staged bytes.
export async function stageFixture(directory, fixture) {
  if (!(await lstat(directory)).isDirectory()) throw Error("Expected a lab directory");
  await checkBytes(fixture.file, fixture);
  const attempt = await mkdtemp(join(directory, "stage-"));
  const partial = join(attempt, "candidate.part");
  const complete = join(attempt, "verified.bin");
  await copyFile(fixture.file, partial, constants.COPYFILE_EXCL);
  await checkBytes(partial, fixture);
  await rename(partial, complete);
  await checkBytes(complete, fixture);
  return complete;
}
