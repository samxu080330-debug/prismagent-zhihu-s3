/**
 * 认知剖面每一层的整页详情。
 * 来源：队友 v2 修改版（docx/prd/椰椰稿/prismagent-v2(1).html）中直接写入打包文件的代码，2026-11-26 迁入源码。
 * 仍是 createElement 写法、未加类型；后续逐步改成 TSX。
 */
import * as l from 'react'
import { evidenceLimitation } from '../api/evidence'
import { EvidenceComparison } from '../ui/evidenceComparison'
import '../ui/evidenceComparison.css'
import { TopicBasisBanner, TopicChangeChoices } from '../ui/ledger'
import { useClaimEditor } from '../ui/useClaimEditor'
import { Plate } from '../ui/plate'
import plate05 from '../assets/pdf/plate-05.webp'
import plate06 from '../assets/pdf/plate-06.webp'
import { known as m } from '../domain/rules'
import { NodeTable as Ee } from '../features/Board'
import { isPending as F, pendingSlotOf } from '../features/board-layers'
import { I as A } from '../ui/art'
import { useV2Session as E } from '../ui/context'
import { V2ProfileScrollTarget } from './center'
import { V2ProfileCategoryLabel } from './profileState'

export const v2DetailElement = l.createElement;
export const v2DetailTone = ["#b8cbc2", "#a1baae", "#89a597", "#4c665d", "#3d544c"];
export const v2DetailLabels = [
  { list: "主张与可选方向", empty: "当前还没有主张线索。", help: "回到对话梳理初始倾向、现实限制和个人背景。" },
  { list: "证据与出处", empty: "当前还没有可核对的材料。", help: "贴入一段原文、转述或原始链接供后续核对。" },
  { list: "判断背后的前提", empty: "当前还没有提取出隐含假设。", help: "可以补充哪些条件需要先成立，当前判断才说得通。" },
  { list: "还可能漏掉什么", empty: "当前还没有待查看的盲点。", help: "可以补充反向观点、其他选项或尚未了解的风险。" },
  { list: "影响方案的条件", empty: "当前还没有可选变量。", help: "补充具体条件后，可以在岔路实验室检验它对不同方案的影响。" }
];

export function V2DetailButton({ children, onClick, className = "", ...props }: any) {
  return v2DetailElement("button", { ...props, type: "button", className, onClick }, children);
}

export function V2DetailIcon({ name, size = 17 }: any) {
  return v2DetailElement(A, { name, size });
}

export function V2DetailActions({ annotationKey, entry, annotate, onAccept, onEdit, onRemove }: any) {
  const [writing, setWriting] = l.useState(false);
  const [text, setText] = l.useState("");
  const [saving, setSaving] = l.useState(false);
  const editor = l.useRef<any>(null);
  l.useEffect(() => { if (writing) editor.current?.focus(); }, [writing]);

  async function mark(status: any) {
    if (saving) return;
    setSaving(true);
    try {
      if (status === "已认可" && onAccept && !(await onAccept())) return;
      await annotate(annotationKey, { status });
    } finally { setSaving(false); }
  }

  async function saveNote(event: any) {
    event.preventDefault();
    const note = text.trim();
    if (!note || saving) return;
    setSaving(true);
    try {
      // 发送补充后的完整列表，重复发送结果不变
      const saved = await annotate(annotationKey, { notes: [...(entry?.notes ?? []), note] });
      if (saved) {
        setText("");
        setWriting(false);
      }
    } finally { setSaving(false); }
  }

  return v2DetailElement("div", { className: "v2d-review" },
    v2DetailElement("div", { className: "v2d-review-actions", role: "group", "aria-label": "线索处理" },
      [["认可", "已认可"], ["质疑", "有疑问"], ["标记待验证", "待验证"]].map(([label, status]: any) =>
        v2DetailElement(V2DetailButton, {
          key: status, disabled: saving, "aria-pressed": entry?.status === status, onClick: () => mark(status)
        }, label)),
      v2DetailElement(V2DetailButton, { "aria-expanded": writing, onClick: () => setWriting((value: any) => !value) },
        v2DetailElement(V2DetailIcon, { name: "plus", size: 13 }), "补充"),
      onEdit && v2DetailElement(V2DetailButton, { className: "v2d-quiet", onClick: onEdit }, "修改线索"),
      onRemove && v2DetailElement(V2DetailButton, { className: "v2d-quiet", onClick: onRemove }, "驳回")
    ),
    entry?.status && v2DetailElement("p", { role: "status", className: "v2d-review-status" }, "我的标记 · ", entry.status),
    (entry?.notes?.length > 0) && v2DetailElement("ul", { className: "v2d-notes", "aria-label": "我的补充" },
      entry.notes.map((note: any, index: any) => v2DetailElement("li", { key: index },
        v2DetailElement(V2DetailIcon, { name: "form", size: 15 }),
        v2DetailElement("span", null, note)
      ))
    ),
    writing && v2DetailElement("form", { className: "v2d-inline-form", onSubmit: saveNote },
      v2DetailElement("label", null, "补充内容", v2DetailElement("textarea", {
        ref: editor, rows: 2, value: text, placeholder: "记下你的观察、依据或下一步要核实的事",
        onChange: (event: any) => setText(event.target.value)
      })),
      v2DetailElement("div", { className: "v2d-review-actions" },
        v2DetailElement("button", { type: "submit", className: "primary", disabled: saving || !text.trim() }, "保存补充"),
        v2DetailElement(V2DetailButton, { className: "v2d-quiet", disabled: saving, onClick: () => setWriting(false) }, "取消")
      )
    )
  );
}

export function V2DetailClaim() {
  const { m: matter, run, go } = E();
  const claim = useClaimEditor();
  const [removing, setRemoving] = l.useState<any>(null);
  const known = m(matter);
  const slots = [
    ["lean", "初始倾向"],
    ["reason", "自己的理由"],
    ["limit", "现实约束"],
    ["deadline", "时间期限"],
    ["experience", "参考经验"],
    ["routes", "已有选项"]
  ];
  async function save(event: any) {
    event.preventDefault();
    await claim.save();
  }
  return v2DetailElement("section", { className: "v2d-section v2d-claim", "aria-label": "决策问题和个人背景" },
    v2DetailElement("div", { className: "v2d-section-heading" },
      v2DetailElement("h2", null, "决策问题"),
      !claim.draft && v2DetailElement(V2DetailButton, {
        onClick: claim.open
      }, "修改主张")
    ),
    v2DetailElement(TopicBasisBanner, { H:v2DetailElement, matter, area:"board", run, go }),
    claim.draft
      ? v2DetailElement("form", { className: "v2d-inline-form", onSubmit: save },
        v2DetailElement("label", null, "正在决定的事", v2DetailElement("textarea", {
          rows: 2, autoFocus: true, value: claim.draft.text, disabled: claim.saving, onChange: (event: any) => claim.write(event.target.value)
        })),
        v2DetailElement(TopicChangeChoices, { H:v2DetailElement, value:claim.draft.changeType, onChange:claim.choose, disabled:claim.saving }),
        claim.conflict && v2DetailElement("p", {role:"status"}, "主张已更新为「"+claim.conflict.topic+"」。要用输入的内容覆盖吗？"),
        v2DetailElement("div", { className: "v2d-review-actions" },
          v2DetailElement("button", { type: "submit", className: "primary", disabled: claim.saving || !claim.draft.text.trim() || !claim.draft.changeType }, claim.conflict ? "确认覆盖并保存" : "保存主张"),
          v2DetailElement(V2DetailButton, { className: "v2d-quiet", disabled: claim.saving, onClick: claim.close }, "取消")
        )
      )
      : v2DetailElement("p", { className: "v2d-claim-text" }, matter.topic),
    v2DetailElement("dl", { className: "v2d-facts" }, slots.map(([slot, label]: any) =>
      v2DetailElement("div", { key: slot },
        v2DetailElement("dt", null, label),
        v2DetailElement("dd", null, (known as Record<string, string>)[slot] || "待补充",
          matter.knownNotes?.[slot as keyof NonNullable<typeof matter.knownNotes>]?.carriedFromTopicRevision && v2DetailElement("small", null, "含旧题内容"))
      )
    )),
    matter.profiles.length > 0 && v2DetailElement("div", { className: "v2d-profile-quotes" },
      v2DetailElement("h3", null, "本次引用的个人资料"),
      v2DetailElement("ul", null, matter.profiles.map((profile: any) => v2DetailElement("li", { key: profile.id },
        v2DetailElement("span", null, v2DetailElement("strong", null, V2ProfileCategoryLabel(profile)), profile.text),
        removing === profile.id
          ? v2DetailElement("div", { className: "v2d-review-actions" },
            v2DetailElement(V2DetailButton, { onClick: async () => {
              if (await run({ type: "detachProfile", id: profile.id })) setRemoving(null);
            } }, "确认取消引用"),
            v2DetailElement(V2DetailButton, { className: "v2d-quiet", onClick: () => setRemoving(null) }, "保留引用")
          )
          : v2DetailElement(V2DetailButton, { className: "v2d-quiet", onClick: () => setRemoving(profile.id) }, "取消本次引用")
      )))
    ),
    v2DetailElement(V2DetailButton, { className: "v2d-quiet v2d-claim-back", onClick: () => go("chat") } , "回到对话补充背景")
  );
}

export const v2VariableRatings = {
  impact: ["影响程度", ["待评估", "较小", "中等", "较大"]],
  control: ["可控程度", ["待评估", "难以控制", "可部分调整", "可直接调整"]]
};

export function V2DetailVariableRatings({ annotationKey, entry, annotate }: any) {
  return v2DetailElement("div", { className: "v2d-ratings", role: "group", "aria-label": "变量评估" },
    Object.entries(v2VariableRatings).map(([field, [label, options]]: any) => v2DetailElement("label", { key: field },
      "我的" + label,
      v2DetailElement("select", {
        value: entry?.[field] ?? 0,
        onChange: (event: any) => {
          const value = Number(event.target.value);
          return annotate(annotationKey, { [field]: value });
        }
      }, options.map((option: any, index: any) => v2DetailElement("option", { key: option, value: index }, option)))
    ))
  );
}

export function V2DetailClue({ item, layerIndex, blindSpotNumber, entry, annotate }: any) {
  const { m: matter, view, run, go } = E();
  const [editing, setEditing] = l.useState(false);
  const [text, setText] = l.useState("");
  const editRevision = l.useRef<number | undefined>(undefined);
  const [busy, setBusy] = l.useState(false);
  const [removing, setRemoving] = l.useState(false);
  const [open, setOpen] = l.useState(false);
  const metaId = l.useId();
  const annotationKey = layerIndex + ":" + item.id;
  const pendingSlot = pendingSlotOf(item);
  if (pendingSlot !== undefined) return v2DetailElement("article", { className: "v2d-entry v2d-pending", "data-profile-asset":item.id },
    v2DetailElement("div", null,
      v2DetailElement("span", { className: "v2d-tag" }, "待补充"),
      v2DetailElement("h3", null, item.text)
    ),
    v2DetailElement(V2DetailButton, { onClick: async () => {
      if (await run({ type: "askSlot", slot: pendingSlot })) go("chat");
    } }, "回到对话补充")
  );
  const source = item.ref ? "来自时间机器" : item.source === "user" && !item.said ? "由你补充" : item.said ? "观点与背景" : "演示分析";
  const status = item.status === "已改" ? "已修订" : item.status === "已认可" && !entry?.status ? "已认可" : "";
  const canPick = item.kind === "可选方向" || item.kind === "可能原因" || item.kind === "可能没想到";
  const condition = layerIndex === 4 && item.condition && (
    matter.facts[item.condition] ??
    matter.conditions.find((option: any) => option.id === item.condition) ??
    view.scenarios[matter.scenario].conditions.find((option: any) => option.id === item.condition)
  );

  async function saveEdit(event: any) {
    event.preventDefault();
    if (busy || !text.trim()) return;
    setBusy(true);
    try {
      if (await run({ type: "clue", op: "edit", id: item.id, text }, editRevision.current)) setEditing(false);
    } finally { setBusy(false); }
  }

  return v2DetailElement("article", { className: "v2d-entry", "data-profile-asset":item.id },
    v2DetailElement("div", { className: "v2d-entry-head" },
      v2DetailElement("div", null,
        v2DetailElement("div", { className: "v2d-tags" },
          v2DetailElement("span", { className: "v2d-tag" }, source),
          item.lean && v2DetailElement("span", { className: "v2d-tag" }, "当前倾向"),
          status && v2DetailElement("span", { className: "v2d-tag" }, status),
          condition && v2DetailElement("span", { className: "v2d-tag" }, condition.verified == null ? "条件待核实" : "条件已核实")
        ),
        v2DetailElement("h3", null, blindSpotNumber ? `盲区 ${blindSpotNumber} · ${item.text}` : item.text)
      ),
      canPick && v2DetailElement("label", { className: "v2d-pick" },
        v2DetailElement("input", {
          type: "checkbox", checked: item.picked,
          "aria-label": "选入岔路：" + item.text,
          onChange: () => run({ type: "clue", op: "pick", id: item.id })
        }),
        "选入岔路"
      )
    ),
    v2DetailElement(V2DetailButton, {
      className: "v2d-meta-toggle", "aria-expanded": open, "aria-controls": metaId,
      onClick: () => setOpen((value: any) => !value)
    }, v2DetailElement(V2DetailIcon, { name: "down", size: 15 }), open ? "收起依据与验证" : "查看依据与验证"),
    v2DetailElement("div", { id: metaId, className: "v2d-clue-meta", hidden: !open },
      open && v2DetailElement(Ee, { n: item, layer: layerIndex }),
      open && layerIndex === 4 && v2DetailElement(V2DetailVariableRatings, { annotationKey, entry, annotate })
    ),
    editing && v2DetailElement("form", { className: "v2d-inline-form", onSubmit: saveEdit },
      v2DetailElement("label", null, "修改线索内容", v2DetailElement("textarea", {
        rows: 2, autoFocus: true, value: text, onChange: (event: any) => setText(event.target.value)
      })),
      v2DetailElement("div", { className: "v2d-review-actions" },
        v2DetailElement("button", { type: "submit", className: "primary", disabled: busy || !text.trim() }, "保存修改"),
        v2DetailElement(V2DetailButton, { className: "v2d-quiet", disabled: busy, onClick: () => setEditing(false) }, "取消")
      )
    ),
    removing && v2DetailElement("div", { className: "v2d-remove", role: "group", "aria-label": "确认驳回线索" },
      v2DetailElement("p", null, item.ref ? "驳回会撤销对这条历史判断的引用。" : "驳回会从当前勘探及关联实验条件移除这条线索。"),
      v2DetailElement(V2DetailButton, { onClick: () => run({ type: "clue", op: "remove", id: item.id }) }, "确认驳回"),
      v2DetailElement(V2DetailButton, { className: "v2d-quiet", onClick: () => setRemoving(false) }, "取消")
    ),
    v2DetailElement(V2DetailActions, {
      annotationKey, entry, annotate,
      onAccept: () => run({ type: "clue", op: "accept", id: item.id }),
      onEdit: editing ? undefined : () => { editRevision.current = item.revision; setText(item.text); setEditing(true); },
      onRemove: removing ? undefined : () => setRemoving(true)
    })
  );
}

export function V2DetailEvidence({ item, entry, annotate }: any) {
  const { view, m: matter, run } = E();
  const review = matter.geoV2?.annotations['decision-review'];
  // V17：知乎材料是人工核对过的真实样本，不标“演示样例”；其余材料是样例
  const zhihu = item.platform === "知乎";
  const sampled = Boolean(view.demo && !zhihu && (item.sample || item.platform || item.author?.startsWith("样例")));
  const quote = item.quote || item.excerpt;
  const link = [item.url, item.href, item.source].find((value: any) => typeof value === "string" && /^https?:\/\/[^\s]+$/i.test(value));
  return v2DetailElement("article", { className: "v2d-entry v2d-evidence", "data-profile-asset":item.id },
    v2DetailElement("div", { className: "v2d-tags" },
      item.relation && v2DetailElement("span", { className: "v2d-tag v2d-tag-evidence" }, item.relation),
      item.status && v2DetailElement("span", { className: "v2d-tag" }, item.status),
      sampled && v2DetailElement("span", { className: "v2d-tag" }, "演示样例")
    ),
    v2DetailElement("h3", null, link && link === item.source ? "用户提供的链接" :
      link ? v2DetailElement("a", { className: "src", href: link, target: "_blank", rel: "noopener noreferrer" }, zhihu ? "知乎 · " + item.source : item.source) :
      item.source),
    (item.author || item.published != null || link) && v2DetailElement("div", { className: "v2d-provenance" },
      v2DetailElement(V2DetailIcon, { name: "link", size: 15 }),
      [item.author, typeof item.published === "number"
        ? new Date(item.published).toLocaleDateString("zh-CN", {timeZone:"UTC"}) : item.published].filter(Boolean).join(" · "),
      link && v2DetailElement("a", { href: link, target: "_blank", rel: "noopener noreferrer" }, zhihu ? "查看知乎原文" : "查看来源")
    ),
    quote && v2DetailElement("blockquote", null, quote),
    (item.status === "仅摘要" || item.quoteNote) && v2DetailElement("p", { className: "v2d-quote-note" },
      item.status === "仅摘要" ? evidenceLimitation(item, false) : item.quoteNote),
    v2DetailElement("dl", { className: "v2d-evidence-facts" },
      item.supports && v2DetailElement("div", null, v2DetailElement("dt", null, "能支持"), v2DetailElement("dd", null, item.supports)),
      item.limit && v2DetailElement("div", { className: "evidence-source-limit" },
        v2DetailElement("dt", null, "适用条件"), v2DetailElement("dd", null, item.limit)),
      item.from?.length > 0 && v2DetailElement("div", null,
        v2DetailElement("dt", null, "关联线索"),
        v2DetailElement("dd", null, [...new Set(item.from.map((source: any) => source.text))].join(" · "))
      )
    ),
    v2DetailElement("details", null,
      v2DetailElement("summary", null, "核对这条材料"),
      v2DetailElement(EvidenceComparison, {
        React: l, H: v2DetailElement, matter, material: item, sourceLimit: item.limit, data: review?.review ?? {},
        save: patch => run({ type: "geoAnnotate", key: "decision-review", review: patch }, review?.reviewRevision ?? 0),
      })
    ),
    v2DetailElement(V2DetailActions, { annotationKey: "1:" + item.id, entry, annotate })
  );
}

export function V2DetailMaterial({ available }: any) {
  const { run } = E();
  const [text, setText] = l.useState("");
  const [busy, setBusy] = l.useState(false);
  async function save(event: any) {
    event.preventDefault();
    if (!available || !text.trim() || busy) return;
    setBusy(true);
    try {
      if (await run({ type: "material", text: text.trim() })) setText("");
    } finally { setBusy(false); }
  }
  return v2DetailElement("form", { className: "v2d-material", onSubmit: save },
    v2DetailElement("label", null, "补充证据材料", v2DetailElement("input", {
      type: "text", value: text, disabled: !available, placeholder: "粘贴一段原文或一个知乎来源链接",
      onChange: (event: any) => setText(event.target.value)
    })),
    v2DetailElement("button", { type: "submit", disabled: !available || !text.trim() || busy }, "添加材料"),
    !available && v2DetailElement("small", null, "生成首条线索后即可附上材料。")
  );
}

export function V2LayerDetail({ layerIndex, layers, explored, onBack, onOpen, onContinue, onLab, annotations = {}, onAnnotate }: any) {
  const { m: matter, view, go, assetTarget } = E();
  const heading = l.useRef<any>(null);
  const layer = layers[layerIndex];
  const description = v2DetailLabels[layerIndex];
  function rating(item: any, field: any) {
    return annotations[layerIndex + ":" + item.id]?.[field] ?? 0;
  }
  const items = layerIndex === 4 ? [...layer.items].sort((first: any, second: any) =>
    Number(F(first)) - Number(F(second)) ||
    rating(second, "impact") - rating(first, "impact") ||
    rating(second, "control") - rating(first, "control")
  ) : layer.items;
  const isEvidence = layerIndex === 1;
  const isLast = layerIndex === layers.length - 1;
  const emptyKey = layerIndex + ":layer";
  const actualCount = items.filter((item: any) => !F(item)).length;
  l.useEffect(() => { heading.current?.focus({ preventScroll: true }); }, [layerIndex]);
  l.useEffect(()=>{
    if (!assetTarget || assetTarget.layer!==layerIndex) return;
    const id=assetTarget.targetId??assetTarget.id;
    const frame=requestAnimationFrame(()=>V2ProfileScrollTarget(document.querySelector('.v2d-page [data-profile-asset="'+CSS.escape(id)+'"]')));
    return ()=>cancelAnimationFrame(frame);
  },[assetTarget,layerIndex,items.length]);

  return v2DetailElement("main", {
    className: "v2d-page", id: "v2-main", "aria-labelledby": "v2d-layer-title",
    style: { "--v2d-tone": v2DetailTone[layerIndex] }
  },
    v2DetailElement(Plate, { src: layerIndex === 0 ? plate05 : plate06, fixed: true }),
    v2DetailElement("div", { className: "v2d-main" },
      v2DetailElement("div", { className: "v2d-topline" },
        v2DetailElement(V2DetailButton, { className: "v2d-back", onClick: onBack },
          v2DetailElement(V2DetailIcon, { name: "back" }), "返回地层"
        ),
        v2DetailElement("span", { className: "v2d-topic" }, matter.topic)
      ),
      v2DetailElement("header", { className: "v2d-hero" },
        v2DetailElement("div", { className: "v2d-depth" },
          v2DetailElement("span", { className: "v2d-depth-dot" }), "第 " + (layerIndex + 1) + " 层"
        ),
        v2DetailElement("h1", { id: "v2d-layer-title", tabIndex: -1, ref: heading }, layer.name),
        v2DetailElement("p", null, layer.desc)
      ),
      v2DetailElement("div", { className: "v2d-grid" },
        v2DetailElement("div", { className: "v2d-content", key: layerIndex },
          layerIndex === 0 && v2DetailElement(V2DetailClaim),
          v2DetailElement("section", { className: "v2d-section", "aria-labelledby": "v2d-items-title" },
            v2DetailElement("div", { className: "v2d-section-heading" },
              v2DetailElement("h2", { id: "v2d-items-title" }, description.list),
              v2DetailElement("span", { className: "v2d-count" }, actualCount + (isEvidence ? " 条材料" : " 条线索"))
            ),
            isEvidence && view.demo && v2DetailElement("p", { className: "v2d-evidence-notice" },
              v2DetailElement(V2DetailIcon, { name: "info", size: 16 }), "演示数据 · 知乎材料为人工核对的样本，其余为样例，未联网检索。"
            ),
            layerIndex === 4 && v2DetailElement("p", { className: "v2d-layer-hint" },
              "勾选要带入实验室的变量。在「查看依据与验证」中评估影响及可控程度，即可调整排列顺序。"
            ),
            !actualCount && v2DetailElement("div", { className: "v2d-empty", "data-profile-asset":"layer" },
              v2DetailElement("h3", null, matter.generating ? "正在生成线索…" : description.empty),
              v2DetailElement("p", null, description.help),
              v2DetailElement(V2DetailActions, { annotationKey: emptyKey, entry: annotations[emptyKey], annotate: onAnnotate })
            ),
            Boolean(actualCount && annotations[emptyKey]) && v2DetailElement("div", { className: "v2d-empty", "data-profile-asset":"layer" },
              v2DetailElement("h3", null, "本层笔记"),
              v2DetailElement(V2DetailActions, { annotationKey: emptyKey, entry: annotations[emptyKey], annotate: onAnnotate })
            ),
            items.map((item: any, index: number) => v2DetailElement(isEvidence && !F(item) ? V2DetailEvidence : V2DetailClue , {
              key: item.id, item, layerIndex, entry: annotations[layerIndex + ":" + item.id], annotate: onAnnotate,
              blindSpotNumber: layerIndex === 3 && !F(item)
                ? items.slice(0, index + 1).filter((clue: any) => !F(clue)).length
                : undefined
            })),
            isEvidence && v2DetailElement(V2DetailMaterial, { available: matter.clues.some((item: any) => item.status !== "不相关") })
          ),
          v2DetailElement("nav", { className: "v2d-footer", "aria-label": "切换地层" },
            isLast ? v2DetailElement(V2DetailButton, { onClick: onBack }, "返回认知剖面")
              : layerIndex > 0 ? v2DetailElement(V2DetailButton, { onClick: () => onOpen(layerIndex - 1) }, "上一层") : v2DetailElement("span"),
            !isLast
              ? v2DetailElement("div", { className: "v2d-footer-right" },
                v2DetailElement(V2DetailButton, { onClick: () => onOpen(layerIndex + 1) }, "下一层"),
                v2DetailElement(V2DetailButton, { className: "primary", onClick: onContinue },
                  v2DetailElement(V2DetailIcon, { name: "down", size: 16 }), "继续向下勘探"
                )
              )
              : v2DetailElement(V2DetailButton, { className: "primary", onClick: onLab },
                "进入岔路实验室"
              )
          )
        ),
        v2DetailElement("aside", { className: "v2d-rail", "aria-label": "勘探进度" },
          v2DetailElement("div", { className: "v2d-rail-inner" },
            v2DetailElement("div", { className: "v2d-rail-head" },
              v2DetailElement("h2", null, "勘探进度"),
              v2DetailElement("span", null, explored.length + "/" + layers.length)
            ),
            v2DetailElement("div", {
              className: layerIndex === 0 ? "v2d-meter" : "sr-only", role: "progressbar", "aria-label": "已探索地层",
              "aria-valuemin": 0, "aria-valuemax": layers.length, "aria-valuenow": explored.length
            }, v2DetailElement("span", { style: { width: 100 * explored.length / layers.length + "%" } })),
            v2DetailElement("ol", null, layers.map((option: any, index: any) => v2DetailElement("li", { key: option.name },
              v2DetailElement(V2DetailButton, {
                className: "v2d-rail-layer",
                "aria-current": index === layerIndex ? "step" : undefined,
                "aria-label": "第 " + (index + 1) + " 层 " + option.name + (explored.includes(index) ? "，已探索" : ""),
                onClick: () => onOpen(index)
              },
                v2DetailElement("span", {
                  className: "v2d-rail-mark", style: { "--v2d-rail-tone": v2DetailTone[index] }
                }, explored.includes(index) ? v2DetailElement(V2DetailIcon, { name: "check", size: 12 }) : index + 1),
                v2DetailElement("span", null, option.name)
              )
            ))),
            !isLast && v2DetailElement(V2DetailButton, { className: "v2d-quiet v2d-rail-chat", onClick: () => go("chat") },
              v2DetailElement(V2DetailIcon, { name: "bubble", size: 16 }), "返回对话补充"
            )
          )
        )
      )
    )
  );
}

