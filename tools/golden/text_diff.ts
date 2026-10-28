/**
 * 文本层差分的 TS 侧：读用例文件，跑移植版，把结果写成 JSON 交给 Python 侧比对。
 *
 * 由 `tools/golden/text_diff.py` 调用，**不单独使用**：
 *
 *   npx tsx tools/golden/text_diff.ts <cases.json> <out.json>
 *
 * 这里只管「跑」和「原样交出结果」，不做判断——判断与报差异归 Python 侧，
 * 口径与 W2 的 `harness.compare_steps` 一致（逐字段列，不只给一个 true/false）。
 */

import { readFileSync, writeFileSync } from "node:fs";

import { digest, templateReport } from "../../src/text/digest";
import { parseJsonWithRaw } from "../../src/text/jsonraw";
import {
  CONFIRM_RE,
  STATUS_RE,
  UNDO_RE,
  VETO_RE,
  renshiArgv,
  resolveProv,
  shangArgv,
  trimNum,
  wan,
  xbArgv,
  xbChuArgv,
  type WorldView,
} from "../../src/text/fastpath";
import { cheng, cheng2num, cn2num, normalize } from "../../src/text/numeral";
import { badNumbers, labelValues, misplaced, numbersIn, reportProblems, strip } from "../../src/text/numbers";
import { PlayError, validate } from "../../src/text/validate";
import { parsePrompt, type ActiveItem, type EngineMeta } from "../../src/prompts";

type Case = { id: string; kind: string; input: Record<string, any> };
type Job = { cases: Case[] };

function runCase(c: Case): unknown {
  const i = c.input;
  // 结算 JSON 必须**按原文**解析：Python 用 "%s" 拼字，int→"2"、float→"400.0"。
  // 若先把 `res` 交给 JSON.stringify，`40.0` 会被压成 `40`，.0 就丢了，
  // 所以用例里另带一份 `rawJson`（Python 侧 json.dumps 的原文）。
  const resText: string | undefined = i.rawJson ?? (i.res === undefined ? undefined : JSON.stringify(i.res));
  const res = resText === undefined ? undefined : parseJsonWithRaw(resText);
  const dg = res ? digest(res.value, res.raw) : undefined;

  switch (c.kind) {
    case "cn2num":
      return cn2num(i.text);
    case "cheng":
      return cheng(i.value);
    case "cheng2num":
      return cheng2num(i.text);
    case "normalize":
      return normalize(i.text);
    case "numbers_in":
      return [...numbersIn(i.text)].sort((a, b) => a - b);
    case "strip":
      return strip(i.text, i.source);
    case "bad_numbers":
      return badNumbers(i.report, i.source);
    case "label_values":
      return Object.fromEntries(
        [...labelValues(res!.value, dg!)]
          .map(([k, v]) => [k, [...v].sort((a, b) => a - b)] as const)
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      );
    case "misplaced":
      return misplaced(i.report, res!.value, dg!);
    case "report_problems":
      return reportProblems(i.report, res!.value, dg!, i.source);
    case "digest":
      return dg;
    case "template_report":
      return templateReport(dg!, i.edict ?? "");
    case "regex": {
      const rx: Record<string, RegExp> = {
        STATUS: STATUS_RE,
        UNDO: UNDO_RE,
        CONFIRM: CONFIRM_RE,
        VETO: VETO_RE,
      };
      const r = rx[i.which]!;
      // STATUS_RE 原实现用 match（整句匹配），其余用 search
      return i.which === "STATUS" ? r.test(i.text) : r.test(i.text);
    }
    case "fastpath": {
      const view = i.view as WorldView;
      return {
        renshi: renshiArgv(view, i.text),
        shang: shangArgv(view, i.text, cn2num),
        xb: xbArgv(view, i.text, cn2num),
        xb_chu: xbChuArgv(view, i.text, cn2num),
      };
    }
    case "wan":
      return wan(i.text, cn2num);
    case "prov":
      return resolveProv(i.view as WorldView, i.text);
    case "validate": {
      try {
        const v = validate(i.j, i.meta as EngineMeta, i.edict ?? "", Boolean(i.abm));
        return { ok: true, cmd: v.cmd, argv: v.argv };
      } catch (err) {
        if (err instanceof PlayError) return { ok: false, error: err.message };
        throw err;
      }
    }
    case "parse_prompt":
      return parsePrompt(i.meta as EngineMeta, i.active as ActiveItem[], i.edict ?? "");
    case "trim":
      return trimNum(i.text);
    default:
      throw new Error("未知用例类别：" + c.kind);
  }
}

function main(): void {
  const [, , inPath, outPath] = process.argv;
  if (!inPath || !outPath) {
    console.error("用法：tsx text_diff.ts <cases.json> <out.json>");
    process.exit(2);
  }
  const job = JSON.parse(readFileSync(inPath, "utf8")) as Job;
  const results: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const c of job.cases) {
    try {
      results[c.id] = runCase(c);
    } catch (err) {
      errors[c.id] = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
  }
  writeFileSync(outPath, JSON.stringify({ results, errors }, null, 1), "utf8");
  const n = Object.keys(errors).length;
  console.log(`TS 侧跑完 ${job.cases.length} 例${n ? `，其中 ${n} 例抛错` : ""}`);
}

main();
