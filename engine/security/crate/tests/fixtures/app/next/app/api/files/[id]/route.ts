import { NextResponse } from 'next/server';
import { execSync } from 'child_process';
import fs from 'fs';
export async function GET(request: Request, { params }: { params: { id: string } }) {
  const data = fs.readFileSync('/srv/files/' + params.id);
  return new NextResponse(data);
}
export async function POST(request: Request) {
  const form = await request.formData();
  execSync('convert ' + form.get('name'));
  return NextResponse.json({ ok: true });
}
function helper(id: string) {
  return fs.readFileSync('/srv/files/' + id);
}
