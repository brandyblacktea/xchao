/** 治理工作流共享错误基类（避免 draft ↔ legacy-route-guard 循环依赖）。 */
export class WorkflowError extends Error {
  constructor(
    message: string,
    public code: number,
    public status: number,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkflowError";
  }
}
