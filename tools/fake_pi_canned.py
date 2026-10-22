#!/usr/bin/env python3
"""对拍用假 pi（确定性，不联网）：按提示词里的皇上原话给固定回复；输出 pi --mode json 的 message_end 行。"""
import json, re, sys
a = sys.argv[1:]; prompt = a[a.index("-p") + 1] if "-p" in a else ""; system = a[a.index("--system-prompt") + 1] if "--system-prompt" in a else ""
m = re.search(r"皇上原(?:话|旨)：「(.*?)」", prompt, re.S); ed = m.group(1) if m else ""
if "旬报" in system or "旬报" in prompt[:200]:
    txt = "【旬报】\n旨：%s\n骰：照结算。\n果：照结算。\n账：照结算。\n事：照结算。\n待圣裁：照结算。" % ed[:12]
elif "开放旨意书记" in system:
    if "开海" in ed: plan = {"title": "开海", "actor": "沈清漪", "ops": [{"op": "project", "name": "市舶司", "kind": "工程", "tier": "中"},
                     {"op": "decree", "name": "开海通商", "tier": "中", "per": [{"op": "adj", "key": "税:浙江", "dir": "+", "tier": "小"}, {"op": "adj", "key": "倭寇", "dir": "+", "tier": "小"}]}]}
    elif "迁都" in ed: plan = {"title": "迁都南京", "actor": "沈清漪", "ops": [{"op": "project", "name": "迁都南京", "kind": "新政", "tier": "极", "done": [{"op": "adj", "key": "税:北直隶", "dir": "-", "tier": "大"}]},
                     {"op": "favor", "who": "内阁", "dir": "-", "tier": "中"}]}
    elif "选秀" in ed or "淑女" in ed: plan = {"title": "选淑女", "actor": "柳如烟", "ops": [{"op": "project", "name": "选淑女", "kind": "礼仪", "tier": "小"}, {"op": "spend", "src": "内帑", "amt": None}, {"op": "story"}]}
    else: plan = {"title": ed[:6] or "杂事", "actor": "柳如烟", "ops": [{"op": "story"}]}
    txt = json.dumps(plan, ensure_ascii=False)
else:
    if "宣府" in ed: j = {"cmd": "act", "args": {"type": "拨款", "target": "E04", "amount": "30", "actor": "秦惊鸿", "note": ed}}
    elif "赈" in ed: j = {"cmd": "act", "args": {"type": "赈灾", "target": "北直隶", "amount": "10", "actor": "顾惜珠", "note": ed}}
    elif "查" in ed: j = {"cmd": "act", "args": {"type": "查案", "target": "E01", "actor": "温若兰", "note": ed}}
    elif "加派" in ed: j = {"cmd": "policy", "args": {"set": "加派:北直隶=0.1"}}
    elif "总会" in ed: j = {"cmd": "act", "args": {"type": "拨款", "target": "匠人学堂", "amount": "20", "src": "总会", "need": "20", "actor": "苏婉诗", "note": ed}}
    else: j = {"cmd": "reject", "why": "不在五类"}
    txt = json.dumps(j, ensure_ascii=False)
print(json.dumps({"type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": txt}], "stopReason": "stop",
                  "usage": {"input": 100, "output": 20, "totalTokens": 120, "cost": {"total": 0.0}}}}, ensure_ascii=False))
