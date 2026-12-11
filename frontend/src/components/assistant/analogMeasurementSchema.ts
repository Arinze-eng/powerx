import { z } from 'zod';

export const endpoint = z.union([
  z.object({ component_id: z.string().min(1).max(128), pin: z.string().min(1).max(128) }).strict(),
  z.object({ ground: z.literal(true) }).strict(),
]);
const pair = { positive: endpoint, negative: endpoint };
export const timeWindow = z
  .object({ start_s: z.number().finite().min(0), end_s: z.number().finite().positive().max(2) })
  .strict()
  .refine((w) => w.end_s > w.start_s, 'end_s must exceed start_s');
export const probe = z
  .object({
    ...pair,
    measurement: z.enum(['dc', 'rms', 'min', 'max', 'peak_abs', 'peak_to_peak']),
    window: timeWindow.optional(),
    max_step_s: z.number().finite().positive().optional(),
  })
  .strict()
  .refine(
    (p) => (p.measurement === 'dc' ? !p.window && p.max_step_s === undefined : !!p.window),
    'Provide a window for transient measurements only',
  );
export const scope = z
  .object({
    signals: z
      .array(
        z.discriminatedUnion('kind', [
          z.object({ kind: z.literal('voltage'), ...pair }).strict(),
          z
            .object({ kind: z.literal('branch_current'), branch_id: z.string().min(1).max(128) })
            .strict(),
        ]),
      )
      .min(1)
      .max(4),
    window: timeWindow,
    max_step_s: z.number().finite().positive().optional(),
    max_points_per_signal: z.number().int().min(0).max(256).default(0),
  })
  .strict();
