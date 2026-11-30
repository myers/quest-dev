/**
 * Per-serial restore marker: "this headset's Quest protections are off and
 * must be restored". Written after a verified turnOn(), deleted only after a
 * verified turnOff().
 *
 * Meta's Scriptable Testing properties survive a reboot, so a daemon that dies
 * uncleanly (SIGKILL, adb gone at shutdown) leaves the headset in test mode
 * with nothing else on disk saying so. On 2026-11-29 that drained a Quest 3
 * from 100% to 0% on a wall charger. The marker is that record: any later
 * connection whose owner process is dead restores from it.
 *
 * Lives under $XDG_STATE_HOME (not the runtime dir) so it survives a host
 * reboot too. It holds the PIN, so it is written 0600.
 */
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'fs';
import { join } from 'path';
import { stateDir, sanitizeSerial } from './paths.js';

export interface RestoreMarker {
  serial: string;
  /** Process that turned protections off; while it lives, the marker is its. */
  pid: number;
  pin: string;
  /** `settings get global stay_on_while_plugged_in` before the first turnOn. */
  stayOnWhilePluggedIn: string | null;
  createdAt: string;
}

export function restoreMarkerPath(serial: string): string {
  return join(stateDir(), `restore-${sanitizeSerial(serial)}.json`);
}

export function readRestoreMarker(serial: string): RestoreMarker | null {
  try {
    return JSON.parse(readFileSync(restoreMarkerPath(serial), 'utf-8')) as RestoreMarker;
  } catch {
    return null;
  }
}

export function writeRestoreMarker(marker: RestoreMarker): void {
  mkdirSync(stateDir(), { recursive: true });
  writeFileSync(restoreMarkerPath(marker.serial), JSON.stringify(marker, null, 2) + '\n', { mode: 0o600 });
}

export function removeRestoreMarker(serial: string): void {
  try { unlinkSync(restoreMarkerPath(serial)); } catch { /* already gone */ }
}

/** True when the process that wrote the marker is gone. */
export function isMarkerStale(marker: RestoreMarker): boolean {
  // ponytail: PID liveness only; a reused PID reads as live until it exits.
  try {
    process.kill(marker.pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'EPERM';
  }
}

/** One-line description for `stay-awake --status` and `device info`. */
export function describeRestoreMarker(serial: string): string {
  const marker = readRestoreMarker(serial);
  if (!marker) return 'none';
  const owner = isMarkerStale(marker) ? `owner PID ${marker.pid} gone, restore pending` : `held by PID ${marker.pid}`;
  return `${restoreMarkerPath(serial)} (${owner}, since ${marker.createdAt})`;
}
