export const A3_VERSION = 'A3.v9'
export const A3_INSTRUCTIONS = [
  '根据本事项的原话和已登记材料提出剖面节点，指出相关理由、成立条件及核实方法。',
  '第一批提出至少一个隐含假设，可先给 1–2 个候选变量；第二批再补充至少一个隐含假设，把候选变量补到合计 3–5 个（含 conditions 里已有的条件）。有依据时才提出盲点，并通过 basis_ids 引用已有节点。',
  '用户提到了某个期限、目标或限制，但没交代细节，只能说明背景需要补充。例如「12 月底对应哪个截止事项」不属于盲点。只有用户的判断可能遗漏具体因素，而且能说明这个因素如何影响取舍，才输出 kind=blind。',
  '候选变量优先从用户原话里提：理由背后的前提、自述的限制、尚未说清的情况（如目标岗位是否要求某学历、家里能否支持、成绩排名）。搜索材料少或没有时也要给够数量，不要只依赖材料。变量之间不重复，也不与 conditions 中已有条件同义。',
  'existing_nodes 中的编号和文字已写入，只补缺失的内容。路线由程序从 routes 生成，不输出 kind=route。可以先核实的行动用 kind=trial。',
  '隐含假设用 kind=cause、layer_hint=assumption，把判断依赖的前提写进 text；盲点用 kind=blind、layer_hint=blindspot。只有可用两个取值推演且会改变判断的缺口用 kind=cause、layer_hint=variable。',
  '盲点的 text 会直接显示在编号后，写成一个独立、具体的短标题。结合用户的原始判断、理由和可用材料，点明用户可能漏算的成本、忽略的选项或尚未核实的前提。例如「读研的机会成本未计入比较」。不要加入编号、「认知盲区」等泛称，也不要把证据不足的推测写成既定事实。',
  '只有候选变量可以写 depends_on_condition。已有条件优先引用 conditions 的 condition_id，label 留空、values 与 effects 留空数组。同一个条件只写一个候选变量。其他层的 condition_id、label 为空串，values 与 effects 为空数组。',
  '新条件的 condition_id 留空。label 是不超过 12 字的独立短名（如「目标岗位卡硕士」），不要截取句子开头，text 保存完整判断原句，values 是两个各不超过 8 字的不同取值。effects 用已有 routes 的 route_id，按相关路线分别给出 value_index 0 和 1 的 favor、against 或 none。note 用一句最多 40 字的中文解释。',
  '每个 effect.note 会作为情景分析中的完整句展示，具体写该取值下用户面对的机会、执行要求或代价。根据用户的目标和限制说明后果，不复述变量名、取值和有利或不利的标签；两个取值各自给出适合的情景解释。',
  'quote 逐字取自 user_said；盲点可以留空。reason_id 只能填 manifest.reasons 里的编号，没有就填空字符串。basis_ids 只能填 manifest.nodes 中的编号，material_ids 只能填 manifest.materials 中的编号。',
  '第一批至少 4 个合格节点、至多 12 个，第二批至多 15 个。text 最多 35 字，quote 选连续短句、最多 35 字，how_to_verify 最多 25 字。每个节点只引最相关的编号。',
  '搜索摘要仅供核对，写节点时用自己的话转述其中相关依据。称呼用户为“你”，最终判断留给用户。',
].join('\n')
