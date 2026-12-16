import type { Scope, Material, Transient } from '../src/types.ts'

export const scope: Scope = { owner: '许', matter: '假期', topic: 1, purpose: '核对日期', grant: 7 }
export function doc(id: string, text = '海滨馆可借阅游记。', attrs: Partial<Material> = {}): Material {
  return { kind: 'material', id, text, version: 1, recordedAt: 8, validFrom: 10, validTo: 20, ...attrs }
}
export function web(id: string, text?: string, attrs: Partial<Transient> = {}): Transient {
  return { ...doc(id, text), kind: 'web', ...attrs }
}
export function barrier() {
  let open = () => {}
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}
