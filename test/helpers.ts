import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Bus } from "../src/orchestrator/bus.ts";
import type { OfficeEvent } from "../src/shared/events.ts";

/** A real Bus that also records every event, for assertions. */
export function recordingBus(): { bus: Bus; events: OfficeEvent[] } {
  const bus = new Bus();
  const events: OfficeEvent[] = [];
  bus.onEvent((e) => events.push(e));
  return { bus, events };
}

export const nullBus = { emit() {}, onEvent: () => () => {} } as unknown as Bus;

export function tmpDir(name: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), `office-${name}-`));
}

export function exists(p: string): Promise<boolean> {
  return fs.access(p).then(
    () => true,
    () => false,
  );
}

export const tick = (ms = 60): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Fake workers call this before writing: Linux stamps mtime from a coarse clock that can lag
 *  Date.now() by a tick, so an instant write looks older than the task start and the gates skip it. */
export const pastClockTick = (): Promise<void> => tick(20);
/** Poll until `cond` holds (or `ms` pass): for async flows whose timing a slow CI changes. */
export async function until(cond: () => boolean, ms = 2000): Promise<void> {
  for (const end = Date.now() + ms; !cond() && Date.now() < end; ) await tick(20);
}
