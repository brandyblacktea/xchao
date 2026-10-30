/**
 * 形象库请求的「代次 + 身份」判定（审阅 F4）。
 *
 * 这是从 `usePortraitLibrary` 里抽出来的**纯逻辑**，为了能在 node 里回归：
 * 页面里那段 bug（A 的晚到响应写进 B 的界面）只有在浏览器里才会表现成
 * 「图变成别人的」；但它的**判据**是纯的——「这个响应还属于当前请求吗」。
 *
 * 抽出来的理由和 `order.ts`、`classify.ts` 一样：**能被单测钉住的规则，就不要
 * 只靠人工点页面**。页面验收用来证明渲染正确，这里用来证明判据正确。
 */

/** 一次请求的身份与代次。 */
export interface RequestTicket {
  /** 自增代次：每发一次请求 +1 */
  gen: number;
  /** 身份串：`saveId|characterKey|version`，用来二次确认「还是同一个人」 */
  identity: string;
}

export interface RequestClock {
  gen: number;
  identity: string;
}

export function requestIdentity(saveId: string, characterKey: string | null, version: number): string {
  return `${saveId}|${characterKey ?? ""}|${version}`;
}

/** 发一次请求：代次 +1，记住身份。 */
export function issueTicket(
  clock: RequestClock,
  saveId: string,
  characterKey: string | null,
  version: number,
): { clock: RequestClock; ticket: RequestTicket } {
  const gen = clock.gen + 1;
  const identity = requestIdentity(saveId, characterKey, version);
  return { clock: { gen, identity }, ticket: { gen, identity } };
}

/**
 * 这个响应还能不能写入状态。
 *
 * 两条都要满足（任一条不满足就丢弃）：
 * 1. **代次仍是最新**：否则它是个更早发出的请求，晚到了；
 * 2. **身份没变**：代次相同但身份不同不可能发生（身份变化必然换代次），
 *    这一条是防御性的——将来若有人把代次改成只按 `saveId` 递增，它会立刻失效。
 *
 * 只有两条都过，才允许 `setState`。这就是「A 慢 B 快」那个 bug 的修法：
 * 切到 B 时代次已经 +1，A 的响应代次落后，于是被丢弃。
 */
export function isCurrentTicket(clock: RequestClock, ticket: RequestTicket): boolean {
  return clock.gen === ticket.gen && clock.identity === ticket.identity;
}

/**
 * 换人时该不该**立刻清空**已显示的图。
 *
 * 该清。理由：宁可短暂显示姓名占位，也不能在 B 的标题下显示 A 的脸——
 * 后者是「显示错人」，前者只是「还没来得及加载」。
 */
export function shouldClearOnSwitch(prev: string, next: string): boolean {
  return prev !== next;
}
