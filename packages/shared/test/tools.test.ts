import { describe, expect, test } from 'vitest'
import { compile, type JsonSchema, type ValidationError } from '@earendil-works/pi-schema'
import { MODEL_TOOL_GROUPS, STRICT_TOOL_CONSTRAINTS } from '../src/index'
import {
  A1_SCHEMA,
  A2_SCHEMA,
  A3_SCHEMA,
  A4_SCHEMA,
  A5_SCHEMA,
  A6_SCHEMA,
  MODEL_TOOL_DEFINITIONS,
  MODEL_TOOL_VALIDATORS,
  TOOL_KINDS,
  validateToolOutput,
  type ToolKind,
} from '../src/schemas/tools'

/**
 * A1–A6 六份严格工具参数（04 §5.1–5.7）的验收，覆盖 AT02 第 3、5 项：
 * - 六份 schema 都能 compile，且与 04 §5.2–5.7 的 `parameters` 逐字一致（下面的规范锁 SPEC）；
 * - 每个 object 都闭合（`additionalProperties: false`），`required` 恰好覆盖全部 `properties`；
 * - 全文只用 04 §5.1 允许的关键字：没有 `$ref`/`$defs`/`oneOf`/`allOf`/`minLength`/`maxLength`/
 *   `minItems`/`maxItems`，也没有 `null` 类型与越界 `format`；
 * - 每份都有最小合法样本，带未知字段的样本在顶层和每一层嵌套 object 上都被拒绝；
 * - 工具名与 04 §5 一致，并与 `index.ts` 已锁的 `MODEL_TOOL_GROUPS` 同值。
 */

type JsonObject = { readonly [keyword: string]: unknown }
type SchemaPath = readonly (string | number)[]

const SCHEMAS = {
  A1: A1_SCHEMA,
  A2: A2_SCHEMA,
  A3: A3_SCHEMA,
  A4: A4_SCHEMA,
  A5: A5_SCHEMA,
  A6: A6_SCHEMA,
} as const satisfies Record<ToolKind, JsonSchema>

/** 校验器的统一签名：六份类型不同，遍历时只要 check / errors。 */
interface ToolValidator {
  readonly check: (value: unknown) => boolean
  readonly errors: (value: unknown) => readonly ValidationError[]
}

/** 与 `MODEL_TOOL_VALIDATORS` 同一批缓存实例，只是把类型统一以便按 kind 遍历。 */
const VALIDATORS: Record<ToolKind, ToolValidator> = MODEL_TOOL_VALIDATORS

const isJsonObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 递归遍历每一段子 schema（`properties` 的值、`items`、`anyOf`），不把属性名/枚举值当 schema。 */
function walkSchema(node: JsonSchema | undefined, visit: (node: JsonObject) => void): void {
  if (!isJsonObject(node)) return
  visit(node)
  if (isJsonObject(node.properties)) {
    for (const child of Object.values(node.properties)) walkSchema(child as JsonSchema, visit)
  }
  if (node.items !== undefined) walkSchema(node.items as JsonSchema, visit)
  if (Array.isArray(node.anyOf)) {
    for (const child of node.anyOf) walkSchema(child as JsonSchema, visit)
  }
}

/** 每一段 object 子 schema 的路径；数组取第 0 个元素（样本里数组至少有一个元素）。 */
function collectObjectPaths(
  node: JsonSchema,
  path: SchemaPath = [],
  out: SchemaPath[] = [],
): SchemaPath[] {
  if (!isJsonObject(node)) return out
  if (node.type === 'object') out.push(path)
  if (isJsonObject(node.properties)) {
    for (const [name, child] of Object.entries(node.properties)) {
      collectObjectPaths(child as JsonSchema, [...path, name], out)
    }
  }
  if (node.items !== undefined) collectObjectPaths(node.items as JsonSchema, [...path, 0], out)
  return out
}

/** 按 schema 生成一个合法值：数组带一个元素，object 带全部属性，枚举取第一个值。 */
function minimalValue(node: JsonSchema): unknown {
  if (!isJsonObject(node)) return undefined
  if (Array.isArray(node.enum)) return node.enum[0]
  switch (node.type) {
    case 'object': {
      const value: Record<string, unknown> = {}
      if (isJsonObject(node.properties)) {
        for (const [name, child] of Object.entries(node.properties)) {
          value[name] = minimalValue(child as JsonSchema)
        }
      }
      return value
    }
    case 'array':
      return [minimalValue(node.items as JsonSchema)]
    case 'string':
      return ''
    case 'integer':
      return typeof node.minimum === 'number' ? node.minimum : 0
    case 'boolean':
      return false
    default:
      return undefined
  }
}

function setProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  target[key] = value
}

/** 在 `path` 指向的 object 上塞一个未知字段；用 JSON 往返深拷贝，样本必须是纯 JSON 值。 */
function withUnknownField(value: unknown, path: SchemaPath, key = '__unexpected__'): unknown {
  const clone = JSON.parse(JSON.stringify(value)) as unknown
  let target = clone as Record<string, unknown>
  for (const step of path) target = target[String(step)] as Record<string, unknown>
  setProperty(target, key, true)
  return clone
}

/**
 * 每份 schema 的最小合法样本：每个字段都在，用 04 §5.1 的“没有值”写法（`""`、`[]`、枚举的 `none`
 * 之类）表示；数组各放一个元素，让条目形状也被校验到。
 */
const SAMPLE = {
  A1: {
    next_question: { title: '', slot: 'none', why: '', options: [], multi: false },
    utterance_kind: 'unrelated',
    slot_updates: [{ slot: 'topic', value: '', quote: '' }],
    claim: { text: '', quote: '' },
    understanding: 0,
    understanding_reason: '还需了解处境。', enough: false,
    route_candidates: [{ text: '' }],
    condition_candidates: [{ label: '', value_a: '', value_b: '', effects: [] }],
    search_queries: [''],
    correction: { condition_id: '', value: 0, quote: '' },
    pending_change: { from_reason_id: '', to_text: '', quote: '' },
  },
  A2: {
    items: [
      {
        material_id: '',
        claim_id: '',
        relation: 'undetermined',
        headline: '',
        supports: '',
        does_not_support: '',
        missing_conditions: [''],
        quote: '',
        object_scope: '',
      },
    ],
  },
  A3: {
    nodes: [
      {
        kind: 'route',
        depth: 'surface',
        layer_hint: 'none',
        text: '',
        quote: '',
        reason_id: '',
        depends_on_condition: { condition_id:'',effects:[],label: '', values: ['', ''] },
        material_ids: [''],
        basis_ids: [''],
        how_to_verify: '',
      },
    ],
  },
  A4: {
    reviews: [
      {
        candidate_id: '',
        verdict: 'keep',
        basis: '',
        impact: '',
        uncertainty: '',
        drop_reason: '',
      },
    ],
  },
  A5: {
    text: '',
    uncertainty: { basis: '', cannot_judge: '', how_to_verify: '' },
    cited_ids: [''],
    history_hint: false,
  },
  A6: {
    items: [{ diff_id: '', suggested_type: 'fact_changed', basis: '' }],
  },
} satisfies Record<ToolKind, unknown>

/** 04 §5.2–5.7 的 `name`（线上按这些名字注册并强制 `tool_choice`）。 */
const EXPECTED_TOOL_NAMES: Record<ToolKind, string> = {
  A1: 'a1_understand',
  A2: 'a2_material_check',
  A3: 'a3_strata_nodes',
  A4: 'a4_blind_review',
  A5: 'a5_explain',
  A6: 'a6_change_explain',
}

/** 04 §5.1 允许的关键字（含不影响校验的注解）；其余关键字一律视为越出规范。 */
const ALLOWED_KEYWORDS = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'anyOf',
  'pattern',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
  'title',
  'description',
  'examples',
  'default',
  'deprecated',
])

/**
 * 04 §5.2–5.7 六段 JSON 的 `parameters` 原文（逐字取自设计文档的 JSON 代码块，去掉外层的
 * `name` / `strict`），作为规范锁：与构建结果不一致，说明字段名、枚举值、数值范围或属性被改动。
 * 改 04 时必须同步这里；改这里也必须同步 04。
 */
const SPEC: Record<ToolKind, JsonObject> = {
  A1: {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "next_question",
      "utterance_kind",
      "slot_updates",
      "claim",
      "understanding",
      "understanding_reason",
      "enough",
      "route_candidates",
      "condition_candidates",
      "search_queries",
      "correction",
      "pending_change"
    ],
    "properties": {
      "next_question": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "title",
          "slot",
          "why",
          "options",
          "multi"
        ],
        "properties": {
          "title": {
            "type": "string"
          },
          "slot": {
            "type": "string",
            "enum": [
              "none",
              "topic",
              "routes",
              "lean",
              "reason",
              "limit",
              "deadline",
              "experience"
            ]
          },
          "why": {
            "type": "string"
          },
          "options": {
            "type": "array",
            "items": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "text",
                "alone"
              ],
              "properties": {
                "text": {
                  "type": "string"
                },
                "alone": {
                  "type": "boolean"
                }
              }
            }
          },
          "multi": {
            "type": "boolean"
          }
        }
      },
      "utterance_kind": {
        "type": "string",
        "enum": [
          "answer",
          "fact_correction",
          "preference_change",
          "keep_decision",
          "add_clue",
          "unrelated"
        ]
      },
      "slot_updates": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "slot",
            "value",
            "quote"
          ],
          "properties": {
            "slot": {
              "type": "string",
              "enum": [
                "topic",
                "routes",
                "lean",
                "reason",
                "limit",
                "deadline",
                "experience"
              ]
            },
            "value": {
              "type": "string"
            },
            "quote": {
              "type": "string"
            }
          }
        }
      },
      "claim": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "text",
          "quote"
        ],
        "properties": {
          "text": {
            "type": "string"
          },
          "quote": {
            "type": "string"
          }
        }
      },
      "understanding": {
        "type": "integer",
        "minimum": 0,
        "maximum": 100
      },
      "understanding_reason": {
        "type": "string"
      },
      "enough": {
        "type": "boolean"
      },
      "route_candidates": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "text"
          ],
          "properties": {
            "text": {
              "type": "string"
            }
          }
        }
      },
      "condition_candidates": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "label",
            "value_a",
            "value_b",
            "effects"
          ],
          "properties": {
            "label": {
              "type": "string"
            },
            "value_a": {
              "type": "string"
            },
            "value_b": {
              "type": "string"
            },
            "effects": {
              "type": "array",
              "items": {
                "type": "object",
                "additionalProperties": false,
                "required": ["route_index", "value_index", "effect", "note"],
                "properties": {
                  "route_index": {"type": "integer"},
                  "value_index": {"type": "integer"},
                  "effect": {"type": "string", "enum": ["favor", "against", "none"]},
                  "note": {"type": "string"}
                }
              }
            }
          }
        }
      },
      "search_queries": {
        "type": "array",
        "items": {
          "type": "string"
        }
      },
      "correction": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "condition_id",
          "value",
          "quote"
        ],
        "properties": {
          "condition_id": {
            "type": "string"
          },
          "value": {
            "type": "integer"
          },
          "quote": {
            "type": "string"
          }
        }
      },
      "pending_change": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "from_reason_id",
          "to_text",
          "quote"
        ],
        "properties": {
          "from_reason_id": {
            "type": "string"
          },
          "to_text": {
            "type": "string"
          },
          "quote": {
            "type": "string"
          }
        }
      }
    }
  },
  A2: {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "items"
    ],
    "properties": {
      "items": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "material_id",
            "claim_id",
            "relation",
            "headline",
            "supports",
            "does_not_support",
            "missing_conditions",
            "quote",
            "object_scope"
          ],
          "properties": {
            "material_id": {
              "type": "string"
            },
            "claim_id": {
              "type": "string"
            },
            "relation": {
              "type": "string",
              "enum": [
                "supports",
                "limits",
                "contradicts",
                "undetermined"
              ]
            },
            "headline": {
              "type": "string"
            },
            "supports": {
              "type": "string"
            },
            "does_not_support": {
              "type": "string"
            },
            "missing_conditions": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "quote": {
              "type": "string"
            },
            "object_scope": {
              "type": "string"
            }
          }
        }
      }
    }
  },
  A3: {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "nodes"
    ],
    "properties": {
      "nodes": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "depth",
            "layer_hint",
            "text",
            "quote",
            "reason_id",
            "depends_on_condition",
            "material_ids",
            "basis_ids",
            "how_to_verify"
          ],
          "properties": {
            "kind": {
              "type": "string",
              "enum": [
                "route",
                "cause",
                "blind",
                "trial"
              ]
            },
            "depth": {
              "type": "string",
              "enum": [
                "surface",
                "middle",
                "deep"
              ]
            },
            "layer_hint": {
              "type": "string",
              "enum": [
                "claim",
                "evidence",
                "assumption",
                "blindspot",
                "variable",
                "none"
              ]
            },
            "text": {
              "type": "string"
            },
            "quote": {
              "type": "string"
            },
            "reason_id": {
              "type": "string"
            },
            "depends_on_condition": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "condition_id",
                "label",
                "values",
                "effects"
              ],
              "properties": {
                "condition_id": {
                  "type": "string"
                },
                "label": {
                  "type": "string"
                },
                "values": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  }
                },
                "effects": {
                  "type": "array",
                  "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": [
                      "route_id",
                      "value_index",
                      "effect",
                      "note"
                    ],
                    "properties": {
                      "route_id": {
                        "type": "string"
                      },
                      "value_index": {
                        "type": "integer"
                      },
                      "effect": {
                        "type": "string",
                        "enum": [
                          "favor",
                          "against",
                          "none"
                        ]
                      },
                      "note": {
                        "type": "string"
                      }
                    }
                  }
                }
              }
            },
            "material_ids": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "basis_ids": {
              "type": "array",
              "items": {
                "type": "string"
              }
            },
            "how_to_verify": {
              "type": "string"
            }
          }
        }
      }
    }
  },
  A4: {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "reviews"
    ],
    "properties": {
      "reviews": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "candidate_id",
            "verdict",
            "basis",
            "impact",
            "uncertainty",
            "drop_reason"
          ],
          "properties": {
            "candidate_id": {
              "type": "string"
            },
            "verdict": {
              "type": "string",
              "enum": [
                "keep",
                "drop"
              ]
            },
            "basis": {
              "type": "string"
            },
            "impact": {
              "type": "string"
            },
            "uncertainty": {
              "type": "string"
            },
            "drop_reason": {
              "type": "string"
            }
          }
        }
      }
    }
  },
  A5: {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "text",
      "uncertainty",
      "cited_ids",
      "history_hint"
    ],
    "properties": {
      "text": {
        "type": "string"
      },
      "uncertainty": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "basis",
          "cannot_judge",
          "how_to_verify"
        ],
        "properties": {
          "basis": {
            "type": "string"
          },
          "cannot_judge": {
            "type": "string"
          },
          "how_to_verify": {
            "type": "string"
          }
        }
      },
      "cited_ids": {
        "type": "array",
        "items": {
          "type": "string"
        }
      },
      "history_hint": {
        "type": "boolean"
      }
    }
  },
  A6: {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "items"
    ],
    "properties": {
      "items": {
        "type": "array",
        "items": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "diff_id",
            "suggested_type",
            "basis"
          ],
          "properties": {
            "diff_id": {
              "type": "string"
            },
            "suggested_type": {
              "type": "string",
              "enum": [
                "fact_changed",
                "condition_changed",
                "preference_changed",
                "misunderstood"
              ]
            },
            "basis": {
              "type": "string"
            }
          }
        }
      }
    }
  },
}

describe('A1–A6 模型工具参数（04 §5.1–5.7）', () => {
  test('六份 schema 都能 compile，且与 04 §5.2–5.7 的 parameters 逐字一致', () => {
    for (const kind of TOOL_KINDS) {
      expect(() => compile(SCHEMAS[kind]), `${kind} 应能 compile`).not.toThrow()
      expect(SCHEMAS[kind], `${kind} 与 04 §5 的 JSON 不一致`).toEqual(SPEC[kind])
    }
  })

  test('每个 object 都闭合，required 恰好覆盖全部 properties', () => {
    for (const kind of TOOL_KINDS) {
      expect(collectObjectPaths(SCHEMAS[kind]).length, `${kind} 应含 object`).toBeGreaterThan(0)
      walkSchema(SCHEMAS[kind], (node) => {
        if (node.type !== 'object') return
        expect(node.additionalProperties, `${kind} 的 object 必须 additionalProperties: false`).toBe(
          false,
        )
        const properties = isJsonObject(node.properties) ? node.properties : {}
        const required = Array.isArray(node.required) ? node.required : []
        expect(required.length, `${kind} 的 object 必须有 required`).toBeGreaterThan(0)
        expect(new Set(required).size, `${kind} 的 required 不应重复`).toBe(required.length)
        expect([...required].sort()).toEqual(Object.keys(properties).sort())
      })
    }
  })

  test('只出现 04 §5.1 允许的关键字，没有禁用关键字、null 类型与越界 format', () => {
    const forbidden = new Set<string>(STRICT_TOOL_CONSTRAINTS.forbiddenKeywords)
    for (const kind of TOOL_KINDS) {
      walkSchema(SCHEMAS[kind], (node) => {
        for (const keyword of Object.keys(node)) {
          expect(forbidden.has(keyword), `${kind} 出现禁用关键字 ${keyword}`).toBe(false)
          expect(ALLOWED_KEYWORDS.has(keyword), `${kind} 出现 04 §5.1 之外的关键字 ${keyword}`).toBe(
            true,
          )
        }
        expect(node.type, `${kind} 不允许 null 类型`).not.toBe('null')
        if (node.format !== undefined) {
          const allowedFormats: readonly string[] = STRICT_TOOL_CONSTRAINTS.allowedFormats
          expect(
            typeof node.format === 'string' && allowedFormats.includes(node.format),
            `${kind} 的 format 不在允许清单内`,
          ).toBe(true)
        }
      })
    }
  })

  test('流式字段排在 properties 最前面（04 §5.1 末段）', () => {
    const firstProperty = (schema: JsonSchema): string => {
      const properties = isJsonObject(schema) ? schema.properties : undefined
      return isJsonObject(properties) ? (Object.keys(properties)[0] ?? '') : ''
    }
    expect(firstProperty(A1_SCHEMA)).toBe('next_question')
    expect(firstProperty(A3_SCHEMA)).toBe('nodes')
    expect(firstProperty(A5_SCHEMA)).toBe('text')

    const a1Properties = isJsonObject(A1_SCHEMA) ? A1_SCHEMA.properties : undefined
    const nextQuestion = isJsonObject(a1Properties) ? a1Properties.next_question : undefined
    expect(firstProperty(nextQuestion as JsonSchema)).toBe('title')
  })

  test('每份 schema 都有通过校验的最小合法样本', () => {
    for (const kind of TOOL_KINDS) {
      expect(VALIDATORS[kind].check(SAMPLE[kind]), `${kind} 的最小样本应通过`).toBe(true)
      expect(VALIDATORS[kind].errors(SAMPLE[kind]), `${kind} 的合法样本不应有错误`).toEqual([])
    }
  })

  test('枚举越界、数值越界与缺必填字段都被拒绝', () => {
    const invalidCases: { kind: ToolKind; label: string; value: unknown }[] = [
      {
        kind: 'A1',
        label: 'understanding 超过 100',
        value: { ...SAMPLE.A1, understanding: 101 },
      },
      {
        kind: 'A1',
        label: 'understanding 低于 0',
        value: { ...SAMPLE.A1, understanding: -1 },
      },
      {
        kind: 'A1',
        label: 'correction.value 不是整数',
        value: { ...SAMPLE.A1, correction: { ...SAMPLE.A1.correction, value: 1.5 } },
      },
      {
        kind: 'A1',
        label: 'utterance_kind 不在枚举里',
        value: { ...SAMPLE.A1, utterance_kind: 'chat' },
      },
      {
        kind: 'A1',
        label: 'understanding 不是整数',
        value: { ...SAMPLE.A1, understanding: '3' },
      },
      {
        kind: 'A2',
        label: 'relation 不在枚举里',
        value: { items: [{ ...SAMPLE.A2.items[0], relation: 'related' }] },
      },
      {
        kind: 'A3',
        label: 'depth 不在枚举里',
        value: { nodes: [{ ...SAMPLE.A3.nodes[0], depth: 'top' }] },
      },
      {
        kind: 'A4',
        label: 'verdict 不在枚举里',
        value: { reviews: [{ ...SAMPLE.A4.reviews[0], verdict: 'maybe' }] },
      },
      {
        kind: 'A6',
        label: 'suggested_type 不在枚举里',
        value: { items: [{ ...SAMPLE.A6.items[0], suggested_type: 'changed' }] },
      },
    ]
    for (const { kind, label, value } of invalidCases) {
      expect(VALIDATORS[kind].check(value), `${kind} 的 ${label} 应被拒绝`).toBe(false)
    }

    const { next_question: omitted, ...withoutNextQuestion } = SAMPLE.A1
    expect(omitted).toBeDefined()
    expect(VALIDATORS.A1.check(withoutNextQuestion), 'A1 缺 next_question 应被拒绝').toBe(false)
    expect(
      VALIDATORS.A5.check({
        uncertainty: SAMPLE.A5.uncertainty,
        cited_ids: [],
        history_hint: false,
      }),
      'A5 缺 text 应被拒绝',
    ).toBe(false)
  })

  test('带未知字段的样本被拒绝（顶层与每一层嵌套 object）', () => {
    for (const kind of TOOL_KINDS) {
      expect(
        VALIDATORS[kind].check(withUnknownField(SAMPLE[kind], [])),
        `${kind} 顶层未知字段应被拒绝`,
      ).toBe(false)

      const generated = minimalValue(SCHEMAS[kind])
      expect(VALIDATORS[kind].check(generated), `${kind} 生成的样本应通过`).toBe(true)
      for (const path of collectObjectPaths(SCHEMAS[kind])) {
        const where = path.length === 0 ? '(root)' : path.join('.')
        expect(VALIDATORS[kind].check(withUnknownField(generated, path)), `${kind} 的 ${where} 应拒绝未知字段`).toBe(
          false,
        )
      }
    }
  })

  test('工具名、strict 与参数与 04 §5 一致', () => {
    expect(Object.keys(MODEL_TOOL_DEFINITIONS)).toEqual([...TOOL_KINDS])
    expect(Object.keys(MODEL_TOOL_VALIDATORS)).toEqual([...TOOL_KINDS])
    expect([...TOOL_KINDS]).toEqual(Object.keys(MODEL_TOOL_GROUPS))
    for (const kind of TOOL_KINDS) {
      const definition = MODEL_TOOL_DEFINITIONS[kind]
      expect(definition.name, `${kind} 的工具名`).toBe(EXPECTED_TOOL_NAMES[kind])
      expect(definition.name, `${kind} 与 index.ts 已锁的工具名不一致`).toBe(
        MODEL_TOOL_GROUPS[kind].toolName,
      )
      expect(definition.strict, `${kind} 必须 strict: true`).toBe(true)
      expect(definition.parameters, `${kind} 的 parameters 应是同一份 schema`).toBe(SCHEMAS[kind])
    }
  })

  test('validateToolOutput 通过时带回原值，失败时给出 errors', () => {
    for (const kind of TOOL_KINDS) {
      const valid = validateToolOutput(kind, SAMPLE[kind])
      expect(valid.ok, `${kind} 合法样本应通过 validateToolOutput`).toBe(true)
      if (valid.ok) expect(valid.value).toEqual(SAMPLE[kind])

      const invalid = validateToolOutput(kind, withUnknownField(SAMPLE[kind], []))
      expect(invalid.ok, `${kind} 未知字段应被 validateToolOutput 拒绝`).toBe(false)
      if (!invalid.ok) {
        expect(invalid.errors.length).toBeGreaterThan(0)
        expect(
          invalid.errors.some((error) => error.keyword === 'additionalProperties'),
          `${kind} 的错误里应指出 additionalProperties`,
        ).toBe(true)
        expect(invalid.errors.every((error) => typeof error.path === 'string')).toBe(true)
      }
    }
  })

  test('schema 可 JSON 序列化（注册给模型时原样发送）', () => {
    for (const kind of TOOL_KINDS) {
      expect((SCHEMAS[kind] as JsonObject).type).toBe('object')
      expect(JSON.parse(JSON.stringify(SCHEMAS[kind]))).toEqual(SCHEMAS[kind])
    }
    const serialized = JSON.parse(JSON.stringify(MODEL_TOOL_DEFINITIONS)) as Record<
      string,
      { strict: boolean; name: string; parameters: JsonObject }
    >
    expect(Object.keys(serialized)).toEqual([...TOOL_KINDS])
    for (const kind of TOOL_KINDS) {
      expect(serialized[kind].name).toBe(EXPECTED_TOOL_NAMES[kind])
      expect(serialized[kind].strict).toBe(true)
      expect(serialized[kind].parameters).toEqual(SPEC[kind])
    }
  })
})
