import { redirect } from "next/navigation";

/** 后宫独立入口，仍使用同一份角色视图与人物身份。 */
export default async function HaremPage({ params }: { params: Promise<{ saveId: string }> }) {
  const { saveId } = await params;
  redirect(`/court/${encodeURIComponent(saveId)}/characters?group=${encodeURIComponent("后宫")}`);
}
