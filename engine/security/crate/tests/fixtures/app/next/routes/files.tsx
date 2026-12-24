import { exec } from 'child_process';
export async function loader({ request, params }) {
  exec('ls ' + params.dir);
  return null;
}
export async function other({ dir }) {
  exec('ls ' + dir);
}
