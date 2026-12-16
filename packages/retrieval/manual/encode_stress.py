"""Manual-only reproducible BGE corpus builder; output directory must be outside checkout."""
import argparse
import hashlib
import json
from pathlib import Path
import random
import sys
from time import perf_counter

from onnx_cpu import ASSETS, LocalModel, PREFIX, digest, peak_bytes

PLACES = "安澜 竹泉 望川 听雨 绿松 渡江 木棉 桂花 明月 镜湖 鹭江 苍梧 沁园 汀兰 秋浦 澄海 笠泽 栖鹭 水云 梧桐 南华 云台 雁池 西岭 星沙 流萤 白杨 鹤鸣 碧溪 青禾 松谷 林泉".split()
AREAS = "东区 西区 南区 北区 新城 老城 河东 河西".split()
TOPICS = [
    ("图书分馆", "外借参考书", "出示借阅证", "馆内查阅"),
    ("海洋馆", "预约夜游", "选择入馆时段", "日间参观"),
    ("课程中心", "调换晚课", "上传冲突课表", "线上答疑"),
    ("公交站", "登记遗失物品", "说明线路和下车时间", "班次查询"),
    ("青年公寓", "更换门禁卡", "提交入住证明", "临时访客登记"),
    ("体育馆", "预订羽毛球场", "确认场地编号", "团体训练"),
    ("影像工作室", "借用三脚架", "核对设备清单", "相机检修"),
    ("植物园", "报名园艺课", "勾选工具需求", "室外写生"),
    ("剧院", "改签学生票", "提供原订单号", "团队包场"),
    ("校友中心", "申领电子纪念册", "填写毕业年份", "线下庆典"),
    ("轮渡码头", "办理宠物托运", "注明同行人数", "普通行李寄存"),
    ("志愿者协会", "补录服务时长", "上传签到记录", "公益活动报名"),
    ("音乐教室", "预约钢琴练习", "确认琴房开放时间", "演出排练"),
    ("实习基地", "申请外地见习", "提交导师意见", "本地岗位匹配"),
    ("艺术学院", "提交作品集", "标明创作时间", "毕业作品展"),
    ("社区厨房", "借用烘焙器具", "确认清洁责任", "集体用餐"),
    ("活动中心", "预订多功能厅", "填写计划参加人数", "露天活动"),
    ("创客空间", "申领打印耗材", "附上项目清单", "模型展览"),
    ("档案馆", "预约查阅年鉴", "选择年份和卷册", "复印缴费"),
    ("滑冰场", "租用儿童冰鞋", "确认鞋码", "教练预约"),
    ("文化驿站", "领取展览册", "填写邮寄地址", "现场讲解"),
    ("学生食堂", "申请错峰取餐", "登记用餐时段", "团体订餐"),
    ("宿舍楼", "登记暑期留宿", "提供院系证明", "短期行李寄存"),
    ("交通服务处", "申请通勤车座位", "选择往返站点", "临时包车"),
]
NOTES = [
    "如果需要变更日期，请在原预约生效前撤回并重新提交。重复预约以最后一次确认的记录为准。",
    "请留意手机上的办理进度。收到确认信息后再前往现场，遇到雨天场地调整会另行通知。",
    "同一张凭证只能使用一次。工作人员会在每周五集中核对名单，如有遗漏请及时到服务台说明。",
    "上个月发放的纸质通知已经停用。对登记内容有异议的申请人可带回执到一楼咨询窗口核对。",
    "网上申请和现场申请使用同一批名额。尚未确认的申请不会自动延期，取消后会通知候补人员。",
    "请按预约时间提前十分钟到场。入口处设有指引牌，随行人员应在等候区等候，不能替代本人办理。",
]
EXTRA = [
    "服务台开放至下午五点，午间十二点至一点暂停受理。",
    "节假日的服务时间以入口公告为准，周末只开放东侧入口。",
    "本周起受理地点移到新楼二层，旧址仅负责发放资料。",
    "办理进度可在个人中心查询，短信提醒可能稍有延迟。",
]
METHODS = ["可由同伴持委托书办理", "仅限本人现场办理", "可在线提交电子材料", "不能委托他人办理"]
SEED = 12160073
N = 100000
NQ = 120


def sample(i):
    rng = random.Random(SEED + i * 7919)
    place = rng.choice(PLACES) + rng.choice(AREAS)
    venue, action, requirement, other = rng.choice(TOPICS)
    month, day = rng.randint(1, 12), rng.randint(1, 28)
    days, limit = rng.randint(1, 14), rng.randint(1, 8)
    method = rng.choice(METHODS)
    group = rng.choice(["访客", "学生", "在职人员", "本地居民", "新会员", "外地学员"])
    text = (f"{place}{venue}发布{month}月办理须知。{group}如需{action}，请在{day}日前{requirement}，"
            f"最早提前{days}天申请，每人每月最多办理{limit}次。此项业务{method}，"
            f"与{other}的要求不同。{rng.choice(NOTES)}{rng.choice(EXTRA)}")
    query = rng.choice([f"{place}{venue}的{group}想{action}，能否请人代办？",
                        f"{month}月份去{place}{venue}{action}需要什么材料？",
                        f"在{place}{venue}{action}每个月能办几次，得提前多久？",
                        f"{place}{venue}什么时候截止办理{action}？"])
    return text, query


def corpus():
    seen = set()
    h = hashlib.sha256()
    lengths = []
    for i in range(N):
        text = sample(i)[0]
        raw = text.encode("utf-8")
        h.update(raw + b"\n")
        seen.add(hashlib.sha256(raw).digest())
        lengths.append(len(text))
    if len(seen) != N:
        raise ValueError("duplicate_corpus")
    return dict(sha256=h.hexdigest(), unique=len(seen), minChars=min(lengths),
                maxChars=max(lengths), meanChars=sum(lengths)/len(lengths))


def generate(dest, threads, batch):
    import numpy as np
    import onnxruntime as ort
    import tokenizers
    meta = corpus()
    queries = list(dict.fromkeys(sample(N + i)[1] for i in range(2 * NQ)))[:NQ]
    if len(set(queries)) != NQ or meta["maxChars"] > 256:
        raise ValueError("invalid_generated_inputs")
    dest.mkdir(parents=True, exist_ok=True)
    spec = dict(**meta, model=ASSETS["encoder"], threads=threads, batch=batch, seed=SEED, count=N,
                dims=512, queries=queries, runtime=[sys.version.split()[0], np.__version__, ort.__version__,
                                                  tokenizers.__version__])
    fingerprint = hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()
    path = dest / "vectors.f32"
    state = dest / "state.json"
    if state.exists():
        old = json.loads(state.read_text("utf8"))
        if old["fingerprint"] != fingerprint:
            raise ValueError("different_experiment")
        start = old["rows"]
        elapsed = old["seconds"]
        if not path.exists() or path.stat().st_size < start * 2048:
            raise ValueError("invalid_checkpoint")
        with path.open("rb") as f:
            if hashlib.sha256(f.read(start * 2048)).hexdigest() != old["prefix"]:
                raise ValueError("corrupted_checkpoint")
    else:
        if path.exists():
            raise ValueError("untracked_vectors")
        start, elapsed = 0, 0.0
    print(json.dumps(meta), "start", start, flush=True)
    enc = LocalModel("encoder", threads)
    t0 = perf_counter()
    with path.open("r+b" if start else "xb") as f:
        f.seek(start * 2048)
        for i in range(start, N, batch):
            end = min(i + batch, N)
            rows = enc.infer([sample(j)[0] for j in range(i, end)])
            if rows.shape != (end - i, 512) or not np.allclose(np.linalg.norm(rows, axis=1), 1, atol=1e-5):
                raise ValueError("bad_vectors")
            f.write(rows.tobytes())
            if end == N or (end // batch) % 128 == 0 or i == 0:
                f.flush()
                current = dict(rows=end, seconds=elapsed+perf_counter()-t0, fingerprint=fingerprint,
                               prefix=digest(path) if path.stat().st_size == end * 2048 else
                               hashlib.sha256(path.read_bytes()[:end * 2048]).hexdigest())
                tmp = dest / "state.partial"
                tmp.write_text(json.dumps(current), encoding="utf8")
                tmp.replace(state)
                print(end, round(current["seconds"], 2), "seconds", flush=True)
        f.truncate()
    query_file = dest / "queries.f32"
    with query_file.open("wb") as q:
        for text in queries:
            q.write(enc.infer([PREFIX + text]).tobytes())
    spec.update(queryHash=digest(query_file), vectorHash=digest(path), seconds=elapsed + perf_counter() - t0,
                peak=peak_bytes(), fingerprint=fingerprint)
    (dest / "metadata.json").write_text(json.dumps(spec, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("completed", spec["vectorHash"], flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("output", type=Path)
    p.add_argument("--threads", type=int, default=6, choices=range(1, 33))
    p.add_argument("--batch", type=int, default=16, choices=range(1, 65))
    p.add_argument("--corpus-only", action="store_true")
    p.add_argument("--export-text", action="store_true")
    args = p.parse_args()
    dest = args.output.resolve()
    if dest.is_relative_to(Path(__file__).resolve().parents[3]):
        raise ValueError("use_directory_outside_checkout")
    if args.export_text:
        metadata = json.loads((dest / "metadata.json").read_text("utf8"))
        raw = "".join(sample(i)[0] + "\n" for i in range(N)).encode("utf-8")
        if hashlib.sha256(raw).hexdigest() != metadata["sha256"]:
            raise ValueError("invalid_text_digest")
        with (dest / "texts.txt").open("xb") as f:
            f.write(raw)
    elif args.corpus_only:
        print(corpus())
    else:
        generate(dest, args.threads, args.batch)
