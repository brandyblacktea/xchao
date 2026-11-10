import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb, type Db } from "@/db";
import { save, tickRun } from "@/db/schema";
import { loadFiles, type Tx } from "@/engine-client/dir";
import { runInSaveTx } from "@/engine-client/run";
import { AUTO_FIXED_BY, parseAutoArgvStrict } from "@/engine-client/argv-whitelist";
import { PlayerFacingError } from "@/lib/api-error";

export type AdvanceMode = "off" | "lazy" | "background";
export type AdvancePreset = "daily" | "每天 1 旬" | "每天 3 旬" | "隔天 1 旬";

export interface AdvanceModeView {
  mode: AdvanceMode;
  autoOn: boolean;
  cadence: "day" | "slots";
  xunPerTick: number;
  everyDays: number;
  lastSlotDate: string | null;
  canCatchUp: boolean;
  version: number;
}

export interface UpdateAdvanceModeInput {
  mode: AdvanceMode;
  preset?: AdvancePreset;
  expectedVersion?: number;
}

/**
 * 读出该档最后已办槽（tick_run 的 done/skip_edict 槽，与 world.auto.last_adv.date 取较大者）。
 * 没有则返回 null。
 */
export async function getLastSlotDate(
  db: Db | Tx,
  saveId: string,
  world?: Record<string, any> | null,
): Promise<string | null> {
  const [latestDone] = await db
    .select({ slot: tickRun.slot })
    .from(tickRun)
    .where(
      and(
        eq(tickRun.saveId, saveId),
        inArray(tickRun.status, ["done", "skip_edict"]),
      ),
    )
    .orderBy(desc(tickRun.slot))
    .limit(1);

  let tickDate: string | null = null;
  if (latestDone?.slot) {
    tickDate = latestDone.slot.split("@")[0] ?? null;
  }

  let worldDate: string | null = null;
  const rawWorldDate = (world?.auto as Record<string, any> | undefined)?.last_adv?.date;
  if (typeof rawWorldDate === "string" && rawWorldDate.trim()) {
    worldDate = rawWorldDate.split("@")[0] ?? null;
  }

  if (tickDate) {
    return tickDate;
  }
  return worldDate ?? null;
}

/**
 * 读取存档的推进方式视图（GET /api/saves/:id/advance-mode）。
 */
export async function getAdvanceModeView(
  saveId: string,
  userId: string,
  db: Db | Tx = getDb(),
): Promise<AdvanceModeView | null> {
  const [row] = await db
    .select()
    .from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId), eq(save.archived, false)))
    .limit(1);

  if (!row) return null;

  const files = await loadFiles(db, saveId, ["world.json"]);
  const world = files["world.json"]
    ? (JSON.parse(files["world.json"].toString("utf8")) as Record<string, any>)
    : null;

  const cfg = ((world?.auto as Record<string, any> | undefined)?.cfg ??
    (world?.auto_saved as Record<string, any> | undefined)?.cfg ??
    {}) as Record<string, any>;
  const cadence = (cfg.cadence === "slots" ? "slots" : "day") as "day" | "slots";
  const xunPerTick = Number(cfg.xun_per_tick ?? 1);
  const everyDays = Number(cfg.every_days ?? 1);

  const lastSlotDate = await getLastSlotDate(db, saveId, world);
  const mode = (row.advanceMode as AdvanceMode) ?? "off";
  const autoOn = Boolean(row.autoOn);

  // 补算入口要求：advance_mode === 'lazy' 且 auto_on 为真，且 cadence !== 'slots'
  const canCatchUp = mode === "lazy" && autoOn && cadence !== "slots";

  return {
    mode,
    autoOn,
    cadence,
    xunPerTick,
    everyDays,
    lastSlotDate,
    canCatchUp,
    version: row.version,
  };
}

/**
 * 推进方式切换（PUT /api/saves/:id/advance-mode）。
 *
 * 规则（委员会裁决）：
 * 1. 同一存档锁事务里依次执行命令，任一失败整体回滚；
 * 2. 预设映射：
 *    - "每天 1 旬"（或 "daily" / 默认）：auto preset daily
 *    - "每天 3 旬"：auto preset daily 之后 auto set xun_per_tick 3
 *    - "隔天 1 旬"：auto preset daily 之后 auto set every_days 2
 * 3. 切到 off：执行 auto off，并设置 advance_mode = 'off'；
 * 4. 切到 lazy / background：执行 auto on（若未开），应用预设（若当前为 slots 也会被 daily 设为 day），
 *    并设置 save.advance_mode；
 * 5. save.advance_mode 同事务写入。
 */
export async function updateAdvanceModeTx(
  tx: Tx,
  saveId: string,
  userId: string,
  input: UpdateAdvanceModeInput,
): Promise<AdvanceModeView> {
  const { mode, preset, expectedVersion } = input;

  if (!["off", "lazy", "background"].includes(mode)) {
    throw new PlayerFacingError(`非法推进方式 "${mode}"（仅允许 off, lazy, background）`);
  }

  // 1) 锁住 save 行，检查版本
  const [row] = await tx
    .select()
    .from(save)
    .where(and(eq(save.id, saveId), eq(save.userId, userId), eq(save.archived, false)))
    .for("update")
    .limit(1);

  if (!row) {
    throw new PlayerFacingError("存档不存在或已归档");
  }

  if (expectedVersion !== undefined && row.version !== expectedVersion) {
    const err = new Error(`版本不匹配：库中 ${row.version}，请求 ${expectedVersion}`);
    err.name = "VersionConflict";
    throw err;
  }

  // 2) 读取世界状态
  const files = await loadFiles(tx, saveId, ["world.json"]);
  const world = files["world.json"]
    ? (JSON.parse(files["world.json"].toString("utf8")) as Record<string, any>)
    : null;

  const cfg = ((world?.auto as Record<string, any> | undefined)?.cfg ??
    (world?.auto_saved as Record<string, any> | undefined)?.cfg ??
    {}) as Record<string, any>;
  const currentCadence = cfg.cadence === "slots" ? "slots" : "day";
  const isWorldAutoOn = Boolean(world?.auto);

  // 4. 按时段节律（cadence=slots）的老存档保护：
  // 目标是 lazy/background 且存档当前 cadence 为 slots 时，如果请求里没有明确传 preset，返回 409
  if ((mode === "lazy" || mode === "background") && currentCadence === "slots") {
    if (!preset) {
      const err = new PlayerFacingError("本存档是按时段推进，改成按天会覆盖原有节律，请在设置里明确选择一个预设后再切换");
      (err as any).status = 409;
      throw err;
    }
  }

async function execAutoCommand(
  tx: Tx,
  saveId: string,
  userId: string,
  argv: string[],
): Promise<void> {
  const isAutoFirstEnable =
    argv.length === 4 &&
    argv[0] === "auto" &&
    argv[1] === "on" &&
    argv[2] === "--by" &&
    argv[3] === AUTO_FIXED_BY;

  const res = await runInSaveTx(tx, {
    saveId,
    userId,
    kind: "admin",
    argv,
    orgWritePermission: isAutoFirstEnable ? "auto_first_enable" : undefined,
  });
  if (res.code !== 0 || !res.persisted) {
    let errDetail = res.stderr || res.stdout || "引擎执行命令失败";
    try {
      const parsed = JSON.parse(res.stdout);
      if (parsed && typeof parsed === "object" && typeof parsed["错误"] === "string") {
        errDetail = parsed["错误"];
      }
    } catch {
      // ignore
    }
    throw new PlayerFacingError(`推进设置保存失败（${argv.join(" ")}）：${errDetail}`);
  }
}

  // 3) 根据目标模式依次执行引擎命令（所有 auto 命令严格先过 parseAutoArgvStrict 验证并获取 canonicalArgv）
  if (mode === "off") {
    if (isWorldAutoOn) {
      const { canonicalArgv } = parseAutoArgvStrict(["auto", "off"]);
      await execAutoCommand(tx, saveId, userId, canonicalArgv);
    }
  } else {
    // lazy 或 background
    if (!isWorldAutoOn) {
      const { canonicalArgv } = parseAutoArgvStrict(["auto", "on"]);
      await execAutoCommand(tx, saveId, userId, canonicalArgv);
    }

    // 应用节律预设（若原档是 slots，且显式传了 preset，preset daily 会将 cadence 转为 day）
    if (preset === "每天 3 旬") {
      const cmd1 = parseAutoArgvStrict(["auto", "preset", "daily"]).canonicalArgv;
      await execAutoCommand(tx, saveId, userId, cmd1);
      const cmd2 = parseAutoArgvStrict(["auto", "set", "xun_per_tick", "3"]).canonicalArgv;
      await execAutoCommand(tx, saveId, userId, cmd2);
    } else if (preset === "隔天 1 旬") {
      const cmd1 = parseAutoArgvStrict(["auto", "preset", "daily"]).canonicalArgv;
      await execAutoCommand(tx, saveId, userId, cmd1);
      const cmd2 = parseAutoArgvStrict(["auto", "set", "every_days", "2"]).canonicalArgv;
      await execAutoCommand(tx, saveId, userId, cmd2);
    } else if (preset === "每天 1 旬" || preset === "daily") {
      const cmd1 = parseAutoArgvStrict(["auto", "preset", "daily"]).canonicalArgv;
      await execAutoCommand(tx, saveId, userId, cmd1);
    } else if (currentCadence !== "slots") {
      // 默认 "每天 1 旬" 或 "daily"（仅当原档不是 slots 时，默认应用 preset daily）
      const cmd1 = parseAutoArgvStrict(["auto", "preset", "daily"]).canonicalArgv;
      await execAutoCommand(tx, saveId, userId, cmd1);
    }
  }

  // 4) 全部命令执行完后，在同一事务内重新读取落盘的 world.json，断言其实际状态与请求目标一致
  const postFiles = await loadFiles(tx, saveId, ["world.json"]);
  const postWorld = postFiles["world.json"]
    ? (JSON.parse(postFiles["world.json"].toString("utf8")) as Record<string, any>)
    : null;
  if (!postWorld) {
    throw new PlayerFacingError("推进设置保存失败：无法读取更新后的世界状态");
  }

  if (mode === "off") {
    if (postWorld.auto != null) {
      throw new PlayerFacingError("推进设置保存失败：关闭推进后世界状态中仍存在 auto");
    }
  } else {
    // lazy 或 background
    if (postWorld.auto == null || typeof postWorld.auto !== "object") {
      throw new PlayerFacingError("推进设置保存失败：开启推进后世界状态中缺少 auto");
    }
    const finalCfg = postWorld.auto.cfg ?? {};
    if (finalCfg.cadence !== "day") {
      throw new PlayerFacingError(`推进设置保存失败：节律未更新为 day（当前为 ${finalCfg.cadence}）`);
    }
    if (preset === "每天 3 旬") {
      if (Number(finalCfg.xun_per_tick) !== 3) {
        throw new PlayerFacingError(`推进设置保存失败：每步旬数未更新为 3（当前为 ${finalCfg.xun_per_tick}）`);
      }
      if (Number(finalCfg.every_days) !== 1) {
        throw new PlayerFacingError(`推进设置保存失败：每步天数未更新为 1（当前为 ${finalCfg.every_days}）`);
      }
    } else if (preset === "隔天 1 旬") {
      if (Number(finalCfg.xun_per_tick) !== 1) {
        throw new PlayerFacingError(`推进设置保存失败：每步旬数未更新为 1（当前为 ${finalCfg.xun_per_tick}）`);
      }
      if (Number(finalCfg.every_days) !== 2) {
        throw new PlayerFacingError(`推进设置保存失败：每步天数未更新为 2（当前为 ${finalCfg.every_days}）`);
      }
    } else if (preset === "每天 1 旬" || preset === "daily") {
      if (Number(finalCfg.xun_per_tick) !== 1) {
        throw new PlayerFacingError(`推进设置保存失败：每步旬数未更新为 1（当前为 ${finalCfg.xun_per_tick}）`);
      }
      if (Number(finalCfg.every_days) !== 1) {
        throw new PlayerFacingError(`推进设置保存失败：每步天数未更新为 1（当前为 ${finalCfg.every_days}）`);
      }
    } else if (currentCadence !== "slots") {
      // 默认 preset daily
      if (Number(finalCfg.xun_per_tick) !== 1 || Number(finalCfg.every_days) !== 1) {
        throw new PlayerFacingError("推进设置保存失败：节律参数与默认预设不符");
      }
    }
  }

  // 5) 同事务写入 save.advance_mode
  await tx
    .update(save)
    .set({
      advanceMode: mode,
      updatedAt: sql`now()`,
    })
    .where(eq(save.id, saveId));

  // 6) 重新构建更新后的视图（必须来自重读确认后的真实状态）
  const updatedView = await getAdvanceModeView(saveId, userId, tx);
  if (!updatedView) {
    throw new PlayerFacingError("读取更新后存档视图失败");
  }

  return updatedView;
}
