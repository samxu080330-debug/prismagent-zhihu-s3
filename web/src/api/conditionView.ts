import type { FrozenVariable, OfflineCondition, OfflineReason, ScenarioGuide } from '@prism/shared/domain/types'
import { LAB_CONDITION_LIMIT } from '@prism/shared/domain/labConfig'

export type ConditionSuggestions = {conditionSuggestions?: OfflineCondition[]}

export function defaultLabConditionIds(matter: ConditionSuggestions & {
  conditions: OfflineCondition[]
}) {
  const requested = [...matter.conditions, ...(matter.conditionSuggestions ?? [])]
  const names = new Set<string>()
  const eligible = requested.filter(condition => {
    const name = condition.label.trim()
    const oldTopic = 'basedOnOldTopic' in condition && condition.basedOnOldTopic === true
    if (!name || oldTopic || condition.status === 'withdrawn' || names.has(name)) return false
    names.add(name)
    return true
  })
  const ids = eligible.map(condition => condition.id)
  return {eligible,ids:ids.slice(0, LAB_CONDITION_LIMIT), overflow:Math.max(0, ids.length - LAB_CONDITION_LIMIT)}
}

const affectsRoute = (condition: OfflineCondition, route: string) =>
  condition.effects?.some(cell => cell.route === route && cell.effect !== 'none') ?? false

export function routeConditionSuggestions(matter: ConditionSuggestions, route: string) {
  return (matter.conditionSuggestions ?? []).filter(condition => affectsRoute(condition, route))
}

export function routeLabVariables(matter: { conditions: OfflineCondition[]; reasons: OfflineReason[] },
  variables: FrozenVariable[], scenario: ScenarioGuide, route: string) {
  const linked = new Set(matter.reasons.filter(reason => reason.route === route)
    .flatMap(reason => reason.links.map(link => link.condition)))
  for (const outcome of scenario.results ?? []) if (outcome.route === route) linked.add(outcome.condition)
  for (const condition of matter.conditions) if (affectsRoute(condition, route)) linked.add(condition.id)
  return variables.filter(variable => linked.has(variable.id) || variable.rule?.routeIds.includes(route))
}

// Candidate cards share the ledger's wire shape, but only active conditions drive the lab.
export function presentLabConditions<T extends {conditions: OfflineCondition[]}>(
  matter: T | undefined,
): (T & ConditionSuggestions) | undefined {
  if (!matter) return matter
  const conditionSuggestions = matter.conditions.filter(c => c.status === 'candidate')
  return conditionSuggestions.length
    ? {...matter, conditions:matter.conditions.filter(c => c.status !== 'candidate'), conditionSuggestions}
    : matter
}
