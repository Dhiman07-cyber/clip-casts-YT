import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextResponse } from "next/server";

const ALLOWED_FILES = new Set([
  "SKILL.md",
  "AI_GUIDELINES.md",
  "UPLOAD_SCHEDULING_GUIDELINES.md",
  "SETUP_AND_ENV.md",
  "MCP_TOOLS_REFERENCE.md",
]);

export async function GET(
  _request: Request,
  context: { params: Promise<{ file: string }> },
) {
  const { file } = await context.params;
  if (!ALLOWED_FILES.has(file)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const content = readFileSync(
    join(process.cwd(), "src", "skills", "clipscast", file),
    "utf-8",
  );
  return new NextResponse(content, {
    status: 200,
    headers: {
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename="${file}"`,
      "Cache-Control": "public, max-age=300",
    },
  });
}
