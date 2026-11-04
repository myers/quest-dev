import { describe, it, expect, vi, beforeEach } from 'vitest';

// Restoring protections must hand proximity back to the sensor. Without
// `automation_disable`, Horizon OS keeps a ~21-day forced "not worn" lock and
// the headset shows black and sleeps after ~15 s on every power-on.
const execCommandFull = vi.fn();
const execFileSync = vi.fn();
vi.mock('../src/utils/exec.js', () => ({ execCommandFull }));
vi.mock('node:child_process', () => ({ execFileSync }));

const { setQuestProtections, restoreProtectionsSync, getQuestProtections } = await import('../src/utils/quest-protections.js');

const ok = { stdout: 'Bundle[{Success=true}]', stderr: '', code: 0 };
const sentAutomationDisable = (calls: unknown[][]) =>
  calls.some(([, args]) => (args as string[]).includes('com.oculus.vrpowermanager.automation_disable'));

describe('restoring protections releases forced proximity', () => {
  beforeEach(() => {
    execCommandFull.mockReset().mockResolvedValue(ok);
    execFileSync.mockReset().mockReturnValue('Bundle[{Success=true}]');
  });

  it('setQuestProtections(pin, true) sends automation_disable after SET_PROPERTY', async () => {
    await setQuestProtections('1234', true);
    expect(execCommandFull).toHaveBeenCalledTimes(2);
    expect(sentAutomationDisable(execCommandFull.mock.calls.slice(1))).toBe(true);
  });

  it('setQuestProtections(pin, false) does not', async () => {
    await setQuestProtections('1234', false);
    expect(sentAutomationDisable(execCommandFull.mock.calls)).toBe(false);
  });

  it('a rejected SET_PROPERTY skips automation_disable', async () => {
    execCommandFull.mockResolvedValueOnce({ ...ok, stdout: 'Bundle[{Message=PIN verification failed, Success=false}]' });
    await expect(setQuestProtections('1234', true)).rejects.toThrow(/PIN verification failed/);
    expect(sentAutomationDisable(execCommandFull.mock.calls)).toBe(false);
  });

  it('restoreProtectionsSync sends automation_disable too', () => {
    expect(restoreProtectionsSync('1234')).toBeNull();
    expect(sentAutomationDisable(execFileSync.mock.calls)).toBe(true);
  });
});

// GET_PROPERTY's set_proximity_close tracks the effective mount state, not the
// override: after a correct restore (virtual proximity DISABLED, sensor in
// charge) it reads true whenever the sensor sees a face or the headset is
// awake, so `stay-awake --off` failed with "still off: proximityClose"
// (Quest 3, 2026-11-04 10:52/10:57/10:58 ET). It also read false over the
// forced-FAR bug state. `dumpsys vrpowermanager` is the authority.
describe('getQuestProtections reads proximity from vrpowermanager', () => {
  const restoredBundle = 'Result: Bundle[{disable_guardian=false, set_proximity_close=true, disable_dialogs=false, disable_autosleep=false}]';
  const respond = (bundle: string, dumpsys: string) =>
    execCommandFull.mockReset().mockImplementation(async (_cmd: string, args: string[]) =>
      ({ stdout: args.includes('dumpsys') ? dumpsys : bundle, stderr: '', code: 0 }));

  it('DISABLED means the sensor is back, whatever GET_PROPERTY says', async () => {
    respond(restoredBundle, 'Virtual proximity state: DISABLED\nState: HEADSET_MOUNTED\n');
    expect((await getQuestProtections()).proximityClose).toBe(true);
  });

  it('FAR is the forced not-worn lock, not a restore', async () => {
    respond(restoredBundle.replace('set_proximity_close=true', 'set_proximity_close=false'), 'Virtual proximity state: FAR\n');
    expect((await getQuestProtections()).proximityClose).toBe(false);
  });

  it('CLOSE is stay-awake on', async () => {
    respond(restoredBundle, 'Virtual proximity state: CLOSE\n');
    expect((await getQuestProtections()).proximityClose).toBe(false);
  });

  it('falls back to GET_PROPERTY when dumpsys has no virtual proximity line', async () => {
    respond(restoredBundle, "Can't find service: vrpowermanager\n");
    expect((await getQuestProtections()).proximityClose).toBe(false);
  });
});
