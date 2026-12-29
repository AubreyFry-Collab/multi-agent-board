// The zone's Cursor agents: which one belongs to each project. The poller reads the file while it runs,
// so the file is only ever replaced as a whole.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);

// The lock belongs to the open descriptor, so it's held until this program closes it or ends.
export function flock(args, fd = "ignore") {
  return spawnSync("flock", args, {
    stdio: ["ignore", "ignore", "ignore", fd], env: { PATH: process.env.PATH },
  }).status === 0;
}

export function readCursorRecords(file) {
  let records = {};
  try {
    records = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (!isObject(records)) throw new Error("invalid_cursor_records");
  return records;
}

// Change one project's entry and keep all others. "change" gets the entry and returns the new one, or
// undefined to remove it.
export function changeCursorRecord(file, project, change) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // A crash may leave a temporary file behind. Each change owns a fresh one.
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  let lock;
  try {
    // Serialize changes on the directory because each rename changes the
    // record's inode. Closing the descriptor or crashing releases the lock.
    lock = openSync(dirname(file), "r");
    if (!flock(["--exclusive", "--timeout", "30", "3"], lock)) throw new Error("cursor_records_locked");
    const records = readCursorRecords(file);
    const seats = Object.hasOwn(records, project) ? records[project] : {};
    if (!isObject(seats)) throw new Error("invalid_cursor_records");
    records[project] = change(seats);
    writeFileSync(fd, JSON.stringify(records) + "\n");
    renameSync(temp, file);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  } finally {
    if (lock !== undefined) closeSync(lock);
    closeSync(fd);
  }
}
