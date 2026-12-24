'use server';
import { execSync } from 'child_process';
export async function rename(name: string) {
  execSync('mv a ' + name);
}
