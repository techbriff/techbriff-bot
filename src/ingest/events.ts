import type { AppType } from '../tenants/repo.js';

export const EVENT_TYPES: Record<AppType, readonly string[]> = {
  nham: ['order.confirmed', 'order.dispatched', 'order.delivered'],
  habitae: ['delivery.scheduled', 'delivery.arriving', 'delivery.completed'],
  vision: ['camera.alert', 'camera.offline'],
};
