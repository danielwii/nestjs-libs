import { mock } from 'bun:test';

import type { ISysAppSettingClient, ISysAppSettingRecord } from './configure';

// Explicit generics below: without them `mock()` leaves the fake's arguments typed as `any`.
type Port = ISysAppSettingClient['sysAppSetting'];

export function row(
  key: string,
  value: string | null,
  patch: Partial<ISysAppSettingRecord> = {},
): ISysAppSettingRecord {
  return { key, scope: 'sample-app', value, defaultValue: null, format: 'number', createdBy: 'sample-app', ...patch };
}

/** Stateful port fixture: assertions observe rows and published config, not the coordinator's private plan. */
export function store(initial: ISysAppSettingRecord[] = []) {
  const rows = structuredClone(initial);
  const writes: string[] = [];
  const client: ISysAppSettingClient = {
    sysAppSetting: {
      findMany: mock<Port['findMany']>(async (args) =>
        structuredClone(rows.filter((r) => !args?.where?.scope || args.where.scope.in.includes(r.scope))),
      ),
      updateMany: mock<Port['updateMany']>(async ({ where, data }) => {
        writes.push('updateMany');
        const matched = rows.filter(
          (r) =>
            where.key.in.includes(r.key) &&
            (where.scope === undefined || r.scope === where.scope) &&
            (where.createdBy === undefined || r.createdBy === where.createdBy),
        );
        for (const record of matched) Object.assign(record, data);
        return { count: matched.length };
      }),
      createMany: mock<Port['createMany']>(async ({ data, skipDuplicates }) => {
        writes.push('createMany');
        let count = 0;
        for (const item of data) {
          if (rows.some((r) => r.scope === item.scope && r.key === item.key)) {
            if (skipDuplicates) continue;
            throw new Error('Duplicate setting');
          }
          rows.push({ ...item, value: null });
          count++;
        }
        return { count };
      }),
      findUnique: mock<Port['findUnique']>(async ({ where }) =>
        structuredClone(rows.find((r) => r.scope === where.scope_key.scope && r.key === where.scope_key.key) ?? null),
      ),
      create: mock<Port['create']>(async ({ data }) => {
        writes.push('create');
        if (rows.some((r) => r.scope === data.scope && r.key === data.key)) throw new Error('Duplicate setting');
        const record = { ...data };
        rows.push(record);
        return structuredClone(record);
      }),
      update: mock<Port['update']>(async ({ where, data }) => {
        writes.push('update');
        const record = rows.find(
          (r) =>
            r.scope === where.scope_key.scope &&
            r.key === where.scope_key.key &&
            (where.createdBy === undefined || r.createdBy === where.createdBy),
        );
        if (!record) throw new Error('Setting not found');
        Object.assign(record, data);
        return structuredClone(record);
      }),
    },
  };
  return { rows, writes, client };
}
