import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { SaveInterviewInput } from "@/contracts/api";
import { parseBody } from "@/lib/api";
import { authorize } from "@/server/auth/current-user";
import { listInterviews, saveInterview } from "@/server/study/interviews";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const user = await authorize(req);
  if (user instanceof Response) return user;
  return NextResponse.json(await listInterviews(await getDb(), user.id));
}

/** Grava a avaliação; idempotente pelo id (reenvio depois de falha de rede não duplica). `total` vem dos scores. */
export async function POST(req: Request) {
  const user = await authorize(req);
  if (user instanceof Response) return user;
  const body = await parseBody(req, SaveInterviewInput);
  if (body instanceof NextResponse) return body;
  await saveInterview(await getDb(), user.id, body);
  return new NextResponse(null, { status: 201 });
}
