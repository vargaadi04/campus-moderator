export const uuidSchema = { type: 'string', format: 'uuid' };
export const dateSchema = { type: 'string', format: 'date-time' };

export const objectSchema = (
  properties: Record<string, unknown>,
  required = Object.keys(properties),
) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const errorSchema = objectSchema({
  error: objectSchema({
    code: { type: 'string' },
    message: { type: 'string' },
    requestId: uuidSchema,
  }),
});

export const errors = (...statuses: number[]) =>
  Object.fromEntries(statuses.map((status) => [status, errorSchema]));

export const authenticated = [{ bearerAuth: [] }];
