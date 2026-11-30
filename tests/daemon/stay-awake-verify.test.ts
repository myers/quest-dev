import { describe, it, expect, vi, beforeEach } from 'vitest';

// Regression for the "Stay-awake: enabled over a headset with the properties
// still on" bug: turnOn() must read GET_PROPERTY back rather than trust
// SET_PROPERTY's return value or its own in-memory flag.
const setQuestProtections = vi.fn();
const getQuestProtections = vi.fn();

const getStayOnWhilePluggedIn = vi.fn();
const setStayOnWhilePluggedIn = vi.fn();

vi.mock('../../src/utils/quest-protections.js', () => ({
  setQuestProtections,
  getQuestProtections,
  getStayOnWhilePluggedIn,
  setStayOnWhilePluggedIn,
  buildSetPropertyArgs: () => [],
  formatQuestProtections: () => '',
}));
vi.mock('../../src/utils/exec.js', () => ({ execCommand: vi.fn() }));

const { StayAwakeManager, restoreIfStale } = await import('../../src/daemon/stay-awake-manager.js');
const { readRestoreMarker, writeRestoreMarker, restoreMarkerPath } = await import('../../src/utils/restore-marker.js');
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { afterEach } from 'vitest';

const allOff = { guardian: false, dialogs: false, autosleep: false, proximityClose: false };

describe('StayAwakeManager.turnOn', () => {
  beforeEach(() => {
    setQuestProtections.mockReset().mockResolvedValue(undefined);
    getQuestProtections.mockReset();
  });

  it('throws when GET_PROPERTY still reports protections on', async () => {
    getQuestProtections.mockResolvedValue({ ...allOff, guardian: true, dialogs: true });
    const m = new StayAwakeManager();
    await expect(m.turnOn('1234')).rejects.toThrow(/guardian, dialogs/);
    expect(m.isEnabled).toBe(false);
  });

  it('succeeds and marks itself enabled when GET_PROPERTY confirms', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager();
    await m.turnOn('1234');
    expect(m.isEnabled).toBe(true);
  });

  it('re-applies and re-verifies when already marked enabled', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager();
    await m.turnOn('1234');
    await m.turnOn('1234');
    expect(setQuestProtections).toHaveBeenCalledTimes(2);
    expect(getQuestProtections).toHaveBeenCalledTimes(2);
  });
});

const allOn = { guardian: true, dialogs: true, autosleep: true, proximityClose: true };

// Regression for "stay-awake --off reports success without restoring
// protections": turnOff() must read GET_PROPERTY back, must not early-return on
// its own stale flag, and must throw so /stay-awake/disable can report it.
describe('StayAwakeManager.turnOff', () => {
  beforeEach(() => {
    setQuestProtections.mockReset().mockResolvedValue(undefined);
    getQuestProtections.mockReset();
  });

  it('throws when GET_PROPERTY still reports protections off', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager();
    await m.turnOn('1234');
    getQuestProtections.mockResolvedValue({ ...allOn, autosleep: false, guardian: false });
    await expect(m.turnOff()).rejects.toThrow(/guardian, autosleep/);
  });

  it('succeeds and clears its flag when GET_PROPERTY confirms', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager();
    await m.turnOn('1234');
    getQuestProtections.mockResolvedValue(allOn);
    await m.turnOff();
    expect(m.isEnabled).toBe(false);
  });

  it('still talks to the device when its flag says already off', async () => {
    getQuestProtections.mockResolvedValue(allOn);
    const m = new StayAwakeManager();
    await m.turnOff('1234');
    expect(setQuestProtections).toHaveBeenCalledWith('1234', true);
  });

  it('reuses the PIN it enabled with when none is passed', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager();
    await m.turnOn('1111');
    expect(m.hasPin).toBe(true);
    getQuestProtections.mockResolvedValue(allOn);
    await m.turnOff();
    expect(setQuestProtections).toHaveBeenLastCalledWith('1111', true);
  });

  it('prefers an explicit PIN over the cached one', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager();
    await m.turnOn('1111');
    getQuestProtections.mockResolvedValue(allOn);
    await m.turnOff('2222');
    expect(setQuestProtections).toHaveBeenLastCalledWith('2222', true);
  });

  it('throws rather than no-oping when no PIN is known', async () => {
    const m = new StayAwakeManager();
    await expect(m.turnOff()).rejects.toThrow(/No PIN known/);
    expect(setQuestProtections).not.toHaveBeenCalled();
  });

  it('names the provider rejection when the restore did not take', async () => {
    // The 2026-09-08 device case: SET_PROPERTY answers Success=false and every
    // protection stays off. The error has to carry the provider's own reason.
    setQuestProtections.mockRejectedValue(new Error('SET_PROPERTY rejected: PIN verification failed'));
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager();
    await expect(m.turnOff('1234')).rejects.toThrow(/PIN verification failed/);
  });

  it('succeeds despite a provider rejection when the readback says protections are on', async () => {
    setQuestProtections.mockRejectedValue(new Error('SET_PROPERTY rejected: PIN verification failed'));
    getQuestProtections.mockResolvedValue(allOn);
    const m = new StayAwakeManager();
    await m.turnOff('1234');
    expect(m.isEnabled).toBe(false);
  });
});

// Restore marker: the record that survives an unclean exit (2026-11-29: a
// SIGKILLed daemon left a Quest in test mode and it drained to 0% on a charger).
describe('restore marker', () => {
  const SERIAL = '2G0YC1ZF7V0HP1';
  let dir: string;
  let saved: string | undefined;
  // A PID that has certainly exited.
  const deadPid = spawnSync('true').pid!;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qd-marker-'));
    saved = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = dir;
    setQuestProtections.mockReset().mockResolvedValue(undefined);
    getQuestProtections.mockReset();
    getStayOnWhilePluggedIn.mockReset().mockResolvedValue('0');
    setStayOnWhilePluggedIn.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = saved;
    rmSync(dir, { recursive: true, force: true });
  });

  it('turnOn leaves a marker that an unclean exit cannot clear', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    await new StayAwakeManager(SERIAL).turnOn('1234');
    // SIGKILL here: no cleanup code runs, the marker is all that's left.
    const marker = readRestoreMarker(SERIAL);
    expect(marker).toMatchObject({ serial: SERIAL, pid: process.pid, pin: '1234', stayOnWhilePluggedIn: '0' });
    expect(restoreMarkerPath(SERIAL).startsWith(join(dir, 'quest-dev'))).toBe(true);
  });

  it('keeps the original stay_on value across a re-apply', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager(SERIAL);
    await m.turnOn('1234');
    getStayOnWhilePluggedIn.mockResolvedValue('15');
    await m.turnOn('1234');
    expect(readRestoreMarker(SERIAL)?.stayOnWhilePluggedIn).toBe('0');
  });

  it('shutdown cleanup against a missing device keeps the marker', async () => {
    getQuestProtections.mockResolvedValue(allOff);
    const m = new StayAwakeManager(SERIAL);
    await m.turnOn('1234');
    setQuestProtections.mockRejectedValue(new Error('adb: device not found'));
    getQuestProtections.mockRejectedValue(new Error('adb: device not found'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await m.cleanup();
    spy.mockRestore();
    expect(readRestoreMarker(SERIAL)).not.toBeNull();
  });

  it('the next connection restores protections and stay_on, then deletes the marker', async () => {
    writeRestoreMarker({ serial: SERIAL, pid: deadPid, pin: '4321', stayOnWhilePluggedIn: '0', createdAt: 't' });
    getQuestProtections.mockResolvedValue(allOn);
    getStayOnWhilePluggedIn.mockResolvedValueOnce('15').mockResolvedValue('0');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await restoreIfStale(SERIAL)).toBe('restored');
    spy.mockRestore();
    expect(setQuestProtections).toHaveBeenCalledWith('4321', true);
    expect(setStayOnWhilePluggedIn).toHaveBeenCalledWith('0');
    expect(existsSync(restoreMarkerPath(SERIAL))).toBe(false);
  });

  it('a failed restore keeps the marker', async () => {
    writeRestoreMarker({ serial: SERIAL, pid: deadPid, pin: '4321', stayOnWhilePluggedIn: '0', createdAt: 't' });
    setQuestProtections.mockRejectedValue(new Error('SET_PROPERTY rejected: PIN verification failed'));
    getQuestProtections.mockResolvedValue(allOff);
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await restoreIfStale(SERIAL)).toBe('failed');
    spy.mockRestore();
    expect(readRestoreMarker(SERIAL)).not.toBeNull();
  });

  it('keeps the marker when stay_on does not read back', async () => {
    writeRestoreMarker({ serial: SERIAL, pid: deadPid, pin: '4321', stayOnWhilePluggedIn: '0', createdAt: 't' });
    getQuestProtections.mockResolvedValue(allOn);
    getStayOnWhilePluggedIn.mockResolvedValue('15');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await restoreIfStale(SERIAL)).toBe('failed');
    spy.mockRestore();
    expect(readRestoreMarker(SERIAL)).not.toBeNull();
  });

  it('leaves a marker alone while its owner lives', async () => {
    writeRestoreMarker({ serial: SERIAL, pid: process.pid, pin: '4321', stayOnWhilePluggedIn: '0', createdAt: 't' });
    expect(await restoreIfStale(SERIAL)).toBe('held');
    expect(setQuestProtections).not.toHaveBeenCalled();
  });
});
