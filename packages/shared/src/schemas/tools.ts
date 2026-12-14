// A1–A6 六份模型工具参数（DeepSeek Beta 严格工具调用）。依据 `docx/design/04.API接口设计.md`
// §5.2–5.7 的六个 JSON，约束见 §5.1；字段名与 01 §4.2 的表一致，用 snake_case。
//
// 为什么一处 `opt()` 都不用：严格工具要求每个 object 的**全部属性都列入 `required`**，且
// `additionalProperties: false`（04 §5.1）。pi-schema 的 `obj()` 默认就是这个形状，而 `opt()`
// 会把属性移出 `required`，所以这里全部用 `obj()`。
//
// “没有值”按 04 §5.1 用空字符串 `""`、空数组 `[]` 或枚举里的 `none` 表示，不用 `null`
// （故也不用 `nul()` / `nullable()` / `lit()`：`const` 不在 §5.1 的支持清单里，等价值用 `enum`）。
// 长度、条数、引用是否逐字存在、编号是否有效、字段之间的依赖关系都由程序在业务
// 校验里检查（API-15），因此不写 `minLength` / `maxLength` / `minItems` / `maxItems`。
//
// 流式字段按 04 §5.1 末段放在 `properties` 的最前面：A1 的 `next_question.title`、A3 的每个
// `nodes[]` 元素、A5 的 `text`。改动这里必须同步 04 与 `test/tools.test.ts` 里的规范锁。

import {
  arr,
  bool,
  compile,
  int,
  obj,
  str,
  unsafe,
  type JsonSchema,
  type ParseResult,
  type Schema,
  type Static,
  type Validator,
} from '@earendil-works/pi-schema'

/** 04 §5.2 的追问槽位：`next_question.slot` 比 `slot_updates[].slot` 多一个 `none`（不再追问）。 */
const QUESTION_SLOTS = [
  'none',
  'topic',
  'routes',
  'lean',
  'reason',
  'limit',
  'deadline',
  'experience',
] as const

/** 04 §5.2 的 `slot_updates[].slot`：只有七个可更新的槽位，没有 `none`。 */
const SLOTS = ['topic', 'routes', 'lean', 'reason', 'limit', 'deadline', 'experience'] as const

/**
 * 04 §5.2–5.7 的枚举都写成 `{ "type": "string", "enum": [...] }`，而 pi-schema 的 `oneOf()`
 * 只生成 `{ enum: [...] }`（没有 `"type": "string"`）。严格工具的 parameters 要与 04 原文一致
 * （05 本地复核：makeStrictJsonSchema 的结果与 §5.2–5.7 的输入一致），所以这里用 `unsafe` 补上
 * `type`；取值类型仍由传入的枚举值推出，不用手写联合类型。
 */
function stringEnum<const V extends readonly string[]>(values: V): Schema<V[number]> {
  return unsafe<V[number]>({ type: 'string', enum: values })
}

// ---------------------------------------------------------------------------
// A1 理解与追问（04 §5.2；ask_next / start_candidates / classify_fact 共用）
// ---------------------------------------------------------------------------

/**
 * A1 参数。三种用途共用一个 Schema，不需要的字段返回空值：
 * `next_question.slot = 'none'` 表示不再追问，`claim.text = ''` 表示没有新主张，
 * 各候选数组为空表示没有候选，`correction` / `pending_change` 的编号为空串表示没有。
 */
export const A1_SCHEMA = obj({
  // 流式字段放在最前：next_question.title 边生成边推送（04 §5.1 末段）。
  next_question: obj({
    title: str(),
    slot: stringEnum(QUESTION_SLOTS),
    why: str(),
    options: arr(obj({ text: str(), alone: bool() })),
    multi: bool(),
  }),
  utterance_kind: stringEnum([
    'answer',
    'fact_correction',
    'preference_change',
    'keep_decision',
    'add_clue',
    'unrelated',
  ]),
  slot_updates: arr(obj({ slot: stringEnum(SLOTS), value: str(), quote: str() })),
  claim: obj({ text: str(), quote: str() }),
  understanding: int({ minimum: 0, maximum: 100 }),
  understanding_reason: str(),
  enough: bool(),
  route_candidates: arr(obj({ text: str() })),
  condition_candidates: arr(obj({ label: str(), value_a: str(), value_b: str(),
    effects: arr(obj({ route_index: int(), value_index: int(), effect: stringEnum(['favor', 'against', 'none']), note: str() })),
  })),
  search_queries: arr(str()),
  correction: obj({
    condition_id: str(),
    /** 0 / 1 为条件取值，-1 表示“无”（04 §5.2 业务校验）。 */
    value: int(),
    quote: str(),
  }),
  pending_change: obj({ from_reason_id: str(), to_text: str(), quote: str() }),
})

/** A1 输出的静态类型（与 04 §5.2 的 parameters 同形）。 */
export type A1 = Static<typeof A1_SCHEMA>

// ---------------------------------------------------------------------------
// A1.chat：ask_next 的工具模式 agent 循环（04 §5.2.1，T-CHAT）
// ---------------------------------------------------------------------------

/** notes[].status：answered 已回答；none 用户说没有；unsure 用户说不确定或说不清。后两种记下后不再追问。 */
export const NOTE_STATUSES = ['answered', 'none', 'unsure'] as const

/**
 * `ask_user` 工具参数。先判断（了解程度与理由），再复述，最后提问。槽位用于避免重复追问。
 * notes 是模型自己整理的了解清单，source_message_id 由程序核对属于本事项的用户消息。
 * 与原 A1 相比去掉 enough、claim、slot_updates 与两类候选；classify_fact / start_candidates 仍用原 A1。
 */
export const LEDGER_EFFECT_SCHEMA = obj({
  route_id: str(), value_index: int(), effect: stringEnum(['favor','against','none']), note: str(),
})
const conditionDraft = { label: str(), values: arr(str()), effects: arr(LEDGER_EFFECT_SCHEMA) }
export type LedgerEffectDraft = Static<typeof LEDGER_EFFECT_SCHEMA>

export const A1_CHAT_SCHEMA = obj({
  understanding: int({ minimum: 0, maximum: 100 }),
  understanding_reason: str(),
  reflection: str(),
  next_question: obj({
    title: str(),
    why: str(),
    slot: stringEnum([...SLOTS, 'none'] as const),
    options: arr(obj({ text: str(), alone: bool() })),
    multi: bool(),
  }),
  notes: arr(obj({
    slot: stringEnum(SLOTS),
    value: str(),
    source_message_id: str(),
    status: stringEnum(NOTE_STATUSES),
  })),
  ledger_ops: arr(obj({
    op: stringEnum(['add_route','rename_route','set_lean','withdraw_route','propose_condition','add_reason','mark_none','mark_unsure']),
    route_id: str(), label: str(), detail: str(), quote: str(), source_message_id: str(),
    slot: stringEnum(['', ...SLOTS] as const), route_quote: str(),
    condition: obj(conditionDraft),
  })),
  utterance_kind: stringEnum([
    'answer',
    'fact_correction',
    'preference_change',
    'keep_decision',
    'add_clue',
    'unrelated',
  ]),
  correction: obj({ condition_id: str(), value: int(), quote: str() }),
  pending_change: obj({ from_reason_id: str(), to_text: str(), quote: str() }),
  search_queries: arr(str()),
})

export type A1Chat = Static<typeof A1_CHAT_SCHEMA>
export type NoteStatus = (typeof NOTE_STATUSES)[number]

/** 第一期唯一的对话工具：调用即提交本轮问题并结束本轮（terminate）。 */
export const A1_CHAT_TOOL = { name: 'ask_user', strict: true, parameters: A1_CHAT_SCHEMA } as const

const A1_CHAT_VALIDATOR = compile(A1_CHAT_SCHEMA)
export function validateA1Chat(value: unknown): ParseResult<A1Chat> {
  return A1_CHAT_VALIDATOR.validate(value)
}

// ---------------------------------------------------------------------------
// A2 材料核对（04 §5.3）
// ---------------------------------------------------------------------------

/** A2 参数：每条材料 × 主张一条核对结果；`items: []` 表示本批没有可核对的材料。 */
export const A2_SCHEMA = obj({
  items: arr(
    obj({
      material_id: str(),
      claim_id: str(),
      relation: stringEnum(['supports', 'limits', 'contradicts', 'undetermined']),
      /** 证据卡收起时的一行标题（≤20 字，转述，不照抄材料）；写入 `evidence_relation.headline_text`。 */
      headline: str(),
      supports: str(),
      does_not_support: str(),
      missing_conditions: arr(str()),
      quote: str(),
      object_scope: str(),
    }),
  ),
})

/** A2 输出的静态类型（与 04 §5.3 的 parameters 同形）。 */
export type A2 = Static<typeof A2_SCHEMA>

// ---------------------------------------------------------------------------
// A3 剖面节点（04 §5.4，两批共用）
// ---------------------------------------------------------------------------

/**
 * A3 参数：每个元素写一行 `strata_node`（04 §5.4 写入规则）。
 * `route` 归主张，`blind` 归盲点并经 A4 审查，`trial` 不单独分层。
 * `cause` 只有在 `layer_hint=variable` 时归候选变量，其余归隐含假设。
 */
export const A3_SCHEMA = obj({
  nodes: arr(
    obj({
      kind: stringEnum(['route', 'cause', 'blind', 'trial']),
      depth: stringEnum(['surface', 'middle', 'deep']),
      layer_hint: stringEnum(['claim', 'evidence', 'assumption', 'blindspot', 'variable', 'none']),
      text: str(),
      quote: str(),
      reason_id: str(),
      /** 候选变量须有条件标签及恰好两个不同的非空取值。其余节点填空标签和空数组。 */
      depends_on_condition: obj({ condition_id: str(), ...conditionDraft }),
      material_ids: arr(str()),
      basis_ids: arr(str()),
      how_to_verify: str(),
    }),
  ),
})

/** A3 输出的静态类型（与 04 §5.4 的 parameters 同形）。 */
export type A3 = Static<typeof A3_SCHEMA>

// ---------------------------------------------------------------------------
// A4 盲点审查（04 §5.5）
// ---------------------------------------------------------------------------

/**
 * A4 参数：每个待审盲点候选一条结论。
 * `verdict = 'drop'` 时 `drop_reason` 不能为空；`keep` 时 `basis`、`impact` 不能为空（业务校验）。
 */
export const A4_SCHEMA = obj({
  reviews: arr(
    obj({
      candidate_id: str(),
      verdict: stringEnum(['keep', 'drop']),
      basis: str(),
      impact: str(),
      uncertainty: str(),
      drop_reason: str(),
    }),
  ),
})

/** A4 输出的静态类型（与 04 §5.5 的 parameters 同形）。 */
export type A4 = Static<typeof A4_SCHEMA>

// ---------------------------------------------------------------------------
// A5 结果解释（04 §5.6）
// ---------------------------------------------------------------------------

/**
 * A5 参数：保存情景时整体写进 `scenario_snapshot.explanation_json`，
 * `assist` 的 ask 模式只取 `text`。`text` 最多 3 句、不得出现分数/概率/推荐用语，由程序检查。
 */
export const A5_SCHEMA = obj({
  // 流式字段放在最前：text 边生成边推送（04 §5.1 末段）。
  text: str(),
  uncertainty: obj({ basis: str(), cannot_judge: str(), how_to_verify: str() }),
  cited_ids: arr(str()),
  history_hint: bool(),
})

/** A5 输出的静态类型（与 04 §5.6 的 parameters 同形）。 */
export type A5 = Static<typeof A5_SCHEMA>

// ---------------------------------------------------------------------------
// A6 变化解释（04 §5.7）
// ---------------------------------------------------------------------------

/**
 * A6 参数：每处程序对照出的差异一条建议；只在响应中返回，不入库（04 §4.8）。
 * `diff_id` 必须是程序对照给出的编号；`misunderstood` 的 `basis` 另由程序核对取得时间（BR-19）。
 */
export const A6_SCHEMA = obj({
  items: arr(
    obj({
      diff_id: str(),
      suggested_type: stringEnum([
        'fact_changed',
        'condition_changed',
        'preference_changed',
        'misunderstood',
      ]),
      basis: str(),
    }),
  ),
})

/** A6 输出的静态类型（与 04 §5.7 的 parameters 同形）。 */
export type A6 = Static<typeof A6_SCHEMA>

// ---------------------------------------------------------------------------
// 工具注册表：名称、严格模式、参数、缓存校验器（04 §5.1、§5.2–5.7 的 name）
// ---------------------------------------------------------------------------

/** 六种模型调用的编号；与 `docx/design/04` 的表头、`index.ts` 的 `CALL_KINDS` 同值。 */
export const TOOL_KINDS = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6'] as const

export type ToolKind = (typeof TOOL_KINDS)[number]

/** 编号 → 输出类型，供 `validateToolOutput` 与调用方收窄。 */
export interface ToolOutputs {
  A1: A1
  A2: A2
  A3: A3
  A4: A4
  A5: A5
  A6: A6
}

/** 一份严格工具定义：注册时直接放进 `tools: [{ type: 'function', function: ... }]`。 */
export interface ModelToolDefinition {
  /** 04 §5.2–5.7 的 `name`，线上按这个注册并强制 `tool_choice`。 */
  readonly name: string
  /** 固定 true：工具参数必须走 DeepSeek Beta 的严格模式（04 §5.1）。 */
  readonly strict: true
  /** 严格 JSON Schema：闭合对象、全部属性 required、无禁用关键字。 */
  readonly parameters: JsonSchema
}

/**
 * 六份严格工具定义（04 §5.2–5.7）。顺序固定 A1–A6；
 * `parameters` 就是上面六份 schema 本体，不另抄一份，避免两套定义。
 */
export const MODEL_TOOL_DEFINITIONS = {
  A1: { name: 'a1_understand', strict: true, parameters: A1_SCHEMA },
  A2: { name: 'a2_material_check', strict: true, parameters: A2_SCHEMA },
  A3: { name: 'a3_strata_nodes', strict: true, parameters: A3_SCHEMA },
  A4: { name: 'a4_blind_review', strict: true, parameters: A4_SCHEMA },
  A5: { name: 'a5_explain', strict: true, parameters: A5_SCHEMA },
  A6: { name: 'a6_change_explain', strict: true, parameters: A6_SCHEMA },
} as const satisfies Record<ToolKind, ModelToolDefinition>

/** 编号 → 编译好的校验器，形状与 `MODEL_TOOL_DEFINITIONS` 一一对应。 */
export type ToolValidators = { readonly [K in ToolKind]: Validator<ToolOutputs[K]> }

/**
 * 六份 schema 的缓存校验器：模块加载时各 `compile()` 一次（02 §7 第 2 项），
 * 调用方直接复用，不要按次重复编译。`check(value)` 判断结构，`validate(value)` 带回值或错误。
 */
export const MODEL_TOOL_VALIDATORS = {
  A1: compile(A1_SCHEMA),
  A2: compile(A2_SCHEMA),
  A3: compile(A3_SCHEMA),
  A4: compile(A4_SCHEMA),
  A5: compile(A5_SCHEMA),
  A6: compile(A6_SCHEMA),
} satisfies ToolValidators

/**
 * 校验一次模型调用的结构化输出（04 §5.1：结构校验失败按 §1.7 的预算重试，否则降级）。
 *
 * 返回 `{ ok: true, value }` 或 `{ ok: false, errors }`；`errors` 是 pi-schema 的错误列表，
 * 每项带 JSON Pointer 形式的 `path`、失败的 `keyword` 与说明。通过只表示结构有效，
 * 长度、条数、编号有效、引用逐字存在等业务校验仍由调用方按 §5.2–5.7 的表格另做（API-15）。
 */
export function validateToolOutput<K extends ToolKind>(
  kind: K,
  value: unknown,
): ParseResult<ToolOutputs[K]>
export function validateToolOutput(kind: ToolKind, value: unknown): ParseResult<unknown> {
  return MODEL_TOOL_VALIDATORS[kind].validate(value)
}
