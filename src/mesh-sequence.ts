/**
 * Durable sequence allocation for one Bluetooth Mesh sender.
 *
 * Reserve and fsync a range before returning any value. A restart skips the
 * entire prior reservation. The sender lock covers the process lifetime:
 * separate processes must not interleave older and newer reserved ranges.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";

export const MAX_MESH_SEQUENCE = 0xffffff;
const EXHAUSTED = MAX_MESH_SEQUENCE + 1;
const DEFAULT_BLOCK_SIZE = 256;
export const LEGACY_MIGRATION_FLOOR = 16_000_000;

interface Checkpoint {
  version: 1;
  networkId: string;
  sourceAddress: number;
  nextSequence: number; // exclusive end of all reservations already issued
}
export interface SequenceOptions {
  stateFile: string;
  networkId: string;
  sourceAddress: number;
  minimumNext?: number;
  blockSize?: number;
}

export function sequenceStatePath(networkId: string, sourceAddress: number): string {
  return path.join(os.homedir(), ".amaran-ble-control", "sequences",
    networkId + "-" + sourceAddress.toString(16).padStart(4, "0") + ".json");
}

export function minimumSequenceFromEnvironment(value = process.env.MESH_SEQ): number {
  if (value === undefined || value === "") return LEGACY_MIGRATION_FLOOR;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0 || n > MAX_MESH_SEQUENCE) {
    throw new Error("MESH_SEQ must be an integer from 0 to 16777215.");
  }
  // This override is a floor, not permission to rewind existing state.
  return Math.max(LEGACY_MIGRATION_FLOOR, n);
}

export class MeshSequenceStore {
  private readonly options: Required<SequenceOptions>;
  private readonly lockFile: string;
  private readonly markerFile: string;
  private readonly onExit = () => this.close();
  private nextValue = 0;
  private reservationEnd = 0;
  private closed = false;
  private lockFd: number | undefined;

  constructor(options: SequenceOptions) {
    this.options = { ...options, minimumNext: options.minimumNext ?? LEGACY_MIGRATION_FLOOR,
      blockSize: options.blockSize ?? DEFAULT_BLOCK_SIZE };
    const { minimumNext, blockSize, sourceAddress, networkId } = this.options;
    if (!Number.isSafeInteger(minimumNext) || minimumNext < 0 || minimumNext > MAX_MESH_SEQUENCE
      || !Number.isSafeInteger(blockSize) || blockSize < 1 || blockSize > EXHAUSTED
      || !Number.isSafeInteger(sourceAddress) || sourceAddress < 1 || sourceAddress > 0x7fff
      || !/^[a-f0-9]{64}$/.test(networkId)) {
      throw new Error("Invalid mesh sequence identity, floor, or block size.");
    }
    this.lockFile = options.stateFile + ".lock";
    this.markerFile = options.stateFile + ".initialized";
    const directory = path.resolve(path.dirname(options.stateFile));
    const firstCreated = fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (firstCreated) {
      // Persist each newly created directory's entry in its parent, too.
      const lastParent = path.dirname(firstCreated);
      for (let current = directory; ; current = path.dirname(current)) {
        syncDirectoryPath(current);
        if (current === lastParent) break;
      }
    }
    this.acquireLock();
    try {
      if (!fs.existsSync(options.stateFile)) {
        if (fs.existsSync(this.markerFile)) {
          throw new Error("Mesh sequence checkpoint is missing after initialization. Restore it; do not reset the counter.");
        }
        this.persist({ version: 1, networkId, sourceAddress, nextSequence: minimumNext });
      }
      this.readCheckpoint();
      // Keep a separate marker so accidental checkpoint deletion fails closed.
      if (!fs.existsSync(this.markerFile)) {
        const fd = fs.openSync(this.markerFile, "wx", 0o600);
        try { fs.writeFileSync(fd, "Do not delete or roll back the sequence checkpoint.\n"); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        this.syncDirectory();
      }
      process.once("exit", this.onExit);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  next(): number {
    if (this.closed) throw new Error("Mesh sequence sender is closed.");
    if (this.nextValue >= this.reservationEnd) {
      const previous = this.readCheckpoint();
      if (previous.nextSequence < this.reservationEnd) {
        throw new Error("Mesh sequence checkpoint moved backwards; refusing to reuse a reservation.");
      }
      const start = Math.max(previous.nextSequence, this.options.minimumNext);
      if (start > MAX_MESH_SEQUENCE) {
        throw new Error("Bluetooth Mesh sequence space is exhausted. Stop sending and perform a proper mesh IV Update or reprovisioning workflow; never wrap the counter.");
      }
      const end = Math.min(EXHAUSTED, start + this.options.blockSize);
      this.persist({ ...previous, nextSequence: end });
      // These assignments happen only after the durable reservation succeeds.
      this.nextValue = start;
      this.reservationEnd = end;
    }
    return this.nextValue++;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    process.removeListener("exit", this.onExit);
    if (this.lockFd !== undefined) {
      fs.closeSync(this.lockFd);
      this.lockFd = undefined;
    }
  }

  private acquireLock(): void {
    // Hold an OS-backed lock on a stable inode for the sender lifetime. The
    // helper inherits this descriptor's open-file description; the parent
    // retains it after the helper exits. The OS releases it if Node is killed.
    // Never unlink or replace the lock file.
    const fd = fs.openSync(this.lockFile, "a", 0o600);
    try {
      const command = process.platform === "darwin" ? "/usr/bin/lockf"
        : process.platform === "linux" ? "flock" : undefined;
      const args = process.platform === "darwin" ? ["-s", "-t", "0", "3"] : ["-n", "3"];
      if (!command) throw new Error("A supported OS file-lock helper is required for mesh sequence safety.");
      const result = spawnSync(command, args, {
        stdio: ["ignore", "ignore", "pipe", fd], timeout: 5000,
      });
      if (result.error || result.signal || result.status !== 0) {
        throw new Error("Another mesh sender is active, or its lock could not be acquired: " + this.lockFile);
      }
      this.lockFd = fd;
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  private readCheckpoint(): Checkpoint {
    const state = JSON.parse(fs.readFileSync(this.options.stateFile, "utf8")) as Checkpoint;
    if (state.version !== 1 || state.networkId !== this.options.networkId
      || state.sourceAddress !== this.options.sourceAddress
      || !Number.isSafeInteger(state.nextSequence) || state.nextSequence < 0 || state.nextSequence > EXHAUSTED) {
      throw new Error("Invalid or mismatched mesh sequence checkpoint; refusing to reset it.");
    }
    return state;
  }

  private persist(state: Checkpoint): void {
    const temp = this.options.stateFile + "." + process.pid + "." + randomBytes(6).toString("hex") + ".tmp";
    try {
      const fd = fs.openSync(temp, "wx", 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(state) + "\n"); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      fs.renameSync(temp, this.options.stateFile);
      this.syncDirectory();
    } finally {
      try { fs.unlinkSync(temp); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  private syncDirectory(): void {
    syncDirectoryPath(path.dirname(this.options.stateFile));
  }
}

function syncDirectoryPath(directory: string): void {
  const fd = fs.openSync(directory, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
