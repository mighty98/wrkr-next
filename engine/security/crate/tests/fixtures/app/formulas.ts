import type { FastifyInstance } from 'fastify';

export function preview(rule: string, context: object) {
  return new Function('context', `with (context) { return (${rule}); }`)(context);
}
export default async function routes(app: FastifyInstance) {
  app.get('/weighting', async (req) => preview((req.query as any).rule, {}));
  app.post('/worksheet', async (req) => {
    const data = await req.file();
    const formula = (data?.fields as any).prorationFormula?.value;
    return eval(formula);
  });
  app.post('/fixed', async () => new Function('context', 'return context.a * 2')({ a: 1 }));
}
