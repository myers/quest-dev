/**
 * Stay-awake manager for the daemon process.
 * Manages Quest protections lifecycle (turning them off so the headset stays
 * awake, and restoring them on cleanup).
 */

import {
  setQuestProtections,
  getQuestProtections,
  getStayOnWhilePluggedIn,
  setStayOnWhilePluggedIn,
  formatQuestProtections,
  type QuestProtections,
} from "../utils/quest-protections.js";
import { execCommand } from "../utils/exec.js";
import { adbArgs } from "../utils/adb.js";
import { tryLoadPin } from "../utils/config.js";
import {
  readRestoreMarker,
  writeRestoreMarker,
  removeRestoreMarker,
  isMarkerStale,
} from "../utils/restore-marker.js";

/** Apply protections, returning the provider's rejection message instead of throwing. */
async function trySetQuestProtections(pin: string, protectionsOn: boolean): Promise<string | null> {
  try {
    await setQuestProtections(pin, protectionsOn);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

export class StayAwakeManager {
  private active = false;
  private pin: string | undefined;

  /**
   * @param serial - device hardware serial. With one, turnOn() leaves a
   *                 restore marker and turnOff() clears it once verified.
   */
  constructor(private readonly serial?: string) {}

  /** Whether stay-awake is currently on */
  get isEnabled(): boolean {
    return this.active;
  }

  /** Whether a PIN is cached from an earlier turnOn()/turnOff() */
  get hasPin(): boolean {
    return this.pin !== undefined;
  }

  /**
   * Turn stay-awake on (turn Quest protections off).
   *
   * Always talks to the device and always reads GET_PROPERTY back. The
   * in-memory `active` flag is a cache of device state and goes stale
   * whenever anything else touches com.oculus.rc (another tool, a reboot,
   * the VR shell); trusting it is how `deploy` came to print
   * "Stay-awake: already enabled" over a headset with three of the four
   * properties off. Throws if the properties did not take.
   */
  async turnOn(pin: string): Promise<void> {
    this.pin = pin;
    // Record stay_on before Meta's API can touch it. An existing marker
    // (a re-apply, or a dead daemon's) already holds the original value.
    const prior = this.serial ? readRestoreMarker(this.serial) : null;
    const stayOn = prior ? prior.stayOnWhilePluggedIn : this.serial ? await getStayOnWhilePluggedIn() : null;
    // GET_PROPERTY is the authority, so a SET_PROPERTY rejection is only fatal
    // when the readback disagrees — re-applying to a headset already in test
    // mode stays idempotent (deploy leans on that) even if the provider
    // refused the call.
    const setError = await trySetQuestProtections(pin, false);
    const props = await getQuestProtections();
    const stillOn = (Object.keys(props) as (keyof QuestProtections)[]).filter((k) => props[k]);
    if (stillOn.length > 0) {
      this.active = false;
      throw new Error(
        setError
          ? `${setError}. Protections still on: ${stillOn.join(", ")}.`
          : `SET_PROPERTY reported success but GET_PROPERTY still reads these protections on: ` +
            `${stillOn.join(", ")}. Wrong PIN, or the com.oculus.rc provider rejected the call.`,
      );
    }
    this.active = true;
    if (this.serial) {
      writeRestoreMarker({
        serial: this.serial,
        pid: process.pid,
        pin,
        stayOnWhilePluggedIn: stayOn,
        createdAt: prior?.createdAt ?? new Date().toISOString(),
      });
    }
    // Wake screen
    try {
      await execCommand("adb", adbArgs("shell", "input", "keyevent", "KEYCODE_WAKEUP"));
    } catch {
      // Non-fatal
    }
    console.log("Stay-awake on — guardian, dialogs, autosleep, proximity off");
  }

  /**
   * Turn stay-awake off (restore Quest protections).
   *
   * The mirror of turnOn(): always talks to the device and always reads
   * GET_PROPERTY back. It used to early-return on its own `active` flag and
   * ignore SET_PROPERTY's result, so `stay-awake --off` printed success over a
   * headset that still had autosleep disabled — the battery-drain case cleanup
   * exists to prevent. Throws if the protections did not come back on.
   *
   * @param pin - PIN to use when the manager has none cached (a daemon that
   *              restarted while the device was left in test mode).
   */
  async turnOff(pin?: string): Promise<void> {
    const marker = this.serial ? readRestoreMarker(this.serial) : null;
    const usePin = pin ?? this.pin ?? marker?.pin;
    if (!usePin) {
      throw new Error(
        "No PIN known, cannot restore Quest protections. Pass --pin or save one " +
        "with `quest-dev config --pin`.",
      );
    }
    const setError = await trySetQuestProtections(usePin, true);
    const props = await getQuestProtections();
    const stillOff = (Object.keys(props) as (keyof QuestProtections)[]).filter((k) => !props[k]);
    if (stillOff.length > 0) {
      throw new Error(
        (setError ?? "SET_PROPERTY reported success but GET_PROPERTY disagrees") +
        `. These protections are still off: ${stillOff.join(", ")}. The headset is ` +
        `still in test mode and will not sleep.`,
      );
    }
    const want = marker?.stayOnWhilePluggedIn;
    if (want != null && (await getStayOnWhilePluggedIn()) !== want) {
      await setStayOnWhilePluggedIn(want);
      const got = await getStayOnWhilePluggedIn();
      if (got !== want) {
        throw new Error(`stay_on_while_plugged_in reads ${got}, expected ${want} after restore.`);
      }
    }
    // Only now, with every value read back, is the marker done.
    if (this.serial) removeRestoreMarker(this.serial);
    this.pin = usePin;
    this.active = false;
    console.log("Stay-awake off — guardian, dialogs, autosleep, proximity on");
  }

  /**
   * Restore on daemon shutdown, verified. A failure (device gone, PIN
   * rejected) is reported and leaves the restore marker for the next
   * connection to act on.
   */
  async cleanup(): Promise<void> {
    if (!this.active && !(this.serial && readRestoreMarker(this.serial))) return;
    try {
      await this.turnOff();
    } catch (error) {
      console.error(
        `Failed to restore Quest protections: ${(error as Error).message} The restore ` +
        `marker stays; the next quest-dev command on this device retries.`,
      );
    }
  }

  /** Get current protection status */
  async status(): Promise<QuestProtections> {
    return getQuestProtections();
  }

  /** Format status for display */
  formatStatus(props: QuestProtections): string {
    return formatQuestProtections(props);
  }
}

/**
 * Restore a headset left in test mode by a process that died without
 * restoring it: called whenever a command connects to `serial` (adb target
 * already set) and is not about to turn stay-awake on.
 */
export async function restoreIfStale(
  serial: string,
): Promise<"none" | "held" | "restored" | "failed"> {
  const marker = readRestoreMarker(serial);
  if (!marker) return "none";
  if (!isMarkerStale(marker)) return "held";
  console.error(
    `Quest ${serial} was left in test mode by PID ${marker.pid} (since ${marker.createdAt}); restoring...`,
  );
  try {
    await new StayAwakeManager(serial).turnOff(marker.pin ?? tryLoadPin() ?? undefined);
    return "restored";
  } catch (error) {
    console.error(`Restore failed, marker kept: ${(error as Error).message}`);
    return "failed";
  }
}
