import { describe, it, expect, vi } from 'vitest';

// 2026-11-28: a Quest 3 on host USB under load reported "charging" (USB
// powered, st=2) at -1.37 A and went flat with stay-awake on, because the
// low-battery exit only fired when "not charging".
const execCommandFull = vi.fn();
vi.mock('../src/utils/exec.js', () => ({ execCommandFull, execCommand: vi.fn() }));

const { getBatteryInfo } = await import('../src/utils/adb.js');
const { shouldExitOnLowBattery, trackUnpluggedDuration } = await import('../src/commands/stay-awake.js');

const dumpsys = (o: { usb?: boolean; ac?: boolean; status: number; level: number }) => ({
  code: 0, stderr: '',
  stdout: `Current Battery Service state:
  AC powered: ${o.ac ?? false}
  USB powered: ${o.usb ?? false}
  Wireless powered: false
  Max charging current: 500000
  status: ${o.status}
  health: 2
  level: ${o.level}
  scale: 100
`,
});

describe('low-battery exit', () => {
  it('fires for a plugged-in device at 9% that reports charging', async () => {
    execCommandFull.mockResolvedValue(dumpsys({ usb: true, status: 2, level: 9 }));
    const b = await getBatteryInfo();
    expect(b).toEqual({ level: 9, state: 'charging', plugged: true });
    expect(shouldExitOnLowBattery(b, 10)).toBe(true);
  });

  it('fires for a plugged-in device at 9% that is discharging', async () => {
    execCommandFull.mockResolvedValue(dumpsys({ usb: true, status: 3, level: 9 }));
    const b = await getBatteryInfo();
    expect(b).toEqual({ level: 9, state: 'not charging', plugged: true });
    expect(shouldExitOnLowBattery(b, 10)).toBe(true);
  });

  it('does not fire above the threshold', async () => {
    execCommandFull.mockResolvedValue(dumpsys({ ac: true, status: 2, level: 11 }));
    expect(shouldExitOnLowBattery(await getBatteryInfo(), 10)).toBe(false);
  });

  it('reads charging state from status:, plugged from the powered flags', async () => {
    // Quest 3 on a weak AC charger at its charge hold (2026-11-30): status 4.
    execCommandFull.mockResolvedValue(dumpsys({ ac: true, status: 4, level: 87 }));
    const b = await getBatteryInfo();
    expect(b).toEqual({ level: 87, state: 'not charging', plugged: true });
    // Draining on a charger is not "unplugged": the unplug timer stays at zero.
    expect(trackUnpluggedDuration(60000, b.plugged, 60000)).toBe(0);
  });
});
