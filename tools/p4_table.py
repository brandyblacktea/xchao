import re,sys
def last(f):
    L=[l for l in open(f,encoding='utf-8') if l.startswith("10.0 ") or l.startswith("10 ")]
    if not L: return None
    l=L[-1]; lists=re.findall(r"\[([^\]]*)\]",l)
    if l.startswith("10 "):  # ledger-only
        p=l.split(); mins=lists[0]; tc=float(l.split("]")[1].split()[0]); nreb=int(p[-1])
        return dict(min=mins,tc=tc,zheng="-",ji="-",pop="-",reb=nreb)
    rest=l.split("]")
    tc=float(rest[5].split()[0]); nreb=int(rest[10].split()[0])
    pop=sum(float(x) for x in lists[10].split(","))
    ji=sum(float(x) for x in lists[1].split(","))/3
    return dict(min=lists[4],tc=tc,zheng=lists[0].split(",")[0],ji="%.1f"%ji,pop="%.0f"%pop,reb=nreb)
rows=[("无事件·不下旨","tools/longrun_p3/base.txt","/tmp/p4f/base.txt"),
      ("有事件·不下旨","tools/longrun_p3/ev.txt","/tmp/p4f/ev.txt"),
      ("三省加派三成","tools/longrun_p3/levy.txt","/tmp/p4f/levy.txt"),
      ("一条鞭+清丈+开中","tools/longrun_p3/reform.txt","/tmp/p4f/reform.txt"),
      ("纯账本·有事件","/tmp/p4f/ledger_ev.txt","/tmp/p4f/ledger_ev_bal.txt")]
for n,a,b in rows:
    A,B=last(a),last(b)
    f=lambda d:"民心[%s] 太仓%.0f 北直征%s 饥%s%% 三省口%s 叛%d"%(d["min"],d["tc"],d["zheng"],d["ji"],d["pop"],d["reb"])
    print("%s | 前 %s | 后 %s"%(n,f(A),f(B)))
