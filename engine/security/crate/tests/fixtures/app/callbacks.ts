import { spawn, exec } from 'child_process';
import express from 'express';

function printBatch(preset: string) {
  return new Promise<void>((resolve) => {
    const child = spawn(`wkhtmltopdf --page-layout ${preset} in.html out.pdf`, { shell: true });
    child.on('exit', () => resolve());
  });
}
function convertAll(names: string[]) {
  names.forEach((n) => exec(`convert ${n} out.png`));
}
function fixed(preset: string) {
  return new Promise<void>((resolve) => {
    const preset = 'letter';
    spawn(`wkhtmltopdf --page-layout ${preset} in.html out.pdf`, { shell: true }).on('exit', () => resolve());
  });
}

const app = express();
app.post('/print', async (req, res) => {
  await printBatch(req.body.preset);
  convertAll(req.body.names);
  await fixed(req.body.preset);
  res.sendStatus(204);
});
