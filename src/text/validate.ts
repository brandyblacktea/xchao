/**
 * 把模型给的 JSON 命令校验成可执行的 argv。
 *
 * 移植自 `play.py` 的 `validate` / `TYPE_WORDS` / `POLICY_WORDS`。
 * 两道关：
 *
 * 1. **结构校验**：cmd 合法、类别在册、参数在册、值类型对。
 * 2. **字眼校验（防硬套）**：原话里必须出现与该类别相符的字眼。
 *    这是整个解析环节最要紧的一道——模型很爱把「选秀女」硬套成「任免」、
 *    把「开海」套成「查案」。少这一道，玩家会看到莫名其妙的结算。
 *
 * 与 Python 的差别：`act` 的参数白名单从传入的 `EngineMeta` 取（不在 TS 里抄一份），
 * 其余逐字照搬。
 */

import type { EngineMeta } from "@/prompts";

/** 原话须含与所定类别相符的字眼（防模型把无关旨意硬套成某类）。 */
export const TYPE_WORDS: Record<string, string> = {
  拨款: "拨银两款修建造筑办工饷帑",
  任免: "任免罢擢升命兼授革黜调留宥赏",
  赈灾: "赈济灾荒饥粮",
  出兵: "兵征讨剿击平伐战出",
  查案: "查案审究劾办治鞫察",
  赏赐: "赏赐犒劳恩赉",
  募乡兵: "募招召乡兵勇",
};

export const POLICY_WORDS: Record<string, string> = {
  加派: "加派征赋饷",
  蠲免: "蠲免减",
  清丈: "清丈量田",
  开中: "开中盐引纳粮",
  清勾: "清勾逃军伍",
  一条鞭: "一条鞭役银",
};

/** 解析环节的拒办：对应 `play.PlayError`，界面按退出码 3 处理。 */
export class PlayError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlayError";
  }
}

export type Validated =
  | { cmd: "act" | "policy"; argv: string[] }
  | { cmd: "status" | "undo" | "reject"; argv: [] };

/**
 * 校验模型输出。
 *
 * @param j      模型给的 JSON
 * @param meta   引擎元数据（参数白名单、类别表、政令表）
 * @param edict  皇上原话（字眼校验用；空串则跳过）
 * @param abm    存档是否开了社会模拟（政令要求）
 */
export function validate(j: unknown, meta: EngineMeta, edict = "", abm = false): Validated {
  if (!j || typeof j !== "object" || Array.isArray(j)) throw new PlayError("模型给出的命令不合法");
  const obj = j as Record<string, any>;
  const cmd = obj["cmd"];
  if (!["act", "status", "undo", "reject", "policy"].includes(cmd)) {
    throw new PlayError("模型给出的命令不合法");
  }

  if (cmd === "policy") {
    if (!abm) throw new PlayError("政令须先开启社会模拟层");
    const a = (obj["args"] ?? {}) as Record<string, unknown>;
    if (typeof a !== "object" || Array.isArray(a)) throw new PlayError("参数不合法");
    const names = new Set((meta.policies ?? []).map((p) => p.name));
    const argv = ["policy"];
    for (const [k, v] of Object.entries(a)) {
      if (!["set", "clear", "turns"].includes(k)) throw new PlayError(`参数 ${k} 不在登记之列`);
      if (v === null || v === undefined || v === "") continue;
      if (typeof v === "boolean" || !["string", "number"].includes(typeof v)) {
        throw new PlayError(`参数 ${k} 的值不合法`);
      }
      if (k === "set" || k === "clear") {
        const s = String(v);
        const name = (s.split("=")[0] ?? "").split(":")[0] ?? "";
        if (!names.has(name)) throw new PlayError(`政令「${name}」不在登记之列`);
        const words = POLICY_WORDS[name] ?? "";
        if (edict && ![...words].some((ch) => edict.includes(ch))) {
          throw new PlayError(`原旨未见${name}之意，模型所拟政令恐非圣意，请皇上明示`);
        }
      }
      argv.push(`--${k}`, String(v));
    }
    return { cmd: "policy", argv };
  }

  if (cmd !== "act") return { cmd: cmd as "status" | "undo" | "reject", argv: [] };

  const a = (obj["args"] ?? {}) as Record<string, unknown>;
  if (typeof a !== "object" || Array.isArray(a)) throw new PlayError("参数不合法");

  // 参数白名单：来自引擎元数据，不在 TS 里抄
  const allowed = new Map<string, { flag: string; used: string[] }>();
  for (const arg of meta.actArgs) {
    if (arg.name === "seed" || arg.name === "text") continue;
    allowed.set(arg.name, { flag: `--${arg.flag}`, used: arg.used });
  }

  const typ = a["type"] as string | undefined;
  if (!typ || !meta.types.includes(typ)) {
    throw new PlayError(`旨意类别「${typ}」不在 ${meta.types.join("/")} 之内`);
  }
  // 赏赐：主办缺省由管该库者经办；募乡兵：兵部（引擎内补）
  if (!(typ === "赏赐" || typ === "募乡兵")) {
    if (!a["actor"] || typeof a["actor"] !== "string") throw new PlayError("未能定出主办大臣");
  }
  const words = TYPE_WORDS[typ] ?? "";
  if (edict && ![...words].some((ch) => edict.includes(ch))) {
    throw new PlayError(`原旨未见${typ}之意，模型所拟「${typ}」恐非圣意，请皇上明示`);
  }

  const argv = ["act"];
  for (const [k, v] of Object.entries(a)) {
    const hit = allowed.get(k.replace(/-/g, "_"));
    if (!hit) throw new PlayError(`参数 ${k} 不在登记之列`);
    if (v === null || v === undefined || v === "") continue;
    if (typeof v === "boolean" || !["string", "number"].includes(typeof v)) {
      throw new PlayError(`参数 ${k} 的值不合法`);
    }
    // 该类不用的参数：丢弃，不让它改变结算
    if (hit.used.length > 0 && !hit.used.includes(typ)) continue;
    argv.push(hit.flag, String(v));
  }
  return { cmd: "act", argv };
}
