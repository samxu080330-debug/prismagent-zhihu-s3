export const healthy = { status: 'ok', database: 'ready', providers: 'fake' } as const
export type Health = typeof healthy

export function isHealth(value: unknown): value is Health {
  const data = value as Partial<Health> | null
  return data?.status === 'ok' && data.database === 'ready' && data.providers === 'fake'
}
