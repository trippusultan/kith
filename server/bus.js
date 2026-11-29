import { EventEmitter } from 'node:events';

// One event name, 'dispatch': { t, d, guild_id? , user_ids? } (see CONTRACT.md).
export function createBus() {
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  return bus;
}
